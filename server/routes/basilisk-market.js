import express from 'express';
import { gooberSpendable } from '../goober.js';
import db from '../db.js';
import { collectEggs, nestsFree, nestCapacity, nestsUsed } from '../economy.js';
import {
  BASILISK_MARKET, basiliskEggFloor, basiliskTonFloor, basiliskListCurrencyAllowed, commonEggCost,
  GOLDEN_SHOP, GOLDEN_STAGES, goldenPrice,
  stageLabel, stageToTier, stageToLevel, TOP_STAGE,
} from '../config.js';
import { publicPlayer } from './farm.js';
import { creditReferralFromFeeEggs, creditReferralFromFee, creditReferralFromFeeCrown } from '../referral.js';
import { getEventState } from '../lifecycle.js';
import { notifyPlayer } from '../notify.js';

const router = express.Router();

// Owner/Oleg 2026-08-06: listing a basilisk for sale AND cancelling a listing
// each cost a flat fee in eggs, burned out of circulation (deflationary sink).
const MARKET_LOT_FEE_EGGS = 100;
// Owner/Oleg 2026-08-09: listing fee raised to 500 eggs, and only basilisks of
// rank Teen I (stage 4) or higher may be listed ("выставлять василисков рангом
// не ниже Тин1 с платой за выставление 500 яиц"). Cancelling keeps the small
// 100-egg fee above.
const MARKET_LIST_FEE_EGGS = 500;
const MARKET_MIN_LIST_STAGE = 4; // Teen I

function treasuryTonAdd(amount) {
  const cur = Number(db.getSetting('treasuryTon', 0));
  db.setSetting('treasuryTon', +(cur + amount).toFixed(6));
}
// Eggs removed from circulation by the egg-priced fee (deflationary). Owner-visible
// counter; not a TON liability.
function treasuryEggsAdd(amount) {
  const cur = Number(db.getSetting('treasuryEggs', 0));
  db.setSetting('treasuryEggs', Math.floor(cur + amount));
}
// CROWN commission kept by the game (owner-visible counter; not a TON liability).
function treasuryCrownAdd(amount) {
  const cur = Number(db.getSetting('treasuryCrown', 0));
  db.setSetting('treasuryCrown', +(cur + amount).toFixed(2));
}

// Back-compat: orders created before the TON pivot only had `priceEggs`.
function orderCurrency(o) { return o.currency || 'eggs'; }
function orderPrice(o) { return o.price != null ? o.price : o.priceEggs; }

// Median — robust to outliers (e.g. one stale over-priced listing).
function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Median of recent REAL sale prices for a stage+currency — the same "ignore asking
// prices, trust only actual sales" rule as the golden ref, so a stale/fake listing
// can't move it. Returns null when there aren't enough recent sales to trust.
function recentSaleMedian(stage, currency) {
  const now = Math.floor(Date.now() / 1000);
  const sold = Object.values(db.data.basiliskOrders || {})
    .filter(o => o.status === 'sold' && o.stage === stage && orderCurrency(o) === currency
      && o.soldAt && (now - o.soldAt) < GOLDEN_SHOP.saleWindowSec)
    .sort((a, b) => b.soldAt - a.soldAt)
    .slice(0, 10)
    .map(orderPrice)
    .filter(p => p > 0);
  return sold.length >= GOLDEN_SHOP.minSales ? median(sold) : null;
}

// Max price a basilisk of `stage`/`currency` may be LISTED at (owner/Oleg 2026-08-21).
// Anti-gray-market ceiling: cap = max(floor × listCapFloorMult, recentMedian × listCapMedianMult).
// Cold start (no sales) → generous band above the create-cost floor; once a stage trades,
// the cap tracks the real median so prices stay среднерыночные and OTC/gray asks are rejected.
function basiliskListCap(stage, currency, eggCost) {
  const floor = currency === 'ton'
    ? basiliskTonFloor(stage, eggCost)
    : basiliskEggFloor(stage, eggCost);
  const med = recentSaleMedian(stage, currency);
  const byFloor = floor * BASILISK_MARKET.listCapFloorMult;
  const byMed = med != null ? med * BASILISK_MARKET.listCapMedianMult : 0;
  const cap = Math.max(byFloor, byMed);
  return currency === 'ton' ? +cap.toFixed(4) : Math.floor(cap);
}

