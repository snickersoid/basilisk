// Золотые яйца в Basilisk (Олег 18.10.2026). Крафтятся в лаборатории Crownville и приходят сюда
// по мосту (POST /api/internal/golden-eggs, X-Event-Secret). Здесь их продают и покупают за CROWN
// (не ниже флора) и отправляют в Crown Miner — корм для бура (хаб CrownPay, идемпотентно по ref).
// Флор = фикс 1 CROWN за золотое яйцо (Олег 18.10.2026).
import express from 'express';
import { gooberSpendable } from '../goober.js';
import crypto from 'crypto';
import db from '../db.js';
import { MARKET, marketFloorPerEgg } from '../config.js';
import { publicPlayer } from './farm.js';
import { creditReferralFromFeeCrown } from '../referral.js';
import { notifyPlayer } from '../notify.js';
import { completedHydraCount } from '../economy.js';
import { postGoldenTradeToChat } from '../chat-feed.js';

const router = express.Router();
export const internalGoldenRouter = express.Router();

const SECRET = process.env.EVENT_BRIDGE_SECRET || process.env.EVENT_MINT_SECRET || process.env.INTERNAL_SECRET || '';
const MINER_HUB = (process.env.CROWNPAY_HUB || 'https://test.crownville.online/cmapi').replace(/\/$/, '');
const MINER_KEY = process.env.CROWNPAY_KEY || '';
const EGGS_PER_GOLDEN = 1000;
const ORDERS_KEY = 'goldenOrders';
const IN_KEY = 'goldenEggsIn';
const MAX_ACTIVE_PER_PLAYER = 20;

function authedSecret(req) {
  if (!SECRET) return false;
  const got = String(req.headers['x-event-secret'] || '');
  if (got.length !== SECRET.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(SECRET)); } catch { return false; }
}

function treasuryCrownAdd(amount) {
  const cur = Number(db.getSetting('treasuryCrown', 0));
  db.setSetting('treasuryCrown', +(cur + amount).toFixed(2));
}

// Флор золотого яйца в CROWN. Олег 18.10.2026: фикс 1 CROWN (было 1000 яиц × флор × курс ≈ 35 —
// буры не окупались для тех, кто фармит ~30 CROWN/сутки).
const GOLDEN_FLOOR_CROWN = 1;
export function goldenFloorCrown() {
  return GOLDEN_FLOOR_CROWN;
}

function book() {
  const b = db.getSetting(ORDERS_KEY, null);
  const r = (b && b.orders) ? b : { seq: 0, orders: {}, trades: [] };
  if (!r.bids) r.bids = {};   // ордера на покупку (Олег 18.10.2026), отдельно от лотов на продажу
  return r;
}
function saveBook(b) {
  // держим книгу компактной: закрытые ордера старше 3 суток удаляем, сделок — последние 200
  const cut = Math.floor(Date.now() / 1000) - 3 * 86400;
  for (const [id, o] of Object.entries(b.orders)) if (o.status !== 'active' && (o.closedAt || 0) < cut) delete b.orders[id];
  for (const [id, o] of Object.entries(b.bids || {})) if (o.status !== 'active' && (o.closedAt || 0) < cut) delete b.bids[id];
  b.trades = (b.trades || []).slice(-200);
  db.setSetting(ORDERS_KEY, b);
}
// Сводка рынка золотых для поста в чат (Олег 13.12.2026). Только чтение.
export function goldenMarketStats() {
  const b = book();
  const live = (m) => Object.values(m || {}).filter((o) => o.status === 'active' && o.amount > 0);
  const side = (list, best) => {
    const price = list.length ? best(...list.map((o) => o.price)) : 0;
    const sum = (l) => l.reduce((n, o) => n + o.amount, 0);
    return { price, qty: sum(list.filter((o) => o.price === price)), total: sum(list) };
  };
  const ask = side(live(b.orders), Math.min), bid = side(live(b.bids), Math.max);
  const trades = b.trades || [];
  const from = Math.floor(Date.now() / 1000) - 86400;
  const day = trades.filter((t) => t.at >= from);
  const dayQty = day.reduce((n, t) => n + t.qty, 0);
  return {
    prices: trades.slice(-60).map((t) => t.price),
    ask: ask.price, askQty: ask.qty, askTotal: ask.total,
    bid: bid.price, bidQty: bid.qty, bidTotal: bid.total,
    dayQty, dayAvg: dayQty ? day.reduce((n, t) => n + t.qty * t.price, 0) / dayQty : 0,
  };
}

