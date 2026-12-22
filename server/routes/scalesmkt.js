// SCALES-MKT (Олег 01.12.2026, на согласовании у Алексея): P2P-рынок золотых чешуек — заявки на покупку.
// Покупатель ставит заявку «хочу N чешуек по цене P CROWN за штуку», CROWN (N × P) уходят в эскроу сразу.
// Продавец продаёт в заявку часть или всё: покупатель получает ровно q чешуек, продавец — q × P CROWN
// из эскроу; сверху продавец платит сбор 10% чешуйками (ceil), сбор сгорает.
// Деньги — в целых единицах 0,0001 CROWN (u): цена шагом 0,0001 → q × P(u) целое, float не копится.
// player.crown везде с 2 знаками (решение 01.12): резерв округляется ВВЕРХ до 0,01, выплата продавцу — ВНИЗ
// до 0,01 (в пользу покупателя); разница остаётся в резерве и возвращается покупателю при отмене, истечении
// или сразу при полном исполнении.
// Атомарность: все обработчики синхронные (между проверкой и записью нет await) → два запроса не
// разойдутся. Одна запись на строку за раз: игрок-продавец, игрок-покупатель, книга заявок
// (settings.scalesBook) и учёт (settings.scalesMktStats) — по одному updatePlayer/setSetting.
import express from 'express';
import db from '../db.js';
import { gooberSpendable } from '../goober.js';
import { publicPlayer } from './farm.js';
import { notifyPlayer } from '../notify.js';
import { scalesMarketOn, swState } from '../sw1212.js';   // PKG-1212
import { goldenMarketStats } from './golden.js';   // ADV-CABINET: ориентир цены чешуйки от золотого яйца
import { createStarsInvoice, registerStarsHandler, refundStars } from '../payments.js';   // ADV-CABINET: чешуйки за Stars
import { STARS_MARKET } from '../config.js';

const router = express.Router();
export const SMK = {
  minQty: 100, maxQty: 1000000,        // чешуек в заявке
  minPrice: 0.0001, maxPrice: 1,       // CROWN за 1 чешуйку, шаг 0,0001
  feePct: 0.10,                        // сбор продавца чешуйками сверху, сгорает
  maxOpen: 6,                          // открытых заявок на игрока
  ttlDays: 14,                         // заявка старше — закрывается с возвратом
  hintDiv: 89,                         // ориентир: цена золотого яйца / 89
};
const BOOK = 'scalesBook', STATS = 'scalesMktStats';
const U = 10000;                                        // 1 CROWN = 10000 u
const toU = (x) => Math.round((Number(x) || 0) * U);
const fromU = (u) => +(u / U).toFixed(4);
const int = (v) => Math.max(0, Math.floor(Number(v) || 0));
const now = () => Math.floor(Date.now() / 1000);
const feeOf = (q) => Math.ceil(q * SMK.feePct - 1e-9);
const CENT = 100;                                       // 0,01 CROWN в u
const upCent = (u) => Math.ceil(u / CENT) * CENT, downCent = (u) => Math.floor(u / CENT) * CENT;

function book() {
  const b = db.getSetting(BOOK, null);
  return b && b.bids ? { seq: b.seq || 0, bids: { ...b.bids }, asks: { ...(b.asks || {}) }, trades: [...(b.trades || [])] } : { seq: 0, bids: {}, asks: {}, trades: [] };
}
function saveBook(b) {
  const cut = now() - 3 * 86400;   // закрытые заявки держим 3 суток, сделок — последние 300
  for (const [id, o] of Object.entries(b.bids)) if (o.status !== 'active' && (o.closedAt || 0) < cut) delete b.bids[id];
  for (const [id, o] of Object.entries(b.asks || {})) if (o.status !== 'active' && (o.closedAt || 0) < cut) delete b.asks[id];
  b.trades = b.trades.slice(-300);
  db.setSetting(BOOK, b);
}
function addStats(d) {
  const s = db.getSetting(STATS, null) || {};
  db.setSetting(STATS, {
    turnoverScales: int(s.turnoverScales) + (d.scales || 0),
    turnoverCrownU: int(s.turnoverCrownU) + (d.crownU || 0), turnoverCrown: fromU(int(s.turnoverCrownU) + (d.crownU || 0)),
    burnedScales: int(s.burnedScales) + (d.burned || 0),
    trades: int(s.trades) + (d.trades || 0), bids: int(s.bids) + (d.bids || 0),
    dustU: int(s.dustU) + (d.dustU || 0),   // ADV-CABINET: округления покупки «сразу», остаются игре
    since: s.since || now(), lastAt: now(),
  });
}
const pub = (o, me) => ({ id: o.id, amount: o.amount, price: fromU(o.priceU), total: fromU(o.escrowU), mine: String(o.buyerId) === String(me), createdAt: o.createdAt, expiresAt: o.createdAt + SMK.ttlDays * 86400 });
const crownU = (p) => toU(p.crown || 0);
const pubAsk = (o, me) => ({ id: o.id, amount: o.amount, price: fromU(o.priceU), mine: String(o.sellerId) === String(me), createdAt: o.createdAt });

