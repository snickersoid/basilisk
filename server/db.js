import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL;

// ESCROW-FIX (01.12.2026): запись строки в Postgres — строго по очереди, последняя версия побеждает.
// Было: каждый _write — отдельный pool.query «выстрелил и забыл»; две записи одной строки шли по разным
// соединениям пула и могли лечь в базу наоборот: в базе оставалась старая версия, после рестарта/деплоя
// сервер грузил её (отменённое объявление снова активно, у нового игрока терялся refBy).
// Теперь на строку («таблица:id») не больше одного запроса в полёте; пока он идёт, новые версии не копятся,
// а заменяют друг друга — следом уходит только самая свежая. Ошибка без более новой версии — повтор.
// Строки с одиночным суррогатом («половинка» эмодзи после slice) и \u0000 Postgres не принимает
// (invalid input syntax for type json) — такая запись терялась целиком; чистим их при сериализации.
const EF_BAD_JSON = /\\u(?:d[89a-f][0-9a-f]{2}|0000)/i;
function efCleanStr(v) {
  if (typeof v !== 'string') return v;
  const w = typeof v.toWellFormed === 'function' ? v.toWellFormed()
    : v.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�');
  return w.indexOf('\u0000') >= 0 ? w.replace(/\u0000/g, '') : w;
}
export function toJson(v) {
  const s = JSON.stringify(v);
  return s !== undefined && EF_BAD_JSON.test(s) ? JSON.stringify(v, (k, x) => efCleanStr(x)) : s;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS egg_orders (
  id INTEGER PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_egg_orders_status ON egg_orders ((data->>'status'));

CREATE TABLE IF NOT EXISTS basilisk_orders (
  id INTEGER PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_basilisk_orders_status ON basilisk_orders ((data->>'status'));

CREATE TABLE IF NOT EXISTS pending_withdrawals (
  id INTEGER PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS mint_requests (
  id INTEGER PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS partner_tasks (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS processed_deposits (
  tx_hash TEXT PRIMARY KEY,
  data JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB
);
`;

class DB {
  constructor() {
    this.pool = null;
    this.data = {
      players: {},
      eggOrders: {},
      nextOrderId: 1,
      basiliskOrders: {},
      nextBasiliskOrderId: 1,
      pendingWithdrawals: [],
      nextWithdrawalId: 1,
      mintRequests: [],
      nextMintId: 1,
      partnerTasks: {},
      processedDeposits: {},
      settings: {},
    };
  }

  async init() {
    if (!DATABASE_URL) throw new Error('[db] DATABASE_URL is required');
    const Pool = pg.Pool || pg.default?.Pool;
    this.pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
    const client = await this.pool.connect();
    client.release();
    await this.pool.query(SCHEMA_SQL);
    await this._loadFromPg();
    console.log(`[db] PostgreSQL ready — ${Object.keys(this.data.players).length} players, counterC=${this.counterC()}`);
  }

  async _loadFromPg() {
    const [players, orders, basiliskOrders, withdrawals, mints, tasks, deposits, settings] = await Promise.all([
      this.pool.query('SELECT id, data FROM players'),
      this.pool.query('SELECT id, data FROM egg_orders'),
      this.pool.query('SELECT id, data FROM basilisk_orders'),
      this.pool.query('SELECT id, data FROM pending_withdrawals'),
      this.pool.query('SELECT id, data FROM mint_requests'),
      this.pool.query('SELECT id, data FROM partner_tasks'),
      this.pool.query('SELECT tx_hash, data FROM processed_deposits'),
      this.pool.query('SELECT key, value FROM settings'),
    ]);

    for (const r of players.rows) this.data.players[r.id] = r.data;

    for (const r of orders.rows) this.data.eggOrders[r.id] = { id: r.id, ...r.data };
    this.data.nextOrderId = orders.rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;

    for (const r of basiliskOrders.rows) this.data.basiliskOrders[r.id] = { id: r.id, ...r.data };
    this.data.nextBasiliskOrderId = basiliskOrders.rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;

    this.data.pendingWithdrawals = withdrawals.rows.map(r => ({ id: r.id, ...r.data }));
    this.data.nextWithdrawalId = withdrawals.rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;

    this.data.mintRequests = mints.rows.map(r => ({ id: r.id, ...r.data }));
    this.data.nextMintId = mints.rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;

    for (const r of tasks.rows) this.data.partnerTasks[r.id] = { id: r.id, ...r.data };
    for (const r of deposits.rows) this.data.processedDeposits[r.tx_hash] = r.data;
    for (const r of settings.rows) this.data.settings[r.key] = r.value;
  }

  // --- low-level fire-and-forget writers (mirror Crownville pattern) ---
  // ESCROW-FIX: key = «таблица:id». Один запрос в полёте на строку; ожидающая версия заменяется новой.
  _write(sql, params, key) {
    if (!key) { this.pool.query(sql, params).catch(e => console.error('[db] write error:', e.message)); return; }
    const q = this._wq || (this._wq = new Map());
    let slot = q.get(key);
    if (!slot) { slot = { busy: false, next: null }; q.set(key, slot); }
    slot.next = { sql, params, tries: 0 };
    if (!slot.busy) this._drain(key, slot);
  }

  _drain(key, slot) {
    const job = slot.next; slot.next = null; slot.busy = true;
    this.pool.query(job.sql, job.params).then(() => null, (e) => e).then((err) => {
      if (err) {
        console.error('[db] write error:', key, err.message);
        // новее версии нет — повторяем эту же (до 5 раз), иначе в базе останется старая
        if (!slot.next && job.tries < 5) { job.tries++; slot.next = job; setTimeout(() => this._drain(key, slot), 500 * job.tries); return; }
      }
      if (slot.next) { this._drain(key, slot); return; }
      slot.busy = false; this._wq.delete(key);
      if (!this._wq.size && this._idle) { const w = this._idle; this._idle = null; w.forEach(f => f()); }
    });
  }

  // ESCROW-FIX: дождаться, пока все записи лягут в Postgres (тесты, плавная остановка).
  flush() {
    if (!this._wq || !this._wq.size) return Promise.resolve();
    return new Promise(r => (this._idle || (this._idle = [])).push(r));
  }

  // ---------------- Players ----------------
  getPlayer(id) {
    return this.data.players[String(id)] || null;
  }

  listPlayers() {
    return Object.values(this.data.players);
  }

  createPlayer(id, initial = {}) {
    id = String(id);
    const now = Math.floor(Date.now() / 1000);
    const player = {
      id,
      username: initial.username || '',
      createdAt: now,
      lastCollectedAt: now,
      eggs: 0,
      basilisks: [],
      nextInstanceId: 1,
      tons: 0,
      walletAddress: '',
      tasksDone: [],
      craftQuota: 0,        // eggs allowed to withdraw/list, earned by crafting
      craftedCommons: 0,
      stats: { eggsMined: 0, craftedTotal: 0, depositedTon: 0, withdrawnTon: 0 },
      banned: false,
      ...initial,
    };
    // Flush any Crownville eggs that arrived before this player registered,
    // straight onto the MAIN egg balance (Owner/Oleg 2026-08-08).
    const pend = this.data.settings.crownEggPending || {};
    const held = Math.floor(Number(pend[id] || 0));
    if (held > 0) {
      player.eggs = Math.floor(player.eggs || 0) + held;
      player.stats = { ...(player.stats || {}) };
      player.stats.eggsFromCrownville = Number(player.stats.eggsFromCrownville || 0) + held;
      delete pend[id];
      this.setSetting('crownEggPending', pend);
      console.log(`[crown-eggs] flushed ${held} held eggs → new player ${id} main balance`);
    }
    // VIDIK-API: CROWN, заработанные в Видике до первого входа в игру.
    const vg = this.data.settings.vidikGuests || {};
    if (Object.prototype.hasOwnProperty.call(vg, id)) {
      const { milli = 0, ...marks } = vg[id];
      player.crown = +(((Number(player.crown) || 0) + milli / 1000).toFixed(4));
      player.vidik = marks;
      const rest = { ...vg };
      delete rest[id];
      this.data.players[id] = player;
      this.setSetting('vidikGuests', rest);
    }
    this.data.players[id] = player;
    this._write(
      'INSERT INTO players(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=$2',
      [id, toJson(player)], 'players:' + id   // ESCROW-FIX
    );
    return player;
  }

  updatePlayer(id, patch) {
    id = String(id);
    const cur = this.data.players[id];
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.data.players[id] = next;
    // ESCROW-FIX: upsert — строка появится, даже если её INSERT не дошёл
    this._write('INSERT INTO players(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=$2', [id, toJson(next)], 'players:' + id);
    return next;
  }

  // ---------------- Settings & global counter C ----------------
  getSetting(key, fallback = null) {
    return this.data.settings[key] ?? fallback;
  }

  setSetting(key, value) {
    this.data.settings[key] = value;
    this._write(
      'INSERT INTO settings(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2',
      [key, toJson(value)], 'settings:' + key   // ESCROW-FIX
    );
    return value;
  }

  counterC() {
    return Number(this.data.settings.counterC || 0);
  }

  incCounterC(by = 1) {
    const next = this.counterC() + by;
    this.setSetting('counterC', next);
    return next;
  }

  // ---------------- Egg orders (market) ----------------
  createOrder(order) {
    const id = this.data.nextOrderId++;
    const rec = { id, createdAt: Math.floor(Date.now() / 1000), status: 'active', ...order };
    this.data.eggOrders[id] = rec;
    this._write(
      'INSERT INTO egg_orders(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=$2',
      [id, toJson(rec)], 'egg_orders:' + id   // ESCROW-FIX
    );
    return rec;
  }

  updateOrder(id, patch) {
    const cur = this.data.eggOrders[id];
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.data.eggOrders[id] = next;
    this._write('UPDATE egg_orders SET data=$2 WHERE id=$1', [id, toJson(next)], 'egg_orders:' + id);   // ESCROW-FIX
    return next;
  }

  listActiveOrders() {
    return Object.values(this.data.eggOrders).filter(o => o.status === 'active');
  }

  // ---------------- Basilisk orders (P2P basilisk market, priced in eggs) ----
  createBasiliskOrder(order) {
    const id = this.data.nextBasiliskOrderId++;
    const rec = { id, createdAt: Math.floor(Date.now() / 1000), status: 'active', ...order };
    this.data.basiliskOrders[id] = rec;
    this._write(
      'INSERT INTO basilisk_orders(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=$2',
      [id, toJson(rec)], 'basilisk_orders:' + id   // ESCROW-FIX
    );
    return rec;
  }

  updateBasiliskOrder(id, patch) {
    const cur = this.data.basiliskOrders[id];
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.data.basiliskOrders[id] = next;
    this._write('UPDATE basilisk_orders SET data=$2 WHERE id=$1', [id, toJson(next)], 'basilisk_orders:' + id);   // ESCROW-FIX
    return next;
  }

  listActiveBasiliskOrders() {
    return Object.values(this.data.basiliskOrders).filter(o => o.status === 'active');
  }

  // ---------------- Withdrawals ----------------
  createWithdrawal(data) {
    const id = this.data.nextWithdrawalId++;
    const rec = { id, createdAt: Math.floor(Date.now() / 1000), status: 'pending', ...data };
    this.data.pendingWithdrawals.push(rec);
    this._write(
      'INSERT INTO pending_withdrawals(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=$2',
      [id, toJson(rec)], 'pending_withdrawals:' + id   // ESCROW-FIX
    );
    return rec;
  }

  updateWithdrawal(id, patch) {
    const idx = this.data.pendingWithdrawals.findIndex(w => w.id === id);
    if (idx < 0) return null;
    const next = { ...this.data.pendingWithdrawals[idx], ...patch };
    this.data.pendingWithdrawals[idx] = next;
    this._write('UPDATE pending_withdrawals SET data=$2 WHERE id=$1', [id, toJson(next)], 'pending_withdrawals:' + id);   // ESCROW-FIX
    return next;
  }

  // ---------------- Mint requests ----------------
  createMintRequest(data) {
    const id = this.data.nextMintId++;
    const rec = { id, createdAt: Math.floor(Date.now() / 1000), status: 'pending', ...data };
    this.data.mintRequests.push(rec);
    this._write(
      'INSERT INTO mint_requests(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=$2',
      [id, toJson(rec)], 'mint_requests:' + id   // ESCROW-FIX
    );
    return rec;
  }

  updateMintRequest(id, patch) {
    const idx = this.data.mintRequests.findIndex(m => m.id === id);
    if (idx < 0) return null;
    const next = { ...this.data.mintRequests[idx], ...patch };
    this.data.mintRequests[idx] = next;
    this._write('UPDATE mint_requests SET data=$2 WHERE id=$1', [id, toJson(next)], 'mint_requests:' + id);   // ESCROW-FIX
    return next;
  }

  // ---------------- Partner tasks ----------------
  upsertTask(id, data) {
    const rec = { id, ...data };
    this.data.partnerTasks[id] = rec;
    this._write(
      'INSERT INTO partner_tasks(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=$2',
      [id, toJson(rec)], 'partner_tasks:' + id   // ESCROW-FIX
    );
    return rec;
  }

  listTasks() {
    return Object.values(this.data.partnerTasks);
  }

  // Remove a task from the catalog (memory + Postgres). Deletion only drops the
  // display record — it moves no TON/eggs. Returns true if a task existed.
  deleteTask(id) {
    if (!this.data.partnerTasks[id]) return false;
    delete this.data.partnerTasks[id];
    this._write('DELETE FROM partner_tasks WHERE id=$1', [id], 'partner_tasks:' + id);   // ESCROW-FIX
    return true;
  }

  // ---------------- Processed deposits (anti-double) ----------------
  isDepositProcessed(txHash) {
    return !!this.data.processedDeposits[txHash];
  }

  markDepositProcessed(txHash, data) {
    this.data.processedDeposits[txHash] = data;
    this._write(
      'INSERT INTO processed_deposits(tx_hash, data) VALUES($1,$2) ON CONFLICT(tx_hash) DO NOTHING',
      [txHash, toJson(data)], 'processed_deposits:' + txHash   // ESCROW-FIX
    );
  }
}

const db = new DB();
export default db;