// ── Гидры несут золотые яйца (Олег 18.10.2026): каждая готовая Гидра 10 (текущая + архив) даёт
// 1 золотое яйцо в сутки на тот же баланс goldenEggs (продать / отправить в Crown Miner).
// Сутки — по МСК; страж p.goldenHydraDay === dayNo → рестарт не задвоит, пропуск догонит в тот же день.
// HYDRA-GOLDEN-OFF (Олег 09.12.2026): Гидр перевели в карты Crown Cards — золотые больше не несут
// (доход 300/ч закрыт 27.11, HYDRA-STOP). Уже начисленное не отбирается.
// Возврат без правки кода: settings 'hydraGoldenOn' = true (читается при старте → нужен рестарт);
// по умолчанию выключено. Новые золотые — крафт в Crownville и миниигра.
const HYDRA_GOLDEN_PER_DAY = 1;
export const mskDayNo = () => Math.floor((Date.now() + 3 * 3600000) / 86400000);
function hydraGoldenOn() { return db.getSetting('hydraGoldenOn', false) === true; }
export function hydraGoldenTick() {
  if (!hydraGoldenOn()) return;
  const day = mskDayNo();
  let paid = 0, total = 0;
  for (const p of db.listPlayers()) {
    if (!p || p.banned || p.goldenHydraDay === day) continue;
    const n = completedHydraCount(p);
    if (!(n > 0)) continue;
    const add = n * HYDRA_GOLDEN_PER_DAY;
    const cur = db.getPlayer(p.id) || p;
    db.updatePlayer(p.id, { goldenEggs: Math.floor(cur.goldenEggs || 0) + add, goldenHydraDay: day });
    paid++; total += add;
  }
  if (paid) console.log(`[golden] Гидры: +${total} золотых яиц → ${paid} игрокам (день ${day})`);
}

const pubBid = (o, me) => ({ id: o.id, amount: o.amount, price: o.price, total: +(o.amount * o.price).toFixed(2), mine: String(o.buyerId) === String(me), createdAt: o.createdAt });
const pub = (o, me) => ({ id: o.id, amount: o.amount, price: o.price, total: +(o.amount * o.price).toFixed(2), mine: String(o.sellerId) === String(me), createdAt: o.createdAt });

// ── Crown Miner ──
async function minerGoldEggs(body) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(MINER_HUB + '/api/crownpay/goldeggs', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrownPay-Key': MINER_KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      let j = null; try { j = await r.json(); } catch { j = null; }
      if (j && j.ok) return { ok: true, j };
      if (r.status >= 400 && r.status < 500) return { ok: false, final: true, error: (j && j.error) || ('http_' + r.status) };
    } catch { /* сеть/таймаут — повтор тем же ref */ }
  }
  return { ok: false, final: false };
}
const settling = new Set();   // один проход досылки на игрока за раз — иначе возврат мог бы задвоиться
async function settlePending(id) {
  const p = db.getPlayer(id);
  const list = (p && Array.isArray(p.goldenPendingMiner)) ? p.goldenPendingMiner : [];
  if (!list.length || settling.has(id)) return;
  settling.add(id);
  try {
    const done = new Set(); let back = 0;
    for (const x of list) {
      const r = await minerGoldEggs({ uid: String(id), add: x.count, ref: x.ref });
      if (r.ok) { done.add(x.ref); continue; }
      if (r.final) { done.add(x.ref); back += x.count; }
    }
    const cur = db.getPlayer(id);
    const keep = (Array.isArray(cur.goldenPendingMiner) ? cur.goldenPendingMiner : []).filter((x) => !done.has(x.ref));
    db.updatePlayer(id, { goldenPendingMiner: keep, goldenEggs: Math.floor(cur.goldenEggs || 0) + back });
  } finally { settling.delete(id); }
}

