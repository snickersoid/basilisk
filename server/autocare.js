// Опекун аккаунта партнёра Дмитрия (1657473399) на время восстановления после операции.
// Решение владельца 18.10.2026. Работает только при AUTOCARE=1 и только до 08.11.2026 включительно.
// Внутри процесса вызывает те же обработчики, что кнопки игры (не HTTP от имени игрока).
// Делает: сбор яиц (чтобы не упираться в 24 ч офлайна) и перевод яиц в Crownville на корм майнеров.
// Выключить: AUTOCARE=0 в docker-compose.prod.yml или файл /root/projects/basilisk/autocare/OFF.
// После 08.11.2026 удалить этот файл, строку подключения в index.js, том и переменную в compose.
import fs from 'fs';
import db from './db.js';
import xgameRouter from './routes/xgame.js';
import farmRouter from './routes/farm.js';

const UID = '1657473399';
const END_AT = Date.parse('2026-12-08T21:00:00Z');     // 09.11 00:00 МСК — дальше ничего не делаем
const REAL_FROM = Date.parse('2026-10-19T06:00:00Z');  // до 19.10 09:00 МСК сбор яиц только в журнал («сделал бы»)
const SLOTS_MSK = [9, 15, 21];                         // запуски в 09:00, 15:00, 21:00 МСК
const DIR = '/app/autocare';
const FEE = 0.10;                                      // комиссия перевода яиц в Crownville (TRANSFER_FEE_PCT)
const MAX_EGGS_PER_DAY = 80000;
const MAX_GOLDEN_PER_PUSH = 12;
const PUSH_GAP_MS = 18 * 3600e3;                       // не чаще раза в 18 ч: Crownville может ещё не переработать прошлую партию
const HUB = (process.env.CROWNPAY_HUB || 'https://test.crownville.online/cmapi').replace(/\/$/, '');
const KEY = process.env.CROWNPAY_KEY || '';

const mskNow = () => new Date(Date.now() + 3 * 3600e3);
const mskDay = () => mskNow().toISOString().slice(0, 10);
function log(ev, data = {}) {
  const rec = { at: new Date().toISOString(), game: 'basilisk', ev, ...data };
  try { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(DIR + '/journal.jsonl', JSON.stringify(rec) + '\n'); } catch {}
  console.log('[autocare]', JSON.stringify(rec));
}
function loadState() { try { return JSON.parse(fs.readFileSync(DIR + '/state.json', 'utf8')); } catch { return {}; } }
function saveState(s) { try { fs.writeFileSync(DIR + '/state.json', JSON.stringify(s, null, 1)); } catch {} }

// Прогон штатного маршрута роутера внутри процесса: те же проверки и та же логика, что у кнопки.
function invoke(router, method, url, body) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = { method, url, originalUrl: url, baseUrl: '', path: url, body: body || {}, query: {}, params: {}, headers: {},
      telegramId: UID, telegramUser: { id: Number(UID) }, ip: '127.0.0.1', get: () => undefined, header: () => undefined };
    const res = { statusCode: 200, headersSent: false,
      status(c) { this.statusCode = c; return this; }, json(o) { finish({ status: this.statusCode, body: o }); return this; },
      send(o) { return this.json(o); }, end() { return this.json(null); }, setHeader() {}, set() { return this; }, type() { return this; } };
    try { router(req, res, (err) => { if (err) reject(err); else finish({ status: 404, body: { error: 'route_not_found' } }); }); } catch (e) { reject(e); }
    setTimeout(() => { if (!done) reject(new Error('timeout')); }, 60000);
  });
}

async function minerFeed() {
  if (!KEY) return null;
  try {
    const r = await fetch(HUB + '/api/crownpay/goldeggs', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrownPay-Key': KEY }, body: JSON.stringify({ uid: UID }), signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => null);
    return j && j.ok ? j.feed : null;
  } catch { return null; }
}

let running = false;
async function runOnce(why) {
  if (running) return; running = true;
  try {
    if (Date.now() > END_AT) { log('expired'); return; }
    if (fs.existsSync(DIR + '/OFF')) { log('off_switch'); return; }
    const h = mskNow().getUTCHours(), m = mskNow().getUTCMinutes();
    if (h === 22 || (h === 23 && m < 30)) { log('skip_window', { why }); return; }
    const p0 = db.getPlayer(UID);
    if (!p0) { log('no_player'); return; }
    const st = loadState(); const day = mskDay();
    st.days = st.days || {}; const today = (st.days[day] = st.days[day] || { eggsSent: 0 });
    const real = Date.now() >= REAL_FROM;

    // 1. Сбор яиц (как при заходе в игру).
    if (real) { const r = await invoke(farmRouter, 'POST', '/collect'); log('collect', { status: r.status, gained: r.body && r.body.gained }); }
    else log('dry', { would: 'собрать яйца', since: p0.lastCollectedAt });

    // 2. Яйца в Crownville на золотые яйца для майнеров (цепочка корма — по-настоящему сразу).
    const f = await minerFeed();
    if (!f) { log('miner_feed_unavailable'); }
    else {
      const r = Math.max(1, f.ration || 1), s = Math.floor(f.goldEggs || 0);
      let want = 0;
      if (s < r * 3 || !f.fed) want = Math.min(MAX_GOLDEN_PER_PUSH, Math.max(r * 7 - s, f.fed ? 0 : r), Math.max(0, r * 20 - s));
      const recent = st.lastPushAt && Date.now() - st.lastPushAt < PUSH_GAP_MS;
      if (want <= 0) log('eggs_not_needed', { stock: s, ration: r, fed: f.fed });
      else if (recent) log('eggs_recently_sent', { stock: s, ration: r, lastPushAt: new Date(st.lastPushAt).toISOString() });
      else {
        const p = db.getPlayer(UID);
        let amount = Math.ceil((want * 1000) / (1 - FEE)) + 2;
        amount = Math.min(amount, MAX_EGGS_PER_DAY - today.eggsSent, Math.floor(p.eggs || 0));
        if (amount < 100) log('eggs_limit', { amount, eggs: Math.floor(p.eggs || 0), sentToday: today.eggsSent });
        else {
          const res = await invoke(xgameRouter, 'POST', '/transfer-eggs', { amount });
          const ok = res.body && res.body.ok;
          log('transfer_eggs', { amount, status: res.status, ok, delivered: res.body && res.body.delivered, pending: res.body && res.body.pending, error: res.body && res.body.error, forGolden: want, minerStock: s, ration: r });
          if (ok) { today.eggsSent += amount; st.lastPushAt = Date.now(); }
        }
      }
    }
    saveState(st);
  } catch (e) { log('error', { msg: e.message }); }
  finally { running = false; }
}

export function startAutocare() {
  if (process.env.AUTOCARE !== '1') return;
  log('start', { slots: SLOTS_MSK, until: '2026-12-08' });
  setTimeout(() => runOnce('startup'), 90000);
  let lastSlot = '';
  setInterval(() => {
    const n = mskNow(); const h = n.getUTCHours();
    const key = mskDay() + '-' + h;
    if (SLOTS_MSK.includes(h) && n.getUTCMinutes() < 10 && lastSlot !== key) { lastSlot = key; runOnce('slot ' + h); }
  }, 60000);
}
