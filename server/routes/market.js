import express from 'express';
import { gooberSpendable } from '../goober.js';
import db from '../db.js';
import { collectEggs, economySnapshot } from '../economy.js';
import { MARKET, marketFloorPerEgg, STARS_MARKET } from '../config.js';
import { createStarsInvoice, registerStarsHandler, refundStars } from '../payments.js';   // PAY-TON-STARS
import { publicPlayer } from './farm.js';
import { creditReferralFromFee, creditReferralFromFeeCrown } from '../referral.js';
import { notifyPlayer } from '../notify.js';
import { postEggSaleToChat } from '../chat-feed.js';

const router = express.Router();

function treasuryAdd(amount) {
  const cur = Number(db.getSetting('treasuryTon', 0));
  db.setSetting('treasuryTon', +(cur + amount).toFixed(6));
}
// CROWN commission kept by the game (owner-visible counter; not a TON liability).
function treasuryCrownAdd(amount) {
  const cur = Number(db.getSetting('treasuryCrown', 0));
  db.setSetting('treasuryCrown', +(cur + amount).toFixed(2));
}

// ── PAY-TON-STARS (Олег 20.11.2026): покупка лота за Telegram Stars ──────────────
// Покупатель платит звёзды игре → яйца лота ему, продавцу CROWN как при обычной
// продаже (минус та же комиссия рынка). Пока идёт оплата, лот закреплён за
// покупателем (holdSec). Лот успели снять/продать или нет курса — звёзды возвращаем.
const nowSec = () => Math.floor(Date.now() / 1000);
function starsHeldByOther(order, uid) {
  const h = order && order.starsHold;
  return !!(h && h.until > nowSec() && String(h.uid) !== String(uid));
}
export function lotStars(order) {
  return Math.max(1, Math.ceil((order.amount * order.pricePerUnit) / STARS_MARKET.tonPerStar));
}
const spaced = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

router.post('/stars-invoice', async (req, res) => {
  if (!STARS_MARKET.enabled) return res.status(403).json({ error: 'stars_market_off' });
  const buyer = db.getPlayer(req.telegramId);
  if (!buyer) return res.status(404).json({ error: 'player_not_found' });
  if (buyer.marketBanned) return res.status(403).json({ error: 'market_banned' });
  const orderId = parseInt(req.body?.orderId, 10);
  const order = db.data.eggOrders[orderId];
  if (!order || order.status !== 'active' || order.side === 'buy') return res.status(400).json({ error: 'order_unavailable' });
  if (order.sellerId === buyer.id) return res.status(400).json({ error: 'own_order' });
  if (starsHeldByOther(order, buyer.id)) return res.status(409).json({ error: 'order_reserved' });
  if (!(Number(db.getSetting('crownRate', 0)) > 0)) return res.status(503).json({ error: 'rate_unavailable' });
  const stars = lotStars(order);
  const r = await createStarsInvoice({
    title: `${spaced(order.amount)} яиц / eggs`,
    description: `Лот #${order.id} рынка Basilisk: яйца — тебе, продавцу — CROWN. / Basilisk market lot #${order.id}: eggs to you, CROWN to the seller.`,
    payload: `mk:${order.id}:${buyer.id}:${stars}`,
    label: `${spaced(order.amount)} eggs`,
    stars,
  });
  if (r.error) return res.status(400).json(r);
  // Один закреплённый лот на покупателя: прежний освобождаем.
  for (const o of db.listActiveOrders()) {
    if (o.id !== order.id && o.starsHold && String(o.starsHold.uid) === String(buyer.id)) db.updateOrder(o.id, { starsHold: null });
  }
  db.updateOrder(order.id, { starsHold: { uid: buyer.id, until: nowSec() + STARS_MARKET.holdSec, stars } });
  res.json({ ok: true, link: r.link, stars });
});