router.get('/', async (req, res) => {
  const me = String(req.telegramId);
  if (MINER_KEY) { try { await settlePending(me); } catch (e) { console.warn('[golden] pending', e.message); } }
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  const b = book();
  const active = Object.values(b.orders).filter((o) => o.status === 'active' && o.amount > 0);
  const orders = active.filter((o) => String(o.sellerId) !== me).sort((a, b2) => a.price - b2.price || a.createdAt - b2.createdAt).slice(0, 100).map((o) => pub(o, me));
  const mine = active.filter((o) => String(o.sellerId) === me).sort((a, b2) => b2.createdAt - a.createdAt).map((o) => pub(o, me));
  const trades = (b.trades || []).slice(-20).reverse();
  const bids = Object.values(b.bids).filter((o) => o.status === 'active' && o.amount > 0)
    .sort((a, b2) => b2.price - a.price || a.createdAt - b2.createdAt).slice(0, 100).map((o) => pubBid(o, me));
  let miner = null;
  if (MINER_KEY) {
    try {
      const r = await fetch(MINER_HUB + '/api/crownpay/goldeggs', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrownPay-Key': MINER_KEY }, body: JSON.stringify({ uid: me }), signal: AbortSignal.timeout(4000) });
      const j = await r.json().catch(() => null);
      miner = j && j.ok ? j.feed : (j && j.error === 'no_player' ? { noPlayer: true } : null);
    } catch { miner = null; }
  }
  res.json({
    goldenEggs: Math.floor(p.goldenEggs || 0), crown: +(p.crown || 0).toFixed(2),
    pendingToMiner: (Array.isArray(p.goldenPendingMiner) ? p.goldenPendingMiner : []).reduce((t, x) => t + (x.count || 0), 0),
    hydraPerDay: hydraGoldenOn() ? completedHydraCount(p) * HYDRA_GOLDEN_PER_DAY : 0,
    floor: goldenFloorCrown(), feePct: MARKET.feePct, orders, mine, bids, trades, minerEnabled: !!MINER_KEY, miner,
  });
});

// Выставить на продажу: { amount, price } — price за 1 золотое яйцо в CROWN, не ниже флора.
router.post('/sell', (req, res) => {
  const me = String(req.telegramId);
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  // Запрет выставлять лоты/ордера (Дрон 13.11.2026): admin /market-ban.
  if (p.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const amount = Math.floor(Number(req.body?.amount) || 0);
  const price = +(Number(req.body?.price) || 0).toFixed(2);
  const floor = goldenFloorCrown();
  if (floor == null) return res.status(503).json({ error: 'rate_unavailable' });
  if (!(amount >= 1 && amount <= 100000)) return res.status(400).json({ error: 'bad_amount' });
  if (!(price >= floor) || price > 1000000) return res.status(400).json({ error: 'below_floor', floor });
  const have = Math.floor(p.goldenEggs || 0);
  if (have < amount) return res.status(400).json({ error: 'not_enough_golden', have, need: amount });
  const b = book();
  const myActive = Object.values(b.orders).filter((o) => o.status === 'active' && String(o.sellerId) === me).length;
  if (myActive >= MAX_ACTIVE_PER_PLAYER) return res.status(400).json({ error: 'too_many_orders', max: MAX_ACTIVE_PER_PLAYER });
  const player = db.updatePlayer(me, { goldenEggs: have - amount });   // эскроу
  const id = ++b.seq;
  b.orders[id] = { id, sellerId: me, amount, price, status: 'active', createdAt: Math.floor(Date.now() / 1000) };
  saveBook(b);
  console.log(`[golden] ${me} выставил ${amount} по ${price} CROWN (#${id})`);
  res.json({ ok: true, order: pub(b.orders[id], me), player: publicPlayer(player) });
});

// Купить: { orderId, amount? } — можно часть лота. Покупатель платит CROWN, продавцу 90%, 10% — игре.
router.post('/buy', (req, res) => {
  const me = String(req.telegramId);
  const buyer = db.getPlayer(me);
  if (!buyer) return res.status(404).json({ error: 'player_not_found' });
  // Запрет покупать/продавать в ордера (Дрон 13.11.2026): admin /market-ban.
  if (buyer.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const b = book();
  const o = b.orders[parseInt(req.body?.orderId, 10)];
  if (!o || o.status !== 'active' || !(o.amount > 0)) return res.status(400).json({ error: 'order_unavailable' });
  if (String(o.sellerId) === me) return res.status(400).json({ error: 'own_order' });
  const qty = Math.min(o.amount, Math.max(1, Math.floor(Number(req.body?.amount) || o.amount)));
  const total = +(qty * o.price).toFixed(2);
  if (gooberSpendable(buyer) < total) return res.status(400).json({ error: 'insufficient_crown', need: total, have: +(buyer.crown || 0).toFixed(2) });
  const fee = +(total * MARKET.feePct).toFixed(2);
  const sellerGets = +(total - fee).toFixed(2);
  const now = Math.floor(Date.now() / 1000);
  const updBuyer = db.updatePlayer(me, { crown: +((buyer.crown || 0) - total).toFixed(2), goldenEggs: Math.floor(buyer.goldenEggs || 0) + qty });
  const seller = db.getPlayer(o.sellerId);
  if (seller) db.updatePlayer(seller.id, { crown: +((seller.crown || 0) + sellerGets).toFixed(2) });
  o.amount -= qty;
  if (o.amount <= 0) { o.status = 'sold'; o.closedAt = now; }
  b.trades = [...(b.trades || []), { at: now, qty, price: o.price }];
  saveBook(b);
  const refBonus = creditReferralFromFeeCrown(me, total, fee);
  treasuryCrownAdd(+(fee - refBonus).toFixed(2));
  // GOLD-PART (Олег 06.12.2026): лот выкупается частями — продавцу пишем, сколько в нём осталось.
  notifyPlayer(o.sellerId, `🌟 Продано <b>${qty}</b> золот. яиц за ${total} CROWN.\nЗачислено <b>${sellerGets} CROWN</b>.`
    + (o.amount > 0 ? `\nВ лоте осталось: <b>${o.amount}</b>.` : ''));
  postGoldenTradeToChat(buyer, 'buy', qty, total);
  console.log(`[golden] ${me} купил ${qty} у ${o.sellerId} по ${o.price} = ${total} CROWN (#${o.id}${o.amount > 0 ? `, осталось ${o.amount}` : ''})`);
  res.json({ ok: true, bought: qty, paid: total, player: publicPlayer(updBuyer) });
});

router.post('/cancel', (req, res) => {
  const me = String(req.telegramId);
  const b = book();
  const o = b.orders[parseInt(req.body?.orderId, 10)];
  if (!o || o.status !== 'active' || String(o.sellerId) !== me) return res.status(400).json({ error: 'order_unavailable' });
  const p = db.getPlayer(me);
  const back = o.amount;
  o.amount = 0; o.status = 'cancelled'; o.closedAt = Math.floor(Date.now() / 1000);
  saveBook(b);
  const player = db.updatePlayer(me, { goldenEggs: Math.floor(p.goldenEggs || 0) + back });
  res.json({ ok: true, returned: back, player: publicPlayer(player) });
});

// ── Ордера на покупку (Олег 18.10.2026): «Купить золотые яйца» по своей цене ──
// Разместить: { amount, price } — CROWN (amount × price) резервируются сразу, цена не ниже флора.
router.post('/bid', (req, res) => {
  const me = String(req.telegramId);
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  // Запрет выставлять лоты/ордера (Дрон 13.11.2026): admin /market-ban.
  if (p.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const amount = Math.floor(Number(req.body?.amount) || 0);
  const price = +(Number(req.body?.price) || 0).toFixed(2);
  const floor = goldenFloorCrown();
  if (!(amount >= 1 && amount <= 100000)) return res.status(400).json({ error: 'bad_amount' });
  if (!(price >= floor) || price > 1000000) return res.status(400).json({ error: 'below_floor', floor });
  const total = +(amount * price).toFixed(2);
  if (gooberSpendable(p) < total) return res.status(400).json({ error: 'insufficient_crown', need: total, have: +(p.crown || 0).toFixed(2) });
  const b = book();
  const myActive = Object.values(b.bids).filter((o) => o.status === 'active' && String(o.buyerId) === me).length;
  if (myActive >= MAX_ACTIVE_PER_PLAYER) return res.status(400).json({ error: 'too_many_orders', max: MAX_ACTIVE_PER_PLAYER });
  const player = db.updatePlayer(me, { crown: +((p.crown || 0) - total).toFixed(2) });   // эскроу CROWN
  const id = ++b.seq;
  b.bids[id] = { id, buyerId: me, amount, price, escrow: total, status: 'active', createdAt: Math.floor(Date.now() / 1000) };
  saveBook(b);
  console.log(`[golden] ${me} ордер на покупку ${amount} по ${price} CROWN, резерв ${total} (#b${id})`);
  res.json({ ok: true, bid: pubBid(b.bids[id], me), player: publicPlayer(player) });
});

// Продать в чужой ордер: { bidId, amount? }. Продавец отдаёт золотые яйца, получает CROWN минус комиссия.
router.post('/bid-fill', (req, res) => {
  const me = String(req.telegramId);
  const seller = db.getPlayer(me);
  if (!seller) return res.status(404).json({ error: 'player_not_found' });
  // Запрет покупать/продавать в ордера (Дрон 13.11.2026): admin /market-ban.
  if (seller.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const b = book();
  const o = b.bids[parseInt(req.body?.bidId, 10)];
  if (!o || o.status !== 'active' || !(o.amount > 0)) return res.status(400).json({ error: 'order_unavailable' });
  if (String(o.buyerId) === me) return res.status(400).json({ error: 'own_order' });
  const qty = Math.min(o.amount, Math.max(1, Math.floor(Number(req.body?.amount) || o.amount)));
  const have = Math.floor(seller.goldenEggs || 0);
  if (have < qty) return res.status(400).json({ error: 'not_enough_golden', have, need: qty });
  const total = o.amount === qty ? +(o.escrow).toFixed(2) : Math.min(+(o.escrow).toFixed(2), +(qty * o.price).toFixed(2));
  const fee = +(total * MARKET.feePct).toFixed(2);
  const sellerGets = +(total - fee).toFixed(2);
  const now = Math.floor(Date.now() / 1000);
  const updSeller = db.updatePlayer(me, { goldenEggs: have - qty, crown: +((seller.crown || 0) + sellerGets).toFixed(2) });
  const buyer = db.getPlayer(o.buyerId);
  if (buyer) db.updatePlayer(buyer.id, { goldenEggs: Math.floor(buyer.goldenEggs || 0) + qty });
  o.amount -= qty;
  o.escrow = +(o.escrow - total).toFixed(2);
  if (o.amount <= 0) { o.status = 'filled'; o.closedAt = now; }
  b.trades = [...(b.trades || []), { at: now, qty, price: o.price }];
  saveBook(b);
  const refBonus = creditReferralFromFeeCrown(o.buyerId, total, fee);
  treasuryCrownAdd(+(fee - refBonus).toFixed(2));
  notifyPlayer(o.buyerId, `🌟 Твой ордер исполнен: куплено <b>${qty}</b> золот. яиц по ${o.price} CROWN.`);
  postGoldenTradeToChat(seller, 'sell', qty, total);
  console.log(`[golden] ${me} продал ${qty} в ордер ${o.buyerId} по ${o.price} = ${total} CROWN (#b${o.id})`);
  res.json({ ok: true, sold: qty, received: sellerGets, player: publicPlayer(updSeller) });
});

router.post('/bid-cancel', (req, res) => {
  const me = String(req.telegramId);
  const b = book();
  const o = b.bids[parseInt(req.body?.bidId, 10)];
  if (!o || o.status !== 'active' || String(o.buyerId) !== me) return res.status(400).json({ error: 'order_unavailable' });
  const p = db.getPlayer(me);
  const back = +(o.escrow || 0).toFixed(2);
  o.amount = 0; o.escrow = 0; o.status = 'cancelled'; o.closedAt = Math.floor(Date.now() / 1000);
  saveBook(b);
  const player = db.updatePlayer(me, { crown: +((p.crown || 0) + back).toFixed(2) });
  console.log(`[golden] ${me} снял ордер на покупку #b${o.id}, возврат ${back} CROWN`);
  res.json({ ok: true, returned: back, player: publicPlayer(player) });
});

// Отправить в Crown Miner: { count }. Списываем до запроса; явный отказ — вернуть; нет ответа — в досылку.
router.post('/send-miner', async (req, res) => {
  const me = String(req.telegramId);
  if (!MINER_KEY) return res.status(503).json({ error: 'miner_off' });
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  const count = Math.floor(Number(req.body?.count) || 0);
  if (!(count >= 1 && count <= 100000)) return res.status(400).json({ error: 'bad_amount' });
  const have = Math.floor(p.goldenEggs || 0);
  if (have < count) return res.status(400).json({ error: 'not_enough_golden', have, need: count });
  db.updatePlayer(me, { goldenEggs: have - count });
  const ref = `bsge_${me}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const r = await minerGoldEggs({ uid: me, add: count, ref });
  const cur = db.getPlayer(me);
  if (r.ok) {
    console.log(`[golden→miner] ${me} -${count} → Crown Miner (${ref})`);
    return res.json({ ok: true, sent: count, miner: r.j.feed || null, player: publicPlayer(cur) });
  }
  if (r.final) {
    const back = db.updatePlayer(me, { goldenEggs: Math.floor(cur.goldenEggs || 0) + count });
    return res.status(400).json({ error: r.error === 'no_player' ? 'miner_no_player' : 'miner_rejected', player: publicPlayer(back) });
  }
  const upd = db.updatePlayer(me, { goldenPendingMiner: [...(Array.isArray(cur.goldenPendingMiner) ? cur.goldenPendingMiner : []), { ref, count, at: Date.now() }] });
  console.warn(`[golden→miner] ${me} нет ответа Miner, ${count} в досылке (${ref})`);
  return res.status(202).json({ ok: true, pending: true, sent: count, player: publicPlayer(upd) });
});

// ── Приём из Crownville: { telegramId, amount, ref } ──
internalGoldenRouter.post('/golden-eggs', (req, res) => {
  if (!authedSecret(req)) return res.status(401).json({ error: 'unauthorized' });
  const id = String(req.body?.telegramId || req.body?.userId || '');
  const amount = Math.floor(Number(req.body?.amount) || 0);
  const ref = String(req.body?.ref || '').slice(0, 80);
  if (!/^\d{5,}$/.test(id)) return res.status(400).json({ error: 'bad_id' });
  if (!ref) return res.status(400).json({ error: 'no_ref' });
  if (!(amount >= 1 && amount <= 100000)) return res.status(400).json({ error: 'bad_amount' });
  const p = db.getPlayer(id);
  if (!p) return res.status(404).json({ error: 'no_player' });
  const led = db.getSetting(IN_KEY, {}) || {};
  if (led[ref]) return res.json({ ok: true, replay: true, goldenEggs: Math.floor(p.goldenEggs || 0) });
  const upd = db.updatePlayer(id, { goldenEggs: Math.floor(p.goldenEggs || 0) + amount });
  led[ref] = { id, amount, at: Math.floor(Date.now() / 1000) };
  const keys = Object.keys(led);
  if (keys.length > 20000) keys.sort((a, b) => led[a].at - led[b].at).slice(0, keys.length - 20000).forEach((k) => delete led[k]);
  db.setSetting(IN_KEY, led);
  console.log(`[golden] +${amount} из Crownville → ${id} (${ref})`);
  res.json({ ok: true, goldenEggs: Math.floor(upd.goldenEggs || 0) });
});

export default router;