// PKG-1212 (Олег 02.12: «цены в чешуйках не фиксируем — решают рекламодатели и P2P»): ориентира
// «золотое яйцо / 89» больше нет — только фактические сделки (avg24h). Поле hint оставлено null для клиента.
// ADV-CABINET 16.12 (Олег: «пересчитать, почём можно покупать чешуйки»): снова показываем ОРИЕНТИР — не
// фиксированную цену. Коридор от цены золотого яйца на P2P: ниже egg/102 выгодно собирать чешуйки в яйцо,
// выше egg/56 (средний ручной выход Дробилки) выгодно дробить яйца на продажу. Середина — egg/80.
function hint() {
  let g = 0;
  try {
    const s = goldenMarketStats();
    g = s.dayAvg > 0 ? s.dayAvg : (s.prices.length ? s.prices[s.prices.length - 1] : 0);
  } catch { g = 0; }
  if (!(g > 0)) return null;
  const r4 = (x) => Math.max(0.0001, Math.round(x * U) / U);
  return { goldenAvg: +g.toFixed(4), lo: r4(g / 102), mid: r4(g / 80), hi: r4(g / 56), perScale: r4(g / 80) };
}

// PKG-1212: рынок открыт, только если наступила дата 12.12 И включён scalesMarketOn (отдельное «да» Алексея).
// Закрыт: GET отвечает {closed:true}, новые заявки и продажи — 403 scales_market_closed; снять свою заявку
// (возврат CROWN) можно всегда; просроченные заявки закрываются с возвратом как раньше.
router.use((req, res, next) => {
  if (scalesMarketOn() || (req.method === 'POST' && (req.path === '/cancel' || req.path === '/ask-cancel'))) return next();
  if (req.method === 'GET') return res.json({ closed: true, sw1212: swState() });
  return res.status(403).json({ error: 'scales_market_closed' });
});

// Закрыть просроченные заявки (старше ttlDays) с полным возвратом эскроу. Одна запись книги на проход.
export function scalesMktSweep() {
  const b = book(), t = now(), cut = t - SMK.ttlDays * 86400;
  let n = 0;
  for (const o of Object.values(b.bids)) {
    if (o.status !== 'active' || o.createdAt > cut) continue;
    const back = int(o.escrowU);
    const p = db.getPlayer(o.buyerId);
    if (p && back > 0) db.updatePlayer(p.id, { crown: fromU(crownU(p) + back) });
    b.bids[o.id] = { ...o, escrowU: 0, status: 'expired', closedAt: t, returnedU: back };
    if (p) notifyPlayer(p.id, `⌛ Заявка на покупку ${o.amount} золотых чешуек закрыта через ${SMK.ttlDays} дней. Возвращено ${fromU(back)} CROWN.\n⌛ Your gold scales buy order closed after ${SMK.ttlDays} days. ${fromU(back)} CROWN returned.`);
    n++;
  }
  if (n) { saveBook(b); console.log(`[scales-mkt] просрочено ${n} заявок`); }
  return n;
}
// COINS-2212: рынок закрыт — вернуть всё из резерва: CROWN покупателям, чешуйки со сбором продавцам. Одна запись книги.
export function scalesMktCloseAll() {
  const b = book(), t = now();
  let n = 0;
  for (const o of Object.values(b.bids)) {
    if (o.status !== 'active') continue;
    const p = db.getPlayer(o.buyerId), back = int(o.escrowU);
    if (p && back > 0) db.updatePlayer(p.id, { crown: fromU(crownU(p) + back) });
    b.bids[o.id] = { ...o, escrowU: 0, status: 'closed', closedAt: t, returnedU: back };
    console.log(`[scales-mkt] закрытие рынка: заявка #${o.id} ${o.buyerId} +${fromU(back)} CROWN`); n++;
  }
  for (const o of Object.values(b.asks)) {
    if (o.status !== 'active') continue;
    const p = db.getPlayer(o.sellerId), back = int(o.amount) + int(o.feeLeft);
    if (p && back > 0) db.updatePlayer(p.id, { goldScales: int(p.goldScales) + back });
    b.asks[o.id] = { ...o, amount: 0, feeLeft: 0, status: 'closed', closedAt: t, returned: back };
    console.log(`[scales-mkt] закрытие рынка: лот #${o.id} ${o.sellerId} +${back} чешуек`); n++;
  }
  if (n) saveBook(b);
  return n;
}
setInterval(() => { try { scalesMktSweep(); } catch (e) { console.warn('[scales-mkt] sweep', e?.message); } }, 600000).unref?.();