registerStarsHandler('mk', ({ userId, parts, chargeId }) => {
  const orderId = parseInt(parts[0], 10);
  const uid = String(parts[1] || userId);
  const stars = Number(parts[2]) || 0;
  const order = db.data.eggOrders[orderId];
  const rate = Number(db.getSetting('crownRate', 0)) || 0;
  let buyer = db.getPlayer(uid);
  const okLot = order && order.status === 'active' && order.side !== 'buy' && String(order.sellerId) !== uid && !starsHeldByOther(order, uid);
  if (!okLot || !buyer || !(rate > 0)) {
    refundStars(userId, chargeId);
    try { notifyPlayer(uid, `↩️ Лот уже купили или сняли — ${stars} ⭐ возвращены. / The lot is gone — ${stars} ⭐ refunded.`); } catch (_) {}
    console.warn(`[stars-mk] лот #${orderId} недоступен для ${uid} — возврат ${stars}⭐`);
    return { ok: true, refunded: true };
  }
  ({ player: buyer } = collectEggs(buyer));
  const now = nowSec();
  const totalTon = +(order.amount * order.pricePerUnit).toFixed(6);
  const crownTotal = +(totalTon * rate).toFixed(2);
  const fee = +(crownTotal * MARKET.feePct).toFixed(2);
  const sellerGets = +(crownTotal - fee).toFixed(2);
  db.updateOrder(orderId, { status: 'sold', buyerId: buyer.id, soldAt: now, crownPaid: crownTotal, starsPaid: stars, starsHold: null });
  const st = buyer.stats || {};
  buyer = db.updatePlayer(buyer.id, { eggs: (buyer.eggs || 0) + order.amount, stats: { ...st, starsMarketEggs: (st.starsMarketEggs || 0) + order.amount, starsMarketPaid: (st.starsMarketPaid || 0) + stars } });
  const seller = db.getPlayer(order.sellerId);
  if (seller) db.updatePlayer(seller.id, { crown: +((seller.crown || 0) + sellerGets).toFixed(2) });
  notifyPlayer(order.sellerId, `💰 Твой лот <b>${order.amount} 🥚</b> продан за ${crownTotal} CROWN!\nЗачислено <b>${sellerGets} CROWN</b> на баланс.`);
  postEggSaleToChat(seller || { id: order.sellerId }, order.amount, crownTotal, 'CROWN');
  const refBonus = creditReferralFromFeeCrown(buyer.id, crownTotal, fee);
  treasuryCrownAdd(+(fee - refBonus).toFixed(2));
  // Учёт для владельца: игра получила звёзды и заплатила продавцам CROWN.
  const acc = db.getSetting('starsMarket', {}) || {};
  db.setSetting('starsMarket', { lots: (acc.lots || 0) + 1, stars: (acc.stars || 0) + stars, crownToSellers: +((acc.crownToSellers || 0) + sellerGets).toFixed(2), eggs: (acc.eggs || 0) + order.amount, lastAt: now });
  try { notifyPlayer(buyer.id, `✅ Куплено за ${stars} ⭐: +${order.amount} 🥚 / Bought for ${stars} ⭐: +${order.amount} 🥚`); } catch (_) {}
  console.log(`[stars-mk] ${buyer.id} купил лот #${orderId} (${order.amount} яиц) за ${stars}⭐; продавцу ${order.sellerId} +${sellerGets} CROWN`);
  return { ok: true, kind: 'mk', bought: order.amount, stars };
});

// Order book — newest first (LIFO: "last lot bought first").
router.get('/orders', (req, res) => {
  const orders = db.listActiveOrders()
    .filter(o => o.side !== 'buy')
    .map(o => ({ id: o.id, amount: o.amount, pricePerUnit: o.pricePerUnit, total: +(o.amount * o.pricePerUnit).toFixed(4), sellerId: o.sellerId, createdAt: o.createdAt }))
    .sort((a, b) => b.createdAt - a.createdAt);
  res.json({ orders, bids: publicBids(), economy: economySnapshot() });
});

// Recent P2P trades (sold lots) — feeds the client price chart.
router.get('/history', (req, res) => {
  const trades = Object.values(db.data.eggOrders)
    .filter(o => o.status === 'sold' && o.soldAt && o.side !== 'buy')
    .sort((a, b) => a.soldAt - b.soldAt)
    .slice(-60)
    .map(o => ({ at: o.soldAt, price: o.pricePerUnit, amount: o.amount }));
  res.json({ trades });
});