// Market reference (TON) for a golden stage = median of recent REAL P2P sales (sold orders).
// Asking prices are deliberately ignored — a single stale/fake high listing must not be able to
// pump the shop. If a stage has too few recent sales, return null so the caller keeps the last
// price / config cold-start base instead of chasing thin data.
function goldenMarketRef(stage) {
  const now = Math.floor(Date.now() / 1000);
  const sold = Object.values(db.data.basiliskOrders || {})
    .filter(o => o.status === 'sold' && o.stage === stage && orderCurrency(o) === 'ton' && o.soldAt && (now - o.soldAt) < GOLDEN_SHOP.saleWindowSec)
    .sort((a, b) => b.soldAt - a.soldAt)
    .slice(0, 10)
    .map(orderPrice)
    .filter(p => p > 0);
  return sold.length >= GOLDEN_SHOP.minSales ? median(sold) : null;
}

// Current all-in TON price the shop charges for a golden stage. Tracks the market ref × margin,
// clamped to a max ±maxDrift step vs the last cached price (smooth drift), cached for recalcSec.
// Rounded to whole TON so the offer reads clean. Never below the absolute minTon.
function currentGoldenPrice(stage) {
  if (GOLDEN_SHOP.prices[stage] == null) return null;
  const now = Math.floor(Date.now() / 1000);
  const key = 'goldenPx_' + stage, atKey = 'goldenPxAt_' + stage;
  const cachedPrice = Number(db.getSetting(key, 0)) || 0;
  const cachedAt = Number(db.getSetting(atKey, 0)) || 0;
  if (cachedPrice && (now - cachedAt) < GOLDEN_SHOP.recalcSec) return cachedPrice;
  const ref = goldenMarketRef(stage);
  if (ref == null) return cachedPrice || GOLDEN_SHOP.prices[stage];
  let target = Math.max(BASILISK_MARKET.minTon, ref * (1 + GOLDEN_SHOP.marketMargin));
  if (cachedPrice) {
    const lo = cachedPrice * (1 - GOLDEN_SHOP.maxDrift);
    const hi = cachedPrice * (1 + GOLDEN_SHOP.maxDrift);
    target = Math.min(hi, Math.max(lo, target));
  }
  const price = Math.max(1, Math.round(target)); // whole TON, clean read
  db.setSetting(key, price);
  db.setSetting(atKey, now);
  return price;
}

function orderView(o) {
  return {
    id: o.id,
    stage: o.stage,
    label: stageLabel(o.stage),
    tier: stageToTier(o.stage),
    level: stageToLevel(o.stage),
    currency: orderCurrency(o),
    price: orderPrice(o),
    sellerId: o.sellerId,
    createdAt: o.createdAt,
  };
}

// Order book — newest first.
router.get('/orders', (req, res) => {
  const orders = db.listActiveBasiliskOrders()
    .map(orderView)
    .sort((a, b) => b.createdAt - a.createdAt);
  // Per-stage floor tables (both currencies), anchored to the CURRENT Baby price
  // (climbs with C), so the anti-dump floor rises too.
  const eggCost = commonEggCost(db.counterC());
  const floors = { eggs: {}, ton: {} };
  const caps = { eggs: {}, ton: {} }; // mid-market ceiling per stage (anti-gray-market)
  for (let s = 1; s <= TOP_STAGE; s++) {
    floors.eggs[s] = basiliskEggFloor(s, eggCost);
    floors.ton[s] = basiliskTonFloor(s, eggCost);
    caps.eggs[s] = basiliskListCap(s, 'eggs', eggCost);
    caps.ton[s] = basiliskListCap(s, 'ton', eggCost);
  }
  res.json({ orders, floors, caps, feePct: BASILISK_MARKET.feePct, currencies: BASILISK_MARKET.currencies });
});

