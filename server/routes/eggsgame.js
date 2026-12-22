// EGGS-BANK (Олег 21.11.2026): яйца, пойманные в мини-игре «Яйца Василиска», падают на баланс игрока:
// зелёные → player.eggs (обычный баланс), золотые → player.goldenEggs.
// Игра шлёт нарастающие итоги за партию (сессия = одна партия). Сервер проверяет темп ловли
// (не быстрее, чем позволяет игра) и суточный лимит на игрока (МСК). Сессии — в памяти процесса.
// GOLD-SRV (Олег 24.11.2026): какие яйца золотые, решает сервер — в /start отдаёт номера золотых яиц партии
// (случайно ~1 из 60, первое не раньше 60-го, не больше остатка суточного лимита 10). Засчитываются только они.
// EGGS-NZ (Олег 24.11.2026): игра встроена ещё и в «Новые Земли»; их initData проверяется подписью Telegram (Ed25519,
// открытый ключ Telegram + id ботов мира) — без токена чужого бота. Начисление — на тот же баланс Basilisk, только
// если игрок уже есть в Basilisk (иначе 404 no_player — игра просит зайти в Basilisk).
import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import { telegramAuth } from '../middleware/telegram.js';

const router = express.Router();

const MS_PER_EGG = Number(process.env.EGGS_GAME_MS_PER_EGG || 270);   // быстрее игра яйца не роняет (темп ≥ 250 мс, разнос падений ≥ 280 мс)
const DAY_GREEN = Number(process.env.EGGS_GAME_DAY_GREEN || 3000);   // зелёных яиц в сутки на игрока
const DAY_GOLD = Number(process.env.EGGS_GAME_DAY_GOLD || 5);        // золотых яиц в сутки на игрока (Олег 22.12: до 5; было 10)
const GOLD_EVERY = Number(process.env.EGGS_GAME_GOLD_EVERY || 60);   // шанс золотого 1 из 60 (Олег 24.11)
const GOLD_FROM = Number(process.env.EGGS_GAME_GOLD_FROM || 60);     // первое золотое — не раньше 60-го яйца партии
const GOLD_SPAN = 4000;   // на сколько яиц вперёд расписывать партию (3000 в сутки — с запасом)
const FELL_SLACK = 8;     // упавших может быть больше пойманных на число разбитых (партия кончается раньше)
const SESSION_TTL = 3 * 3600 * 1000;

const sessions = new Map();   // sid → { id, t0, n, g, gold: [номера золотых яиц] }
const bySid = (sid) => sessions.get(String(sid || ''));

// ---------- вход из «Новых Земель» (EGGS-NZ) ----------
const NZ_BOT_IDS = String(process.env.EGGS_NZ_BOT_IDS || '8895618585,8944887746').split(',').map((x) => x.trim()).filter(Boolean);
const TG_PUBKEY = crypto.createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'),
    Buffer.from('<HEX_REDACTED>', 'hex')]),   // открытый ключ Telegram (prod)
  format: 'der', type: 'spki',
});
const NZ_AUTH_TTL = 7 * 24 * 3600;
function nzUserId(initData) {
  try {
    const p = new URLSearchParams(String(initData || ''));
    const sig = p.get('signature');
    if (!sig) return '';
    const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
    if (!(age < NZ_AUTH_TTL)) return '';
    const lines = []; for (const [k, v] of p) if (k !== 'hash' && k !== 'signature') lines.push(k + '=' + v);
    lines.sort();
    const sb = Buffer.from(sig, 'base64url');
    const ok = NZ_BOT_IDS.some((bot) => crypto.verify(null, Buffer.from(bot + ':WebAppData\n' + lines.join('\n')), TG_PUBKEY, sb));
    if (!ok) return '';
    const id = String(JSON.parse(p.get('user') || '{}').id || '');
    return /^\d{3,20}$/.test(id) ? id : '';
  } catch { return ''; }
}
// initData «Новых Земель» → свой вход (только существующий игрок Basilisk); иначе — обычный вход Basilisk.
export function eggsAuth(req, res, next) {
  const id = nzUserId(req.headers['x-telegram-init-data']);
  if (!id) return telegramAuth(req, res, next);
  const p = db.getPlayer(id);
  if (!p) return res.status(404).json({ error: 'no_player' });
  if (p.banned) return res.status(403).json({ error: 'Account suspended' });
  req.telegramId = id; req.telegramUser = { id }; req.eggsFrom = 'nz';
  next();
}