router.get('/', (req, res) => {
  const me = String(req.telegramId);
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  scalesMktSweep();
  const b = book(), t = now();
  const active = Object.values(b.bids).filter((o) => o.status === 'active' && o.amount > 0);
  const order = (a, c) => c.priceU - a.priceU || a.createdAt - c.createdAt;
  const bids = active.filter((o) => String(o.buyerId) !== me).sort(order).slice(0, 100).map((o) => pub(o, me));
  const mine = active.filter((o) => String(o.buyerId) === me).sort(order).map((o) => pub(o, me));
  const day = b.trades.filter((x) => x.at >= t - 86400);
  const dq = day.reduce((n, x) => n + x.qty, 0), du = day.reduce((n, x) => n + x.crownU, 0);
  // ADV-CABINET: лоты продажи — дешёвые первыми
  const liveAsks = Object.values(b.asks || {}).filter((o) => o.status === 'active' && o.amount > 0);
  const aOrder = (a, c) => a.priceU - c.priceU || a.createdAt - c.createdAt;
  const asks = liveAsks.filter((o) => String(o.sellerId) !== me).sort(aOrder).slice(0, 100).map((o) => pubAsk(o, me));
  const myAsks = liveAsks.filter((o) => String(o.sellerId) === me).sort(aOrder).map((o) => pubAsk(o, me));
  const askTotal = liveAsks.filter((o) => String(o.sellerId) !== me).reduce((n, o) => n + o.amount, 0);
  res.json({
    goldScales: int(p.goldScales), crown: fromU(crownU(p)),
    asks, myAsks, askTotal,
    bids, mine, trades: b.trades.slice(-30).reverse().map((x) => ({ at: x.at, qty: x.qty, price: fromU(x.priceU) })),
    avg24h: dq ? +(du / dq / U).toFixed(4) : null, vol24h: dq,
    hint: hint(), limits: { ...SMK },
  });
});

