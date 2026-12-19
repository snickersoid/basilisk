// VIDIK-API: внутренний банк CROWN для «CROWN Видик» (@CrownVideoAI_Bot).
// Отдельный порт (VIDIK_PORT): наружу не публикуется, в compose только 127.0.0.1.
// Защита: секрет X-Vidik-Key + подпись Telegram initData токеном бота Видика; плательщик — только из неё.
// Деньги: все проверки и записи идут синхронно (без await между чтением и записью), поэтому двойного
// списания при одновременных запросах нет. ref и отметки «уже получил» лежат в той же строке игрока,
// что и баланс, — пишутся в базу вместе с ним.
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import db from '../db.js';
import { gooberLockedAmount } from '../goober.js';
import { VIDIK } from '../vidik-config.js';

const readSecret = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const RE_REF = /^[A-Za-z][A-Za-z0-9_-]{5,63}$/;
const RE_TG = /^[1-9]\d{4,14}$/;
const RE_VIDEO = /^[A-Za-z0-9-]{1,32}$/;
const RE_TASK = /^([1-9]\d{4,14})x[0-9a-f]{8}$/;

let API_KEY = '';
let BOT_TOKEN = '';

function sameText(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Telegram id из подписанного initData или null.
function verifyInit(initData) {
  if (typeof initData !== 'string' || !initData || initData.length > 8192) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  if (!sameText(crypto.createHmac('sha256', key).update(check).digest('hex'), hash)) return null;
  const age = Math.floor(Date.now() / 1000) - Number(params.get('auth_date') || 0);
  if (!(age <= VIDIK.initDataMaxAgeSec && age >= -300)) return null;
  try {
    const id = String(JSON.parse(params.get('user')).id);
    return RE_TG.test(id) ? id : null;
  } catch { return null; }
}

// ── кошелёк: игрок Basilisk или «гость» (ещё не открывал игру, начисления ждут его там) ──
const guests = () => db.getSetting('vidikGuests', {}) || {};
function record(tg) {
  const p = db.getPlayer(tg);
  const v = p ? (p.vidik || {}) : (own(guests(), tg) ? guests()[tg] : {});
  return { player: p, refs: v.refs || {}, seen: v.seen || {}, tasks: v.tasks || {}, pending: p ? 0 : (v.milli || 0) };
}
function balanceOf(tg) {
  const p = db.getPlayer(tg);
  if (!p) return 0;
  return Math.max(0, Math.floor(((Number(p.crown) || 0) - gooberLockedAmount(p)) * 1000 + 1e-6));
}
const blocked = (p) => !!(p && (p.banned || p.withdrawBlocked));

// Одна запись строки: баланс и служебные отметки вместе.
function apply(tg, { delta = 0, ref, entry, seen, tasks }) {
  const p = db.getPlayer(tg);
  const all = p ? null : guests();
  const cur = p ? (p.vidik || {}) : (own(all, tg) ? all[tg] : {});
  const next = { ...cur };
  if (ref) {
    const refs = { ...(cur.refs || {}), [ref]: entry };
    const keys = Object.keys(refs);
    for (const k of keys.slice(0, Math.max(0, keys.length - VIDIK.keepRefs))) delete refs[k];
    next.refs = refs;
  }
  if (seen) next.seen = { ...(cur.seen || {}), [seen.video]: seen.task };
  if (tasks) next.tasks = tasks;
  if (p) {
    const patch = { vidik: next };
    if (delta) patch.crown = +(((Number(p.crown) || 0) + delta / 1000).toFixed(4));
    db.updatePlayer(tg, patch);
  } else {
    next.milli = (cur.milli || 0) + delta;
    db.setSetting('vidikGuests', { ...all, [tg]: next });
  }
}

// Доля площадки: половина (VIDIK.burn) — на сжигание, остаток — площадке.
function platformShare(milli, kind) {
  const burn = Math.floor(milli * VIDIK.burn / 1000);
  const keep = milli - burn;
  const book = db.getSetting('vidikBook', {}) || {};
  db.setSetting('vidikBook', {
    ...book,
    platform: (book.platform || 0) + keep,
    burn: (book.burn || 0) + burn,
    [kind]: (book[kind] || 0) + 1,
  });
  if (VIDIK.platformId) apply(VIDIK.platformId, { delta: keep });
}

const reply = (tg, extra = {}) => ({
  ok: true, error: null, balance: balanceOf(tg), pending: record(tg).pending,
  ref: null, duplicate: false, earned: 0, ...extra,
});
const fail = (tg, error, ref = null) => reply(tg, { ok: false, error, ref });

// Повтор того же ref: тот же запрос — прежний ответ, другой запрос под тем же ref — ошибка.
function replay(tg, ref, sig) {
  const refs = record(tg).refs;
  if (!own(refs, ref)) return null;
  const e = refs[ref];
  if (e.sig !== sig) return fail(tg, 'ref_conflict', ref);
  return reply(tg, { ...e.res, ref, duplicate: true });
}

// ── операции ──
export function coin(from, body) {
  const to = String(body.to_tg ?? ''), ref = String(body.ref ?? '');
  if (!RE_REF.test(ref) || !RE_TG.test(to)) return fail(from, 'bad_request', ref);
  const sig = `coin|${to}`;
  const old = replay(from, ref, sig);
  if (old) return old;
  if (to === from) return fail(from, 'self', ref);
  if (blocked(db.getPlayer(from))) return fail(from, 'blocked', ref);
  const price = VIDIK.coin.price;
  if (balanceOf(from) < price) return fail(from, 'funds', ref);
  const toAuthor = Math.floor(price * VIDIK.coin.author / 1000);
  apply(from, { delta: -price, ref, entry: { sig, res: {} } });
  apply(to, { delta: toAuthor });
  platformShare(price - toAuthor, 'coins');
  console.log(`[vidik] coin ${from} -> ${to} ${price} ref=${ref}`);
  return reply(from, { ref });
}

const minPrice = (durationSec) =>
  VIDIK.task.base + Math.max(0, Math.ceil((durationSec - 60) / 60)) * VIDIK.task.perExtraMinute;

export function taskCreate(owner, body) {
  const T = VIDIK.task;
  const ref = String(body.ref ?? ''), video = String(body.video_id ?? '');
  const views = Number(body.views), duration = Number(body.duration);
  if (!RE_REF.test(ref) || !RE_VIDEO.test(video) || !Number.isInteger(views) || views < 1 || views > T.maxViews
      || !(duration > 0 && duration <= T.maxDurationSec)) return fail(owner, 'bad_request', ref);
  const asked = body.price === undefined || body.price === null ? null : Number(body.price);
  const sig = `create|${video}|${views}|${duration}|${asked}`;
  const old = replay(owner, ref, sig);
  if (old) return old;
  const price = asked === null ? minPrice(duration) : asked;
  if (!Number.isInteger(price) || price < minPrice(duration) || price > T.maxPrice || price % T.priceStep) return fail(owner, 'bad_price', ref);
  const p = db.getPlayer(owner);
  if (blocked(p)) return fail(owner, 'blocked', ref);
  const budget = price * views;
  if (balanceOf(owner) < budget) return fail(owner, 'funds', ref);
  const tasks = { ...record(owner).tasks };
  if (Object.values(tasks).filter(t => t.left > 0).length >= T.maxOpen) return fail(owner, 'too_many', ref);
  const closed = Object.keys(tasks).filter(k => !(tasks[k].left > 0));
  for (const k of closed.slice(0, Math.max(0, closed.length - T.keepClosed))) delete tasks[k];
  let id;
  do { id = `${owner}x${crypto.randomBytes(4).toString('hex')}`; } while (own(tasks, id));
  tasks[id] = { video, price, views, left: views, at: Math.floor(Date.now() / 1000) };
  const res = { task_id: id, link: `https://t.me/${VIDIK.bot}?startapp=v${video}_t${id}`, price, views, reserved: budget };
  apply(owner, { delta: -budget, ref, entry: { sig, res }, tasks });
  console.log(`[vidik] task ${id} video=${video} price=${price} views=${views} reserved=${budget} ref=${ref}`);
  return reply(owner, { ...res, ref });
}

export function taskCancel(owner, body) {
  const ref = String(body.ref ?? ''), id = String(body.task_id ?? '');
  if (!RE_REF.test(ref)) return fail(owner, 'bad_request', ref);
  const sig = `cancel|${id}`;
  const old = replay(owner, ref, sig);
  if (old) return old;
  const tasks = record(owner).tasks;
  if (!own(tasks, id)) return fail(owner, 'task', ref);
  const t = tasks[id];
  if (!(t.left > 0)) return fail(owner, 'task_done', ref);
  const refunded = t.left * t.price;
  const res = { task_id: id, refunded };
  apply(owner, { delta: refunded, ref, entry: { sig, res }, tasks: { ...tasks, [id]: { ...t, left: 0, cancelled: t.left } } });
  console.log(`[vidik] cancel ${id} refunded=${refunded} ref=${ref}`);
  return reply(owner, { ...res, ref });
}

export function taskComplete(viewer, body) {
  const ref = String(body.ref ?? ''), id = String(body.task_id ?? ''), video = String(body.video_id ?? '');
  if (!RE_REF.test(ref) || !RE_VIDEO.test(video)) return fail(viewer, 'bad_request', ref);
  const sig = `complete|${id}|${video}`;
  const old = replay(viewer, ref, sig);
  if (old) return old;
  const m = RE_TASK.exec(id);
  const owner = m && m[1];
  const tasks = owner ? record(owner).tasks : {};
  if (!own(tasks, id) || tasks[id].video !== video) return fail(viewer, 'task', ref);
  if (owner === viewer) return fail(viewer, 'self', ref);
  if (own(record(viewer).seen, video)) return fail(viewer, 'task_used', ref);
  const t = tasks[id];
  if (!(t.left > 0)) return fail(viewer, 'task_done', ref);
  if (blocked(db.getPlayer(viewer))) return fail(viewer, 'blocked', ref);
  if (blocked(db.getPlayer(owner))) return fail(viewer, 'task', ref);
  const toAuthor = VIDIK.task.authorCoin;
  const rest = t.price - toAuthor;
  const toViewer = Math.floor(rest * VIDIK.task.viewer / 1000);
  apply(owner, { delta: toAuthor, tasks: { ...tasks, [id]: { ...t, left: t.left - 1 } } });
  apply(viewer, { delta: toViewer, ref, entry: { sig, res: { earned: toViewer } }, seen: { video, task: id } });
  platformShare(rest - toViewer, 'completes');
  console.log(`[vidik] complete ${id} viewer=${viewer} earned=${toViewer} left=${t.left - 1} ref=${ref}`);
  return reply(viewer, { ref, earned: toViewer });
}

// ── HTTP ──
export function startVidikApi() {
  if (process.env.VIDIK_API !== '1') return null;
  API_KEY = readSecret(process.env.VIDIK_KEY_FILE || '/run/vidik/api.key');
  BOT_TOKEN = readSecret(process.env.VIDIK_TOKEN_FILE || '/run/vidik/bot.token');
  if (API_KEY.length < 32 || !BOT_TOKEN) { console.error('[vidik] не запущен: нет секрета или токена бота'); return null; }

  const app = express();
  app.disable('x-powered-by');
  app.get('/vidik/health', (req, res) => res.json({ ok: true }));
  app.use((req, res, next) => {
    // через nginx сюда ходить нельзя
    if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) return res.status(403).json({ ok: false, error: 'forbidden' });
    if (!sameText(req.headers['x-vidik-key'] || '', API_KEY)) return res.status(403).json({ ok: false, error: 'forbidden' });
    next();
  });
  app.use(express.json({ limit: '32kb' }));

  const route = (path, fn) => app.post(path, async (req, res) => {
    try {
      const tg = verifyInit(req.body?.initData);
      if (!tg) return res.status(401).json({ ok: false, error: 'auth' });
      const out = fn(tg, req.body);                       // синхронно: проверка и запись без разрыва
      await Promise.race([db.flush(), new Promise(r => setTimeout(r, 3000))]);
      res.json(out);
    } catch (e) {
      console.error('[vidik]', path, e.message);
      res.status(500).json({ ok: false, error: 'server' });
    }
  });
  route('/vidik/balance', (tg) => reply(tg));
  route('/vidik/coin', coin);
  route('/vidik/task/create', taskCreate);
  route('/vidik/task/cancel', taskCancel);
  route('/vidik/task/complete', taskComplete);
  app.use((err, req, res, next) => res.status(400).json({ ok: false, error: 'bad_request' }));

  const port = Number(process.env.VIDIK_PORT || 3002);
  return app.listen(port, () => console.log(`[vidik] internal API on :${port}`));
}