function mskDay() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}
function dayStat(p) {
  const d = mskDay();
  return p.eggsGameDay === d ? { d, n: Math.floor(p.eggsGameN || 0), g: Math.floor(p.eggsGameG || 0) } : { d, n: 0, g: 0 };
}
function info(p) {
  const s = dayStat(p);
  return { eggs: Math.floor(p.eggs || 0), goldenEggs: Math.floor(p.goldenEggs || 0), dayN: s.n, dayG: s.g, capN: DAY_GREEN, capG: DAY_GOLD, every: GOLD_EVERY };
}
// Номера золотых яиц партии (1 = первое упавшее): каждое с GOLD_FROM-го — с шансом 1/GOLD_EVERY, не больше left штук.
function goldPlan(left) {
  const out = [];
  for (let i = GOLD_FROM; i <= GOLD_SPAN && out.length < left; i++) if (crypto.randomInt(GOLD_EVERY) === 0) out.push(i);
  return out;
}

setInterval(() => {
  const cut = Date.now() - SESSION_TTL;
  for (const [k, s] of sessions) if (s.t0 < cut) sessions.delete(k);
}, 10 * 60 * 1000).unref?.();

// ---------- EGGS-TOP (Олег 01.12.2026): рейтинг игроков мини-игры ----------
// Вкладки «сегодня» (eggsGameN/G за сутки МСК) и «всё время» (stats.eggsGameGreen/Gold), сортировка по зелёным,
// при равенстве — по золотым; равные делят место. Топ-50 + своё место. Подпись — имя из Telegram (eggsName,
// запоминается при старте партии), иначе замаскированный username, как в общем рейтинге приложения. Без призов.
const TOP_N = 50;
const TOP_TTL = 30 * 1000;
// EGGS-REC (Олег 01.12.2026): «кто больше за одну игру» — рекорд одной партии (поймано зелёных + золотых, как очки
// на экране игры, по проверенным сервером итогам). scope: day = рекорд партии сегодня, best = рекорд за всё время,
// all = всего поймано. Рекорды считаются с выкладки (раньше партии не запоминались).
let topCache = { at: 0, d: '', day: null, best: null, all: null };
function firstNameOf(initData) {
  try {
    const u = JSON.parse(new URLSearchParams(String(initData || '')).get('user') || '{}');
    return String(u.first_name || '').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  } catch { return ''; }
}
function topName(p) {
  if (p.eggsName) return String(p.eggsName);
  const u = String(p.username || '').trim();
  return u ? u.slice(0, 2) + '***' : '';
}
function rankList(rows) {
  rows.sort((a, b) => (b.n - a.n) || (b.g - a.g) || (a.t - b.t));
  let rank = 0, pn = -1, pg = -1;
  rows.forEach((r, i) => { if (r.n !== pn || r.g !== pg) { rank = i + 1; pn = r.n; pg = r.g; } r.rank = rank; });
  return rows;
}
function topLists() {
  const d = mskDay();
  if (topCache.day && topCache.d === d && Date.now() - topCache.at < TOP_TTL) return topCache;
  const day = [], best = [], all = [];
  for (const p of db.listPlayers()) {
    if (!p || p.banned) continue;
    const st = p.stats || {};
    const an = Math.floor(st.eggsGameGreen || 0), ag = Math.floor(st.eggsGameGold || 0);
    if (an + ag > 0) all.push({ id: String(p.id), n: an, g: ag, t: 0, name: topName(p) });
    // рекорды партии: n — очки партии (все пойманные), g — сколько из них золотых; при равных очках выше тот, кто раньше
    const bn = Math.floor(p.eggsBest || 0);
    if (bn > 0) best.push({ id: String(p.id), n: bn, g: 0, gg: Math.floor(p.eggsBestG || 0), t: Number(p.eggsBestAt || 0), name: topName(p) });
    const rn = p.eggsBestDay === d ? Math.floor(p.eggsBestDayN || 0) : 0;
    if (rn > 0) day.push({ id: String(p.id), n: rn, g: 0, gg: Math.floor(p.eggsBestDayG || 0), t: Number(p.eggsBestDayAt || 0), name: topName(p) });
  }
  topCache = { at: Date.now(), d, day: rankList(day), best: rankList(best), all: rankList(all) };
  return topCache;
}

router.get('/top', (req, res) => {
  const id = String(req.telegramId);
  const scope = ['all', 'best'].includes(req.query.scope) ? req.query.scope : 'day';
  const c = topLists();
  const list = c[scope];
  const out = (r) => (scope === 'all' ? { n: r.n, g: r.g } : { score: r.n, g: r.gg });
  const top = list.slice(0, TOP_N).map((r) => ({ rank: r.rank, name: r.name, ...out(r), me: r.id === id || undefined }));
  const f = list.find((r) => r.id === id);
  res.json({ ok: true, scope, day: c.d, total: list.length, top, me: f ? { rank: f.rank, ...out(f) } : null });
});