// List eggs for sale. Requires craft quota (deck: to list N eggs, craft ~N).
router.post('/list', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  // Запрет выставлять лоты/ордера (Дрон 13.11.2026): admin /market-ban.
  if (player.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const amount = Math.floor(Number(req.body?.amount) || 0);
  const pricePerUnit = Number(req.body?.pricePerUnit) || 0;

  if (amount < MARKET.minLot) return res.status(400).json({ error: 'below_min_lot', minLot: MARKET.minLot });
  const floor = marketFloorPerEgg();
  if (pricePerUnit < floor) return res.status(400).json({ error: 'below_floor', floor });
  if ((player.eggs || 0) < amount) return res.status(400).json({ error: 'not_enough_eggs', have: player.eggs });
  if ((player.craftQuota || 0) < amount) return res.status(400).json({ error: 'insufficient_quota', quota: Math.floor(player.craftQuota || 0), need: amount });

  // Escrow eggs + consume quota.
  player = db.updatePlayer(player.id, {
    eggs: player.eggs - amount,
    craftQuota: player.craftQuota - amount,
  });
  const order = db.createOrder({ sellerId: player.id, amount, pricePerUnit: +pricePerUnit.toFixed(6) });
  res.json({ ok: true, order: { id: order.id, amount: order.amount, pricePerUnit: order.pricePerUnit }, player: publicPlayer(player) });
});

// Расчёт одного лота в CROWN (общий для /buy и /buy-many): покупатель платит
// crownTotal, продавец получает сумму минус комиссия, рефереру покупателя — доля
// комиссии, остаток комиссии — в казну. Возвращает обновлённого покупателя.
// opts.quiet — без уведомления продавцу и без строки в общий чат (сводку шлёт вызыватель).
function settleCrownBuy(buyer, order, crownTotal, now, opts = {}) {
  const fee = +(crownTotal * MARKET.feePct).toFixed(2);
  const sellerGets = +(crownTotal - fee).toFixed(2);
  db.updateOrder(order.id, { status: 'sold', buyerId: buyer.id, soldAt: now, crownPaid: crownTotal });
  const next = db.updatePlayer(buyer.id, { crown: +((buyer.crown || 0) - crownTotal).toFixed(2), eggs: (buyer.eggs || 0) + order.amount });
  const seller = db.getPlayer(order.sellerId);
  if (seller) db.updatePlayer(seller.id, { crown: +((seller.crown || 0) + sellerGets).toFixed(2) });
  if (!opts.quiet) {
    notifyPlayer(order.sellerId, `💰 Твой лот <b>${order.amount} 🥚</b> продан за ${crownTotal} CROWN!\nЗачислено <b>${sellerGets} CROWN</b> на баланс.`);
    postEggSaleToChat(seller || { id: order.sellerId }, order.amount, crownTotal, 'CROWN');
  }
  const refBonus = creditReferralFromFeeCrown(buyer.id, crownTotal, fee);
  treasuryCrownAdd(+(fee - refBonus).toFixed(2));
  return { buyer: next, fee, sellerGets, refBonus };
}