// Заявка на покупку: { amount, price }.
router.post('/bid', (req, res) => {
  const me = String(req.telegramId);
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  if (p.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const amount = Number(req.body?.amount);
  const priceU = toU(req.body?.price);
  if (!(Number.isInteger(amount) && amount >= SMK.minQty && amount <= SMK.maxQty)) return res.status(400).json({ error: 'bad_amount', min: SMK.minQty, max: SMK.maxQty });
  if (!(priceU >= toU(SMK.minPrice) && priceU <= toU(SMK.maxPrice)) || Math.abs(Number(req.body?.price) * U - priceU) > 1e-6) return res.status(400).json({ error: 'bad_price', min: SMK.minPrice, max: SMK.maxPrice, step: 0.0001 });
  const totalU = upCent(amount * priceU);   // резерв — вверх до 0,01
  if (toU(gooberSpendable(p)) < totalU) return res.status(400).json({ error: 'insufficient_crown', need: fromU(totalU), have: fromU(crownU(p)) });
  const b = book();
  if (Object.values(b.bids).filter((o) => o.status === 'active' && String(o.buyerId) === me).length >= SMK.maxOpen) return res.status(400).json({ error: 'too_many_bids', max: SMK.maxOpen });
  const player = db.updatePlayer(me, { crown: fromU(crownU(p) - totalU) });   // эскроу CROWN
  const id = ++b.seq;
  b.bids[id] = { id, buyerId: me, amount, priceU, escrowU: totalU, filled: 0, status: 'active', createdAt: now() };
  saveBook(b);
  addStats({ bids: 1 });
  console.log(`[scales-mkt] ${me} заявка #${id}: ${amount} по ${fromU(priceU)}, эскроу ${fromU(totalU)} CROWN`);
  res.json({ ok: true, bid: pub(b.bids[id], me), player: publicPlayer(player) });
});

// Продать в заявку: { bidId, amount }.
router.post('/fill', (req, res) => {
  const me = String(req.telegramId);
  const seller = db.getPlayer(me);
  if (!seller) return res.status(404).json({ error: 'player_not_found' });
  if (seller.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const b = book();
  const o = b.bids[parseInt(req.body?.bidId, 10)];
  if (!o || o.status !== 'active' || !(o.amount > 0)) return res.status(400).json({ error: 'bid_unavailable' });
  if (String(o.buyerId) === me) return res.status(400).json({ error: 'own_bid' });
  const q = Number(req.body?.amount);
  if (!(Number.isInteger(q) && q >= 1)) return res.status(400).json({ error: 'bad_amount' });
  if (q > o.amount) return res.status(400).json({ error: 'over_bid', left: o.amount });
  const fee = feeOf(q);
  const have = int(seller.goldScales);
  if (have < q + fee) return res.status(400).json({ error: 'not_enough_scales', need: q + fee, have, fee });
  const payU = Math.min(int(o.escrowU), downCent(q * o.priceU));   // выплата — вниз до 0,01, в пользу покупателя
  if (payU < CENT) return res.status(400).json({ error: 'pay_too_small', min: Math.min(o.amount, Math.ceil(CENT / o.priceU)) });
  const buyer = db.getPlayer(o.buyerId);
  if (!buyer) return res.status(400).json({ error: 'bid_unavailable' });
  const t = now();
  const upd = db.updatePlayer(me, { goldScales: have - q - fee, crown: fromU(crownU(seller) + payU) });
  const left = o.amount - q, escLeft = int(o.escrowU) - payU;
  const closed = left <= 0;
  // покупателю — одна запись: чешуйки, и (если заявка закрылась с остатком эскроу) возврат CROWN.
  // Продавец и покупатель — разные строки (себе продавать нельзя), buyer прочитан после updatePlayer продавца.
  const fb = db.getPlayer(buyer.id);
  db.updatePlayer(buyer.id, { goldScales: int(fb.goldScales) + q, ...(closed && escLeft > 0 ? { crown: fromU(crownU(fb) + escLeft) } : {}) });
  b.bids[o.id] = { ...o, amount: left, filled: int(o.filled) + q, escrowU: closed ? 0 : escLeft, status: closed ? 'filled' : 'active', ...(closed ? { closedAt: t } : {}) };
  b.trades.push({ at: t, qty: q, priceU: o.priceU, crownU: payU, bid: o.id });
  saveBook(b);
  addStats({ scales: q, crownU: payU, burned: fee, trades: 1 });
  notifyPlayer(buyer.id, `🪙 Твоя заявка: куплено <b>${q}</b> золотых чешуек по ${fromU(o.priceU)} CROWN.${closed ? ' Заявка исполнена.' : ''}\n🪙 Your order: bought <b>${q}</b> gold scales at ${fromU(o.priceU)} CROWN.`);
  console.log(`[scales-mkt] ${me} продал ${q} (+сбор ${fee}) в #${o.id} ${o.buyerId} по ${fromU(o.priceU)} = ${fromU(payU)} CROWN`);
  res.json({ ok: true, sold: q, fee, received: fromU(payU), left, player: publicPlayer(upd) });
});

router.post('/cancel', (req, res) => {
  const me = String(req.telegramId);
  const b = book();
  const o = b.bids[parseInt(req.body?.bidId, 10)];
  if (!o || o.status !== 'active' || String(o.buyerId) !== me) return res.status(400).json({ error: 'bid_unavailable' });
  const p = db.getPlayer(me);
  const back = int(o.escrowU);
  const player = db.updatePlayer(me, { crown: fromU(crownU(p) + back) });
  b.bids[o.id] = { ...o, escrowU: 0, status: 'cancelled', closedAt: now(), returnedU: back };
  saveBook(b);
  console.log(`[scales-mkt] ${me} снял заявку #${o.id}, возврат ${fromU(back)} CROWN`);
  res.json({ ok: true, returned: fromU(back), player: publicPlayer(player) });
});

// ── ADV-CABINET 16.12.2026 (Олег): ЛОТЫ ПРОДАЖИ чешуек и покупка «сразу» для рекламодателей ──
// Продавец выставляет лот: N чешуек по P CROWN; в эскроу уходят N + сбор 10% (ceil) чешуйками.
// Покупатель берёт нужное количество из самых дешёвых лотов (/buy) — CROWN списываются сразу.
// Продавцу — вниз до 0,01 по сумме его лотов, покупатель платит вверх до 0,01 (пыль ≤ 0,01 на продавца
// остаётся игре, учёт dustU). Сбор сгорает по мере продажи; при снятии лота остаток и сбор возвращаются.
// Синхронно, без await: один updatePlayer на строку за запрос (продавцы агрегируются).
const ASK_MIN = 10;

router.post('/ask', (req, res) => {
  const me = String(req.telegramId);
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  if (p.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const amount = Number(req.body?.amount);
  const priceU = toU(req.body?.price);
  if (!(Number.isInteger(amount) && amount >= ASK_MIN && amount <= SMK.maxQty)) return res.status(400).json({ error: 'bad_amount', min: ASK_MIN, max: SMK.maxQty });
  if (!(priceU >= toU(SMK.minPrice) && priceU <= toU(SMK.maxPrice)) || Math.abs(Number(req.body?.price) * U - priceU) > 1e-6) return res.status(400).json({ error: 'bad_price', min: SMK.minPrice, max: SMK.maxPrice, step: 0.0001 });
  const fee = feeOf(amount);
  const have = int(p.goldScales);
  if (have < amount + fee) return res.status(400).json({ error: 'not_enough_scales', need: amount + fee, have, fee });
  const b = book();
  if (Object.values(b.asks).filter((o) => o.status === 'active' && String(o.sellerId) === me).length >= SMK.maxOpen) return res.status(400).json({ error: 'too_many_asks', max: SMK.maxOpen });
  const player = db.updatePlayer(me, { goldScales: have - amount - fee });   // эскроу чешуек + сбора
  const id = ++b.seq;
  b.asks[id] = { id, sellerId: me, amount, priceU, feeLeft: fee, sold: 0, status: 'active', createdAt: now() };
  saveBook(b);
  console.log(`[scales-mkt] ${me} лот #${id}: ${amount} (+сбор ${fee}) по ${fromU(priceU)}`);
  res.json({ ok: true, ask: pubAsk(b.asks[id], me), fee, player: publicPlayer(player) });
});

router.post('/ask-cancel', (req, res) => {
  const me = String(req.telegramId);
  const b = book();
  const o = b.asks[parseInt(req.body?.askId, 10)];
  if (!o || o.status !== 'active' || String(o.sellerId) !== me) return res.status(400).json({ error: 'ask_unavailable' });
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  const back = int(o.amount) + int(o.feeLeft);
  const player = db.updatePlayer(me, { goldScales: int(p.goldScales) + back });
  b.asks[o.id] = { ...o, amount: 0, feeLeft: 0, status: 'cancelled', closedAt: now(), returned: back };
  saveBook(b);
  console.log(`[scales-mkt] ${me} снял лот #${o.id}, возврат ${back} чешуек`);
  res.json({ ok: true, returned: back, player: publicPlayer(player) });
});

// Расчёт покупки q чешуек из самых дешёвых чужих лотов (без записи). payU — что платит покупатель (вверх до 0,01
// по продавцу), sellerPay — что получает каждый продавец (вниз до 0,01).
function planBuy(b, me, amount) {
  const lots = Object.values(b.asks).filter((o) => o.status === 'active' && o.amount > 0 && String(o.sellerId) !== String(me))
    .sort((a, c) => a.priceU - c.priceU || a.createdAt - c.createdAt);
  const available = lots.reduce((n, o) => n + o.amount, 0);
  if (available < amount) return { error: 'not_enough_offers', available };
  let left = amount;
  const take = [], bySeller = {};
  for (const o of lots) {
    if (left <= 0) break;
    const q = Math.min(left, o.amount);
    take.push({ o, q });
    bySeller[o.sellerId] = (bySeller[o.sellerId] || 0) + q * o.priceU;
    left -= q;
  }
  let payU = 0, gotU = 0;
  const sellerPay = {};
  for (const [sid, u] of Object.entries(bySeller)) { payU += upCent(u); sellerPay[sid] = downCent(u); gotU += sellerPay[sid]; }
  if (payU < CENT) return { error: 'pay_too_small' };
  for (const sid of Object.keys(sellerPay)) if (!db.getPlayer(sid)) return { error: 'ask_unavailable' };
  return { take, sellerPay, payU, gotU, available };
}
// Провести покупку по плану: лоты, продавцам CROWN, покупателю чешуйки (+ patch покупателя, напр. списание CROWN).
function execBuy(b, me, amount, plan, buyerPatch, via) {
  const t = now();
  let burned = 0;
  for (const { o, q } of plan.take) {
    const rest = o.amount - q, closed = rest <= 0;
    const burn = closed ? int(o.feeLeft) : Math.min(int(o.feeLeft), feeOf(q));
    burned += burn;
    b.asks[o.id] = { ...o, amount: rest, sold: int(o.sold) + q, feeLeft: int(o.feeLeft) - burn, status: closed ? 'filled' : 'active', ...(closed ? { closedAt: t } : {}) };
    b.trades.push({ at: t, qty: q, priceU: o.priceU, crownU: q * o.priceU, ask: o.id, side: 'buy', via });
  }
  const p = db.getPlayer(me);
  const player = db.updatePlayer(me, { goldScales: int(p.goldScales) + amount, ...buyerPatch(p) });
  for (const [sid, u] of Object.entries(plan.sellerPay)) {
    const s = db.getPlayer(sid);
    if (u > 0) db.updatePlayer(sid, { crown: fromU(crownU(s) + u) });
    const q = plan.take.filter((x) => String(x.o.sellerId) === String(sid)).reduce((n, x) => n + x.q, 0);
    notifyPlayer(sid, `🪙 Продано <b>${q}</b> золотых чешуек с твоего лота: +${fromU(u)} CROWN.\n🪙 Sold <b>${q}</b> gold scales from your listing: +${fromU(u)} CROWN.`);
  }
  saveBook(b);
  addStats({ scales: amount, crownU: plan.gotU, burned, trades: plan.take.length, dustU: plan.payU - plan.gotU });
  console.log(`[scales-mkt] ${me} купил ${amount} чешуек (${via}) из ${plan.take.length} лотов за ${fromU(plan.payU)} CROWN (продавцам ${fromU(plan.gotU)}, сбор ${burned})`);
  return player;
}

// Купить сразу за CROWN: { amount, maxTotal? } — из самых дешёвых чужих лотов.
router.post('/buy', (req, res) => {
  const me = String(req.telegramId);
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  if (p.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const amount = Number(req.body?.amount);
  if (!(Number.isInteger(amount) && amount >= 1 && amount <= SMK.maxQty)) return res.status(400).json({ error: 'bad_amount', min: 1, max: SMK.maxQty });
  const b = book();
  const plan = planBuy(b, me, amount);
  if (plan.error) return res.status(400).json(plan);
  const maxTotal = req.body?.maxTotal;
  if (maxTotal != null && plan.payU > toU(maxTotal)) return res.status(409).json({ error: 'price_changed', total: fromU(plan.payU) });
  if (toU(gooberSpendable(p)) < plan.payU) return res.status(400).json({ error: 'insufficient_crown', need: fromU(plan.payU), have: fromU(crownU(p)) });
  const player = execBuy(b, me, amount, plan, (cur) => ({ crown: fromU(crownU(cur) - plan.payU) }), 'crown');
  res.json({ ok: true, bought: amount, paid: fromU(plan.payU), lots: plan.take.length, player: publicPlayer(player) });
});

// ── За Telegram Stars (Олег 16.12.2026): игра получает звёзды, продавцам лотов платит CROWN (как лоты яиц за Stars).
// Цена в звёздах = ceil(CROWN / (tonPerStar × crownRate)). Счёт не держит лоты: при оплате берём заново самые
// дешёвые; если лотов не хватает или они стали дороже оплаченных звёзд — звёзды возвращаются.
const starCrownU = () => toU(STARS_MARKET.tonPerStar * (Number(db.getSetting('crownRate', 0)) || 0));
const starsFor = (payU) => Math.max(1, Math.ceil(payU / starCrownU()));
router.post('/stars-invoice', async (req, res) => {
  const me = String(req.telegramId);
  const p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  if (p.marketBanned) return res.status(403).json({ error: 'market_banned' });
  if (!STARS_MARKET.enabled || !(starCrownU() > 0)) return res.status(503).json({ error: 'payments_unavailable' });
  const amount = Number(req.body?.amount);
  if (!(Number.isInteger(amount) && amount >= 1 && amount <= SMK.maxQty)) return res.status(400).json({ error: 'bad_amount', min: 1, max: SMK.maxQty });
  const plan = planBuy(book(), me, amount);
  if (plan.error) return res.status(400).json(plan);
  const stars = starsFor(plan.payU);
  const r = await createStarsInvoice({
    title: `${amount} чешуек / scales`,
    description: `Золотые чешуйки Basilisk для рекламы: чешуйки — тебе, продавцам — CROWN. / Basilisk gold scales for ads: scales to you, CROWN to the sellers.`,
    payload: `sk:${amount}:${me}:${stars}`,
    label: `${amount} gold scales`,
    stars,
  });
  if (r.error) return res.status(400).json(r);
  res.json({ ok: true, link: r.link, stars, crown: fromU(plan.payU) });
});
// Цена в звёздах без счёта — для кнопки
router.get('/stars-quote', (req, res) => {
  const amount = Number(req.query?.amount);
  if (!STARS_MARKET.enabled || !(starCrownU() > 0)) return res.json({ enabled: false });
  if (!(Number.isInteger(amount) && amount >= 1 && amount <= SMK.maxQty)) return res.status(400).json({ error: 'bad_amount' });
  const plan = planBuy(book(), String(req.telegramId), amount);
  if (plan.error) return res.status(400).json(plan);
  res.json({ enabled: true, stars: starsFor(plan.payU), crown: fromU(plan.payU) });
});

registerStarsHandler('sk', ({ userId, parts, chargeId }) => {
  const amount = parseInt(parts[0], 10);
  const uid = String(parts[1] || userId);
  const stars = Number(parts[2]) || 0;
  const buyer = db.getPlayer(uid);
  const b = book();
  const plan = buyer && scalesMarketOn() && amount > 0 ? planBuy(b, uid, amount) : { error: 'unavailable' };
  const paidU = stars * starCrownU();
  if (plan.error || !(paidU > 0) || plan.payU > paidU) {
    refundStars(userId, chargeId);
    try { notifyPlayer(uid, `↩️ Чешуек по этой цене уже нет — ${stars} ⭐ возвращены. / Scales at this price are gone — ${stars} ⭐ refunded.`); } catch (_) {}
    console.warn(`[stars-sk] ${uid} ${amount} чешуек недоступны (${plan.error || 'дороже'}) — возврат ${stars}⭐`);
    return { ok: true, refunded: true };
  }
  execBuy(b, uid, amount, plan, (cur) => { const st = cur.stats || {}; return { stats: { ...st, starsScales: int(st.starsScales) + amount, starsScalesPaid: int(st.starsScalesPaid) + stars } }; }, 'stars');
  const acc = db.getSetting('starsScales', {}) || {};
  db.setSetting('starsScales', { n: int(acc.n) + 1, stars: int(acc.stars) + stars, scales: int(acc.scales) + amount, crownToSellers: fromU(toU(acc.crownToSellers || 0) + plan.gotU), lastAt: now() });
  try { notifyPlayer(uid, `✅ Куплено за ${stars} ⭐: +${amount} золотых чешуек / Bought for ${stars} ⭐: +${amount} gold scales`); } catch (_) {}
  return { ok: true, kind: 'sk', bought: amount, stars };
});

export default router;