// Новая партия: прежняя сессия игрока закрывается (одна партия за раз).
router.post('/start', (req, res) => {
  const id = String(req.telegramId);
  let p = db.getPlayer(id);
  if (!p) return res.status(404).json({ error: 'no_player' });
  const nm = firstNameOf(req.headers['x-telegram-init-data']);   // EGGS-TOP: имя для рейтинга
  if (nm && nm !== p.eggsName) p = db.updatePlayer(id, { eggsName: nm }) || p;
  for (const [k, s] of sessions) if (s.id === id) sessions.delete(k);
  const sid = crypto.randomBytes(12).toString('hex');
  const day = dayStat(p);
  const gold = goldPlan(Math.max(0, DAY_GOLD - day.g));
  sessions.set(sid, { id, t0: Date.now(), n: 0, g: 0, gold });
  res.json({ ok: true, sid, gold, ...info(p) });
});

// Нарастающий итог партии: n — зелёных поймано, g — золотых. Начисляется только прирост.
router.post('/catch', (req, res) => {
  const id = String(req.telegramId);
  const s = bySid(req.body?.sid);
  if (!s || s.id !== id) return res.status(409).json({ error: 'no_session' });
  const p = db.getPlayer(id);
  if (!p) return res.status(404).json({ error: 'no_player' });
  let n = Math.max(s.n, Math.floor(Number(req.body?.n) || 0));
  let g = Math.max(s.g, Math.floor(Number(req.body?.g) || 0));
  // темп: всего поймано не больше, чем могло упасть за время партии
  const maxTotal = Math.floor((Date.now() - s.t0) / MS_PER_EGG) + 2;
  if (n + g > maxTotal) { const over = n + g - maxTotal; n = Math.max(s.n, n - over); g = Math.max(s.g, Math.min(g, maxTotal - n)); }
  // золотых — не больше, чем золотых яиц из плана сервера успело упасть
  const fell = n + g + FELL_SLACK;
  const capPlan = (s.gold || []).filter((i) => i <= fell).length;
  if (g > capPlan) { n += g - Math.max(s.g, capPlan); g = Math.max(s.g, capPlan); }   // лишние «золотые» считаем зелёными
  const day = dayStat(p);
  const dn = Math.max(0, Math.min(n - s.n, DAY_GREEN - day.n));
  const dg = Math.max(0, Math.min(g - s.g, DAY_GOLD - day.g));
  const capped = (n - s.n > dn) || (g - s.g > dg);
  s.n = n; s.g = g;   // сверх лимита — не начисляется и не переносится
  let cur = p;
  const upd = {};
  if (dn > 0 || dg > 0) {
    const st = { ...(p.stats || {}) };
    st.eggsGameGreen = Math.floor(st.eggsGameGreen || 0) + dn;
    st.eggsGameGold = Math.floor(st.eggsGameGold || 0) + dg;
    if (req.eggsFrom === 'nz') { st.eggsGameNzGreen = Math.floor(st.eggsGameNzGreen || 0) + dn; st.eggsGameNzGold = Math.floor(st.eggsGameNzGold || 0) + dg; }
    Object.assign(upd, {
      eggs: Math.floor(p.eggs || 0) + dn,
      goldenEggs: Math.floor(p.goldenEggs || 0) + dg,
      eggsGameDay: day.d, eggsGameN: day.n + dn, eggsGameG: day.g + dg, eggsGameDayAt: Date.now(),   // EGGS-TOP: при равенстве выше тот, кто набрал раньше
      stats: st,
    });
  }
  // EGGS-REC: рекорд одной партии (очки = все пойманные за партию, и сверх суточного лимита тоже — по проверенному темпу)
  const score = s.n + s.g;
  if (score > Math.floor(p.eggsBest || 0)) Object.assign(upd, { eggsBest: score, eggsBestG: s.g, eggsBestAt: Date.now() });
  const recDay = p.eggsBestDay === day.d ? Math.floor(p.eggsBestDayN || 0) : 0;
  if (score > recDay) Object.assign(upd, { eggsBestDay: day.d, eggsBestDayN: score, eggsBestDayG: s.g, eggsBestDayAt: Date.now() });
  if (Object.keys(upd).length) cur = db.updatePlayer(id, upd) || p;
  res.json({ ok: true, n: s.n, g: s.g, addN: dn, addG: dg, capped, ...info(cur) });
});

router.get('/info', (req, res) => {
  const p = db.getPlayer(String(req.telegramId));
  if (!p) return res.status(404).json({ error: 'no_player' });
  res.json({ ok: true, ...info(p) });
});

export default router;