// Buy an existing lot (full lot). CROWN is the market currency for everyone
// (owner/Oleg 2026-09-24): prices are stored in TON internally, but a CROWN buy
// converts at the live rate and settles WHOLLY in the CROWN ledger (buyer pays
// CROWN, seller receives CROWN) — no cross-ledger TON liability is created.
// Legacy internal-TON balances are still spendable (payWith:'ton', or auto-fallback
// when the buyer can't cover in CROWN but has enough internal TON).
router.post('/buy', (req, res) => {
  let buyer = db.getPlayer(req.telegramId);
  if (!buyer) return res.status(404).json({ error: 'player_not_found' });
  ({ player: buyer } = collectEggs(buyer));
  // Запрет покупать/продавать в ордера (Дрон 13.11.2026): admin /market-ban.
  if (buyer.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const orderId = parseInt(req.body?.orderId, 10);
  const order = db.data.eggOrders[orderId];
  if (!order || order.status !== 'active' || order.side === 'buy') return res.status(400).json({ error: 'order_unavailable' });
  if (order.sellerId === buyer.id) return res.status(400).json({ error: 'own_order' });
  if (starsHeldByOther(order, buyer.id)) return res.status(409).json({ error: 'order_reserved' });   // PAY-TON-STARS

  const totalTon = +(order.amount * order.pricePerUnit).toFixed(6);
  const rate = Number(db.getSetting('crownRate', 0)) || 0;      // CROWN per 1 TON
  const crownTotal = rate > 0 ? +(totalTon * rate).toFixed(2) : null;
  const wantsTon = req.body?.payWith === 'ton';
  const now = Math.floor(Date.now() / 1000);

  // Preferred path: pay in CROWN (default for everyone).
  if (!wantsTon && crownTotal != null && gooberSpendable(buyer) >= crownTotal) {
    const r = settleCrownBuy(buyer, order, crownTotal, now);
    return res.json({ ok: true, bought: order.amount, paid: crownTotal, fee: r.fee, refBonus: r.refBonus, currency: 'crown', player: publicPlayer(r.buyer) });
  }

  // Legacy internal-TON settle (only if the buyer can cover it).
  if ((buyer.tons || 0) < totalTon) {
    // Guide the player to the CROWN currency when a rate exists.
    if (crownTotal != null) return res.status(400).json({ error: 'insufficient_crown', need: crownTotal, have: +(buyer.crown || 0).toFixed(2) });
    return res.status(400).json({ error: 'insufficient_ton', need: totalTon, have: +(buyer.tons || 0).toFixed(4) });
  }
  const fee = +(totalTon * MARKET.feePct).toFixed(6);
  const sellerGets = +(totalTon - fee).toFixed(6);
  db.updateOrder(orderId, { status: 'sold', buyerId: buyer.id, soldAt: now });
  buyer = db.updatePlayer(buyer.id, { tons: +(buyer.tons - totalTon).toFixed(6), eggs: (buyer.eggs || 0) + order.amount });
  const seller = db.getPlayer(order.sellerId);
  if (seller) db.updatePlayer(seller.id, { tons: +((seller.tons || 0) + sellerGets).toFixed(6) });
  notifyPlayer(order.sellerId, `💰 Твой лот <b>${order.amount} 🥚</b> продан за ${totalTon} TON!\nЗачислено <b>${sellerGets} TON</b> на баланс.`);
  postEggSaleToChat(seller || { id: order.sellerId }, order.amount, totalTon, 'TON');

  // Referral comes OUT of the fee: the buyer's referrer earns their cut, the
  // treasury keeps the remainder. No referrer -> full fee to treasury.
  const refBonus = creditReferralFromFee(buyer.id, totalTon, fee);
  treasuryAdd(+(fee - refBonus).toFixed(6));

  res.json({ ok: true, bought: order.amount, paid: totalTon, fee, refBonus, currency: 'ton', player: publicPlayer(buyer) });
});

// ── EGG-MULTI (Олег 22.12.2026): выкуп нескольких лотов одним запросом ──────────
// Игрок отмечает лоты галочками и жмёт «Купить выбранные». Только за CROWN: звёзды
// остаются по одному лоту (там свой счёт Telegram на каждый лот). Лоты берутся в
// присланном порядке (клиент шлёт как на экране, сверху вниз); лот, который не
// удалось взять (уже продан/снят, занят под оплату звёздами, не хватило CROWN),
// пропускается — остальные выкупаются. Тот же расчёт, что и /buy, по каждому лоту;
// продавцу и в общий чат — одна сводка на продавца, а не по строке на лот.
const MAX_MULTI_LOTS = 500;
router.post('/buy-many', (req, res) => {
  let buyer = db.getPlayer(req.telegramId);
  if (!buyer) return res.status(404).json({ error: 'player_not_found' });
  ({ player: buyer } = collectEggs(buyer));
  if (buyer.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const ids = [...new Set((Array.isArray(req.body?.orderIds) ? req.body.orderIds : []).map((x) => parseInt(x, 10)).filter(Number.isFinite))];
  if (!ids.length) return res.status(400).json({ error: 'bad_amount' });
  if (ids.length > MAX_MULTI_LOTS) return res.status(400).json({ error: 'too_many_lots', max: MAX_MULTI_LOTS });
  const rate = Number(db.getSetting('crownRate', 0)) || 0;      // CROWN per 1 TON
  if (!(rate > 0)) return res.status(400).json({ error: 'rate_unavailable' });
  const now = Math.floor(Date.now() / 1000);

  const bought = [], failed = [], bySeller = {};
  let eggs = 0, paid = 0;
  for (const orderId of ids) {
    const order = db.data.eggOrders[orderId];
    if (!order || order.status !== 'active' || order.side === 'buy') { failed.push({ id: orderId, error: 'order_unavailable' }); continue; }
    if (order.sellerId === buyer.id) { failed.push({ id: orderId, error: 'own_order' }); continue; }
    if (starsHeldByOther(order, buyer.id)) { failed.push({ id: orderId, error: 'order_reserved' }); continue; }
    const totalTon = +(order.amount * order.pricePerUnit).toFixed(6);
    const crownTotal = +(totalTon * rate).toFixed(2);
    if (gooberSpendable(buyer) < crownTotal) { failed.push({ id: orderId, error: 'insufficient_crown', need: crownTotal, have: +(buyer.crown || 0).toFixed(2) }); continue; }
    const r = settleCrownBuy(buyer, order, crownTotal, now, { quiet: true });
    buyer = r.buyer;
    bought.push({ id: orderId, amount: order.amount, paid: crownTotal });
    eggs += order.amount; paid = +(paid + crownTotal).toFixed(2);
    const s = bySeller[order.sellerId] || (bySeller[order.sellerId] = { lots: 0, amount: 0, total: 0, gets: 0 });
    s.lots++; s.amount += order.amount; s.total = +(s.total + crownTotal).toFixed(2); s.gets = +(s.gets + r.sellerGets).toFixed(2);
  }
  for (const [sid, s] of Object.entries(bySeller)) {
    const what = s.lots === 1 ? `Твой лот <b>${s.amount} 🥚</b>` : `Твои лоты (${s.lots} шт.) <b>${s.amount} 🥚</b>`;
    notifyPlayer(sid, `💰 ${what} продан${s.lots === 1 ? '' : 'ы'} за ${s.total} CROWN!\nЗачислено <b>${s.gets} CROWN</b> на баланс.`);
    postEggSaleToChat(db.getPlayer(sid) || { id: sid }, s.amount, s.total, 'CROWN');
  }
  if (!bought.length) {
    // Ничего не выкупили — первая причина как ошибка запроса (не хватило CROWN / лоты уже ушли).
    const f = failed[0];
    return res.status(400).json({ error: f.error, need: f.need, have: f.have, failed, player: publicPlayer(buyer) });
  }
  console.log(`[multi-buy] ${buyer.id}: лотов ${bought.length}, яиц ${eggs}, оплачено ${paid} CROWN; не вышло ${failed.length}`);
  res.json({ ok: true, lots: bought.length, bought, eggs, paid, failed, currency: 'crown', player: publicPlayer(buyer) });
});

// Cancel own listing — returns escrowed eggs + quota.
router.post('/cancel', (req, res) => {
  const buyerId = req.telegramId;
  const orderId = parseInt(req.body?.orderId, 10);
  const order = db.data.eggOrders[orderId];
  if (!order || order.status !== 'active' || order.side === 'buy') return res.status(400).json({ error: 'order_unavailable' });
  if (order.sellerId !== buyerId) return res.status(403).json({ error: 'not_owner' });
  if (starsHeldByOther(order, '')) return res.status(409).json({ error: 'order_reserved' });   // PAY-TON-STARS

  db.updateOrder(orderId, { status: 'cancelled', cancelledAt: Math.floor(Date.now() / 1000) });
  let player = db.getPlayer(buyerId);
  player = db.updatePlayer(buyerId, {
    eggs: (player.eggs || 0) + order.amount,
    craftQuota: (player.craftQuota || 0) + order.amount,
  });
  res.json({ ok: true, returned: order.amount, player: publicPlayer(player) });
});

// ---------------------------------------------------------------------------
// BUY orders ("bids") — owner/Oleg 2026-10-09: «ордер на покупку яиц со своим
// предложением, но не ниже флора». The buyer names amount + price/egg (>= the
// same hard floor as sell lots) and the full cost is ESCROWED from their CROWN
// balance right away (price fixed in CROWN at placement, so nothing can go
// unpaid). Sellers fill a bid fully or partially with their eggs — same rules
// as listing (min lot, craft quota consumed) and the same fee: seller receives
// (1 - feePct), fee -> treasuryCrown minus the buyer's referral cut. Cancelling
// returns the unfilled part of the escrow. Bids live in eggOrders with
// side:'buy' (fills are stored as separate 'sold' rows so the price chart and
// the audit trail see them).
// ---------------------------------------------------------------------------
const MAX_ACTIVE_BIDS = 5;        // per player, anti-spam
// A bid's price is fixed in CROWN at placement, while the floor is in TON and the
// CROWN rate floats hard (152→206 per TON in a day, 2026-10-10). Oleg 2026-10-10:
// «просто снимай такие ордера и возвращай актив, пусть человек сам решает» — a bid
// that sank below the floor at today's rate is CANCELLED with its escrow refunded
// (sweepStaleBids, every 60s + on fill). The 5% allowance only absorbs minute-to-
// minute rate jitter so a bid placed right at the floor isn't pulled instantly.
const BID_FLOOR_TOLERANCE = 0.95;

function bidBelowFloor(order, rate) {
  return rate > 0 && order.crownPerUnit / rate < marketFloorPerEgg() * BID_FLOOR_TOLERANCE;
}
// Take a bid off the book and return the unfilled escrow to the buyer.
function refundBid(order, extra = {}) {
  const refund = +(order.escrowLeft || 0).toFixed(2);
  db.updateOrder(order.id, { status: 'cancelled', cancelledAt: Math.floor(Date.now() / 1000), escrowLeft: 0, refunded: refund, ...extra });
  const buyer = db.getPlayer(order.buyerId);
  const player = buyer ? db.updatePlayer(buyer.id, { crown: +((buyer.crown || 0) + refund).toFixed(2) }) : null;
  return { refund, player };
}
function cancelStaleBid(order) {
  const { refund } = refundBid(order, { cancelReason: 'below_floor' });
  console.log(`[bid-floor] bid ${order.id} of ${order.buyerId} cancelled below floor, refunded ${refund} CROWN`);
  notifyPlayer(order.buyerId, `⛔ Ваш ордер на покупку <b>${order.remaining} 🥚</b> по ${order.crownPerUnit} CROWN снят: из-за изменения курса цена стала ниже минимальной.\nВозвращено <b>${refund} CROWN</b> на баланс. Можно выставить ордер заново по новой цене.`);
}
export function sweepStaleBids() {
  const rate = Number(db.getSetting('crownRate', 0)) || 0;
  if (!(rate > 0)) return;      // no rate → can't judge, leave bids alone
  for (const o of activeBids()) if (bidBelowFloor(o, rate)) cancelStaleBid(o);
}

function activeBids() {
  return db.listActiveOrders().filter(o => o.side === 'buy');
}
function publicBids() {
  return activeBids()
    .map(o => ({ id: o.id, amount: o.remaining, placed: o.amount, crownPerUnit: o.crownPerUnit, total: o.escrowLeft, buyerId: o.buyerId, createdAt: o.createdAt }))
    .sort((a, b) => b.crownPerUnit - a.crownPerUnit || a.createdAt - b.createdAt);
}

router.get('/bids', (req, res) => {
  res.json({ bids: publicBids() });
});

// Place a buy order: escrow CROWN now.
router.post('/bid', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  // Запрет выставлять лоты/ордера (Дрон 13.11.2026): admin /market-ban.
  if (player.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const amount = Math.floor(Number(req.body?.amount) || 0);
  const pricePerUnit = Number(req.body?.pricePerUnit) || 0;   // TON/egg, like sell lots
  if (amount < MARKET.minLot) return res.status(400).json({ error: 'below_min_lot', minLot: MARKET.minLot });
  const floor = marketFloorPerEgg();
  if (!(pricePerUnit >= floor)) return res.status(400).json({ error: 'below_floor', floor });
  const rate = Number(db.getSetting('crownRate', 0)) || 0;    // CROWN per 1 TON
  if (!(rate > 0)) return res.status(400).json({ error: 'rate_unavailable' });
  if (activeBids().filter(o => o.buyerId === player.id).length >= MAX_ACTIVE_BIDS) return res.status(400).json({ error: 'too_many_bids', max: MAX_ACTIVE_BIDS });

  const crownPerUnit = +(pricePerUnit * rate).toFixed(6);
  const total = +(amount * crownPerUnit).toFixed(2);
  if (!(total >= 0.01) || !Number.isFinite(total)) return res.status(400).json({ error: 'bad_amount' });
  if (gooberSpendable(player) < total) return res.status(400).json({ error: 'insufficient_crown', need: total, have: +(player.crown || 0).toFixed(2) });

  player = db.updatePlayer(player.id, { crown: +((player.crown || 0) - total).toFixed(2) });
  const order = db.createOrder({ side: 'buy', buyerId: player.id, amount, remaining: amount, pricePerUnit: +pricePerUnit.toFixed(6), crownPerUnit, escrow: total, escrowLeft: total });
  res.json({ ok: true, bid: { id: order.id, amount, crownPerUnit, total }, player: publicPlayer(player) });
});

// Sell eggs into someone's buy order (full or partial fill).
router.post('/bid/fill', (req, res) => {
  let seller = db.getPlayer(req.telegramId);
  if (!seller) return res.status(404).json({ error: 'player_not_found' });
  ({ player: seller } = collectEggs(seller));
  // Запрет покупать/продавать в ордера (Дрон 13.11.2026): admin /market-ban.
  if (seller.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const orderId = parseInt(req.body?.orderId, 10);
  const order = db.data.eggOrders[orderId];
  if (!order || order.status !== 'active' || order.side !== 'buy') return res.status(400).json({ error: 'order_unavailable' });
  if (order.buyerId === seller.id) return res.status(400).json({ error: 'own_order' });

  // Bid sank below the floor at today's rate → pull it and refund the buyer.
  const rate = Number(db.getSetting('crownRate', 0)) || 0;
  if (!(rate > 0)) return res.status(400).json({ error: 'rate_unavailable' });
  if (bidBelowFloor(order, rate)) {
    cancelStaleBid(order);
    return res.status(400).json({ error: 'below_floor', floor: marketFloorPerEgg() });
  }

  const amount = Math.floor(Number(req.body?.amount) || 0) || order.remaining;
  if (amount > order.remaining) return res.status(400).json({ error: 'bid_amount_too_big', max: order.remaining });
  if (amount < MARKET.minLot && amount !== order.remaining) return res.status(400).json({ error: 'below_min_lot', minLot: MARKET.minLot });
  if (amount <= 0) return res.status(400).json({ error: 'bad_amount' });
  if ((seller.eggs || 0) < amount) return res.status(400).json({ error: 'not_enough_eggs', have: seller.eggs });
  if ((seller.craftQuota || 0) < amount) return res.status(400).json({ error: 'insufficient_quota', quota: Math.floor(seller.craftQuota || 0), need: amount });

  const remaining = order.remaining - amount;
  // Last fill takes whatever is left of the escrow (no rounding dust stranded).
  const pay = remaining === 0 ? order.escrowLeft : Math.min(order.escrowLeft, +(amount * order.crownPerUnit).toFixed(2));
  const fee = +(pay * MARKET.feePct).toFixed(2);
  const sellerGets = +(pay - fee).toFixed(2);
  const now = Math.floor(Date.now() / 1000);

  db.updateOrder(orderId, {
    remaining,
    escrowLeft: +(order.escrowLeft - pay).toFixed(2),
    ...(remaining === 0 ? { status: 'sold', soldAt: now } : {}),
  });
  seller = db.updatePlayer(seller.id, {
    eggs: seller.eggs - amount,
    craftQuota: seller.craftQuota - amount,
    crown: +((seller.crown || 0) + sellerGets).toFixed(2),
  });
  const buyer = db.getPlayer(order.buyerId);
  if (buyer) db.updatePlayer(buyer.id, { eggs: (buyer.eggs || 0) + amount });
  const refBonus = creditReferralFromFeeCrown(order.buyerId, pay, fee);
  treasuryCrownAdd(+(fee - refBonus).toFixed(2));
  // Trade record (TON/egg at today's rate) — feeds the price chart + audit trail.
  db.createOrder({ status: 'sold', side: 'bidfill', bidId: orderId, sellerId: seller.id, buyerId: order.buyerId, amount, pricePerUnit: +(order.crownPerUnit / rate).toFixed(6), crownPaid: pay, soldAt: now });
  postEggSaleToChat(seller, amount, pay, 'CROWN');
  notifyPlayer(order.buyerId, `🥚 Ваш ордер на покупку исполнен: +${amount} яиц за ${pay} CROWN.${remaining > 0 ? ` Осталось купить: ${remaining}.` : ''}`);

  res.json({ ok: true, sold: amount, received: sellerGets, fee, currency: 'crown', player: publicPlayer(seller) });
});

// Cancel own buy order — returns the unfilled escrow.
router.post('/bid/cancel', (req, res) => {
  const orderId = parseInt(req.body?.orderId, 10);
  const order = db.data.eggOrders[orderId];
  if (!order || order.status !== 'active' || order.side !== 'buy') return res.status(400).json({ error: 'order_unavailable' });
  if (order.buyerId !== req.telegramId) return res.status(403).json({ error: 'not_owner' });

  const { refund, player } = refundBid(order);
  res.json({ ok: true, refunded: refund, player: publicPlayer(player) });
});

// NOTE: the "buy eggs from the game" (mint) shop was REMOVED on 2026-07-04
// (owner decision). All egg supply now comes from farming/crafting, and all
// buying is P2P (see /buy) with a 10% treasury fee. The old POST /mint-eggs
// endpoint is intentionally gone — clients must not call it.

export default router;