// Recent sold basilisks — feeds a price chart / "last sold" hint.
router.get('/history', (req, res) => {
  const trades = Object.values(db.data.basiliskOrders)
    .filter(o => o.status === 'sold' && o.soldAt)
    .sort((a, b) => a.soldAt - b.soldAt)
    .slice(-60)
    .map(o => ({ at: o.soldAt, stage: o.stage, currency: orderCurrency(o), price: orderPrice(o) }));
  res.json({ trades });
});

// List one of your basilisks for sale in EGGS or TON. Escrows the basilisk: it
// leaves your nest (frees the slot, stops producing) until sold/cancelled.
router.post('/list', (req, res) => {
  // Trading is NEVER frozen, even at finale (owner directive): the P2P market stays fully open
  // after the event ends — only the leaderboard snapshot is frozen, not craft/trade.
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  // Запрет выставлять лоты/ордера (Дрон 13.11.2026): admin /market-ban.
  if (player.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const instanceId = Number(req.body?.instanceId);
  const currency = req.body?.currency === 'ton' ? 'ton' : 'eggs';
  const rawPrice = Number(req.body?.price);

  const basilisk = (player.basilisks || []).find(b => b.instanceId === instanceId);
  if (!basilisk) return res.status(400).json({ error: 'not_owner' });

  // Rank gate (owner/Oleg 2026-08-09): only Teen I+ may be listed. Baby basilisks
  // (stage 1-3) cannot go on the market.
  if (basilisk.stage < MARKET_MIN_LIST_STAGE) {
    return res.status(400).json({ error: 'rank_too_low', needStage: MARKET_MIN_LIST_STAGE, stage: basilisk.stage });
  }

  // Expensive basilisks are TON-only (anti egg-loop): no eggs listing above the cap.
  if (!basiliskListCurrencyAllowed(basilisk.stage, currency)) {
    return res.status(400).json({ error: 'eggs_not_allowed', stage: basilisk.stage, eggMaxStage: BASILISK_MARKET.eggMaxStage });
  }

  const eggCost = commonEggCost(db.counterC());
  const floor = currency === 'ton'
    ? basiliskTonFloor(basilisk.stage, eggCost)
    : basiliskEggFloor(basilisk.stage, eggCost);
  const price = currency === 'ton' ? +Number(rawPrice || 0).toFixed(4) : Math.floor(rawPrice || 0);
  if (!(price >= floor)) return res.status(400).json({ error: 'below_floor', floor, currency, stage: basilisk.stage });

  // Price CEILING (owner/Oleg 2026-08-21): reject запредельно high asks so listings stay
  // mid-market and the gray market can't hide OTC deals behind a fake astronomical price.
  const cap = basiliskListCap(basilisk.stage, currency, eggCost);
  if (price > cap) return res.status(400).json({ error: 'above_cap', cap, floor, currency, stage: basilisk.stage });

  // Listing fee (owner 2026-08-09): 500 eggs to list, burned from circulation.
  if ((player.eggs || 0) < MARKET_LIST_FEE_EGGS) {
    return res.status(400).json({ error: 'not_enough_eggs_fee', need: MARKET_LIST_FEE_EGGS, have: Math.floor(player.eggs || 0) });
  }

  // Escrow: pull the basilisk out of the nest + charge the listing fee.
  player = db.updatePlayer(player.id, {
    basilisks: (player.basilisks || []).filter(b => b.instanceId !== instanceId),
    eggs: (player.eggs || 0) - MARKET_LIST_FEE_EGGS,
  });
  treasuryEggsAdd(MARKET_LIST_FEE_EGGS);
  const order = db.createBasiliskOrder({
    sellerId: player.id,
    stage: basilisk.stage,
    currency,
    price,
    origInstanceId: instanceId,
    origCreatedAt: basilisk.createdAt || null,
    origPinned: !!basilisk.pin,   // 📌 PIN: снятый лот вернёт василиска с тем же закреплением
  });
  res.json({ ok: true, order: orderView(order), player: publicPlayer(player) });
});

// Buy a listed basilisk. Requires a free nest slot. Seller receives 90% of the
// price; the 10% fee funds the referral cashback (same currency), remainder goes
// to the treasury (TON) or is removed from circulation (eggs).
router.post('/buy', (req, res) => {
  // Trading is NEVER frozen, even at finale (owner directive): the P2P market stays fully open.
  let buyer = db.getPlayer(req.telegramId);
  if (!buyer) return res.status(404).json({ error: 'player_not_found' });
  ({ player: buyer } = collectEggs(buyer));
  // Запрет покупать/продавать в ордера (Дрон 13.11.2026): admin /market-ban.
  if (buyer.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const orderId = parseInt(req.body?.orderId, 10);
  const order = db.data.basiliskOrders[orderId];
  if (!order || order.status !== 'active') return res.status(400).json({ error: 'order_unavailable' });
  if (order.sellerId === buyer.id) return res.status(400).json({ error: 'own_order' });

  if (nestsFree(buyer) <= 0) {
    return res.status(400).json({ error: 'no_free_nests', capacity: nestCapacity(buyer), used: nestsUsed(buyer) });
  }

  const currency = orderCurrency(order);
  const now = Math.floor(Date.now() / 1000);
  let feeOut, refBonus, paid, paidCurrency = currency;

  if (currency === 'ton') {
    const priceTon = +Number(orderPrice(order)).toFixed(6);
    const rate = Number(db.getSetting('crownRate', 0)) || 0;   // CROWN per 1 TON
    const crownPrice = rate > 0 ? +(priceTon * rate).toFixed(2) : null;
    const wantsTon = req.body?.payWith === 'ton';

    // CROWN is the market currency for everyone (owner/Oleg 2026-09-24): a TON-priced
    // lot converts at the live rate and settles WHOLLY in CROWN (buyer pays CROWN,
    // seller receives CROWN) — no cross-ledger TON liability. Legacy internal TON is
    // still spendable (payWith:'ton', or auto-fallback when CROWN can't cover it).
    if (!wantsTon && crownPrice != null && gooberSpendable(buyer) >= crownPrice) {
      const fee = +(crownPrice * BASILISK_MARKET.feePct).toFixed(2);
      const sellerGets = +(crownPrice - fee).toFixed(2);
      buyer = db.updatePlayer(buyer.id, { crown: +((buyer.crown || 0) - crownPrice).toFixed(2) });
      const seller = db.getPlayer(order.sellerId);
      if (seller) db.updatePlayer(seller.id, { crown: +((seller.crown || 0) + sellerGets).toFixed(2) });
      notifyPlayer(order.sellerId, `💰 Твой василиск <b>${stageLabel(order.stage)}</b> продан за ${crownPrice} CROWN!\nЗачислено <b>${sellerGets} CROWN</b> на баланс.`);
      refBonus = creditReferralFromFeeCrown(buyer.id, crownPrice, fee);
      treasuryCrownAdd(+(fee - refBonus).toFixed(2));
      feeOut = fee; paid = crownPrice; paidCurrency = 'crown';
    } else if ((buyer.tons || 0) >= priceTon) {
      const fee = +(priceTon * BASILISK_MARKET.feePct).toFixed(6);
      const sellerGets = +(priceTon - fee).toFixed(6);
      buyer = db.updatePlayer(buyer.id, { tons: +((buyer.tons || 0) - priceTon).toFixed(6) });
      const seller = db.getPlayer(order.sellerId);
      if (seller) db.updatePlayer(seller.id, { tons: +((seller.tons || 0) + sellerGets).toFixed(6) });
      notifyPlayer(order.sellerId, `💰 Твой василиск <b>${stageLabel(order.stage)}</b> продан за ${priceTon} TON!\nЗачислено <b>${sellerGets} TON</b> на баланс.`);
      refBonus = creditReferralFromFee(buyer.id, priceTon, fee);
      treasuryTonAdd(+(fee - refBonus).toFixed(6));
      feeOut = fee; paid = priceTon; paidCurrency = 'ton';
    } else {
      // Can't cover in either ledger — guide the buyer to CROWN (the new currency).
      if (crownPrice != null) return res.status(400).json({ error: 'insufficient_crown', need: crownPrice, have: +(buyer.crown || 0).toFixed(2) });
      return res.status(400).json({ error: 'insufficient_ton', need: priceTon, have: +(buyer.tons || 0).toFixed(4) });
    }
  } else {
    const price = Math.floor(orderPrice(order));
    if ((buyer.eggs || 0) < price) {
      return res.status(400).json({ error: 'not_enough_eggs', need: price, have: Math.floor(buyer.eggs || 0) });
    }
    const fee = Math.floor(price * BASILISK_MARKET.feePct);
    const sellerGets = price - fee;
    buyer = db.updatePlayer(buyer.id, { eggs: (buyer.eggs || 0) - price });
    const seller = db.getPlayer(order.sellerId);
    if (seller) db.updatePlayer(seller.id, { eggs: (seller.eggs || 0) + sellerGets });
    notifyPlayer(order.sellerId, `💰 Твой василиск <b>${stageLabel(order.stage)}</b> продан за ${price} 🥚!\nЗачислено <b>${sellerGets} 🥚</b> на баланс.`);
    refBonus = creditReferralFromFeeEggs(buyer.id, price, fee);
    treasuryEggsAdd(Math.max(0, fee - refBonus));
    feeOut = fee; paid = price;
  }

  // Give the basilisk to the buyer under a fresh instance id.
  const nextId = buyer.nextInstanceId || 1;
  buyer = db.updatePlayer(buyer.id, {
    basilisks: [...(buyer.basilisks || []), { instanceId: nextId, stage: order.stage, createdAt: now }],
    nextInstanceId: nextId + 1,
  });
  db.updateBasiliskOrder(orderId, { status: 'sold', buyerId: buyer.id, soldAt: now });

  res.json({
    ok: true,
    bought: { stage: order.stage, label: stageLabel(order.stage) },
    currency: paidCurrency, paid, fee: feeOut, refBonus,
    player: publicPlayer(buyer),
  });
});

// Golden shop offers — the game sells Adult-tier basilisks straight for TON.
// Price = TON floor of the stage + 10% commission. Buyer sees the all-in total.
router.get('/golden', (req, res) => {
  const sold = Number(db.getSetting('goldenSold', 0));
  const offers = (GOLDEN_SHOP.enabled ? GOLDEN_STAGES : []).map(stage => {
    const total = currentGoldenPrice(stage);       // all-in TON price, tracks the P2P market
    const fee = +(total * GOLDEN_SHOP.feePct).toFixed(4);
    return {
      stage, label: stageLabel(stage), tier: stageToTier(stage), level: stageToLevel(stage),
      total, fee,
    };
  });
  res.json({ enabled: !!GOLDEN_SHOP.enabled, feePct: GOLDEN_SHOP.feePct, sold, offers });
});

// Buy a golden (Adult) basilisk from the game for TON. Requires a free nest.
// The game mints the basilisk; buyer pays base + 10% commission. Referral
// cashback (TON) comes out of the commission, the rest is game revenue.
router.post('/buy-golden', (req, res) => {
  if (!GOLDEN_SHOP.enabled) return res.status(400).json({ error: 'shop_disabled' });
  if (getEventState().finale) return res.status(400).json({ error: 'event_frozen' });
  let buyer = db.getPlayer(req.telegramId);
  if (!buyer) return res.status(404).json({ error: 'player_not_found' });
  ({ player: buyer } = collectEggs(buyer));
  // Запрет покупать/продавать в ордера (Дрон 13.11.2026): admin /market-ban.
  if (buyer.marketBanned) return res.status(403).json({ error: 'market_banned' });

  const stage = parseInt(req.body?.stage, 10);
  const sold = Number(db.getSetting('goldenSold', 0));
  const total = currentGoldenPrice(stage);
  if (total == null) return res.status(400).json({ error: 'bad_stage' });
  if (nestsFree(buyer) <= 0) {
    return res.status(400).json({ error: 'no_free_nests', capacity: nestCapacity(buyer), used: nestsUsed(buyer) });
  }

  const fee = +(total * GOLDEN_SHOP.feePct).toFixed(6);
  if ((buyer.tons || 0) < total) {
    return res.status(400).json({ error: 'insufficient_ton', need: total, have: +(buyer.tons || 0).toFixed(4) });
  }

  const now = Math.floor(Date.now() / 1000);
  buyer = db.updatePlayer(buyer.id, { tons: +((buyer.tons || 0) - total).toFixed(6) });
  // 10% commission is inside the round price: referral cashback comes out of it,
  // the remainder + the rest of the price is game revenue.
  const refBonus = creditReferralFromFee(buyer.id, total, fee);
  treasuryTonAdd(+(total - refBonus).toFixed(6));
  db.setSetting('goldenSold', sold + 1);          // bump the price for the next buyer

  const nextId = buyer.nextInstanceId || 1;
  buyer = db.updatePlayer(buyer.id, {
    basilisks: [...(buyer.basilisks || []), { instanceId: nextId, stage, createdAt: now }],
    nextInstanceId: nextId + 1,
  });

  res.json({
    ok: true,
    bought: { stage, label: stageLabel(stage) },
    paid: total, fee, refBonus,
    player: publicPlayer(buyer),
  });
});

// Cancel your own listing — returns the basilisk to your nest (needs a free
// slot). If your board is full, free a slot first (merge/sell) then cancel.
router.post('/cancel', (req, res) => {
  const orderId = parseInt(req.body?.orderId, 10);
  const order = db.data.basiliskOrders[orderId];
  if (!order || order.status !== 'active') return res.status(400).json({ error: 'order_unavailable' });
  if (order.sellerId !== req.telegramId) return res.status(403).json({ error: 'not_owner' });

  let player = db.getPlayer(req.telegramId);
  ({ player } = collectEggs(player));
  if (nestsFree(player) <= 0) {
    return res.status(400).json({ error: 'no_free_nests', capacity: nestCapacity(player), used: nestsUsed(player) });
  }
  // Lot fee (owner 2026-08-06): 100 eggs to delist too, burned from circulation.
  if ((player.eggs || 0) < MARKET_LOT_FEE_EGGS) {
    return res.status(400).json({ error: 'not_enough_eggs_fee', need: MARKET_LOT_FEE_EGGS, have: Math.floor(player.eggs || 0) });
  }

  const now = Math.floor(Date.now() / 1000);
  const nextId = player.nextInstanceId || 1;
  player = db.updatePlayer(player.id, {
    basilisks: [...(player.basilisks || []), { instanceId: nextId, stage: order.stage, createdAt: order.origCreatedAt || now, ...(order.origPinned ? { pin: 1 } : {}) }],
    nextInstanceId: nextId + 1,
    eggs: (player.eggs || 0) - MARKET_LOT_FEE_EGGS,
  });
  treasuryEggsAdd(MARKET_LOT_FEE_EGGS);
  db.updateBasiliskOrder(orderId, { status: 'cancelled', cancelledAt: now });
  res.json({ ok: true, returned: { stage: order.stage, label: stageLabel(order.stage) }, player: publicPlayer(player) });
});

export default router;
