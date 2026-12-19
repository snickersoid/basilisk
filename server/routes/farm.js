import express from 'express';
import db from '../db.js';
import { swOn, swAt } from '../sw1212.js';   // PKG-1212
import {
  collectEggs, craftCommon, mergeUp, mergeAll, splitBasilisk, pinBasilisk, autoMergeActive, autoProgress,
  economySnapshot, basiliskSummary,
  productionPerHour, newbieBoost, expandNests, nestCapacity, nestsUsed, completedHydraCount,
  feedStatus,
} from '../economy.js';
import { nestExpandCost, OFFLINE_REPORT_MIN_SEC, OFFLINE_PROD_CAP_HOURS, AUTO_MERGE, autoMergePlan } from '../config.js';
import { creditReferralFromSpend, creditReferralFromStars, creditReferralFromFeeCrown } from '../referral.js';
import { createAutoMergeInvoice } from '../payments.js';

const router = express.Router();

function treasuryAdd(amount) {
  const cur = Number(db.getSetting('treasuryTon', 0));
  db.setSetting('treasuryTon', +(cur + amount).toFixed(6));
}
// CROWN kept by the game (not a TON liability).
function treasuryCrownAdd(amount) {
  const cur = Number(db.getSetting('treasuryCrown', 0));
  db.setSetting('treasuryCrown', +(cur + amount).toFixed(2));
}

// Авто-мердж в CROWN (Олег 2026-10-16): база плана в TON × живой crownRate
// (CROWN за 1 TON), целые CROWN. null — курс ещё не известен.
function autoMergeCrownPrice(plan) {
  const rate = Number(db.getSetting('crownRate', 0)) || 0;
  return rate > 0 ? Math.max(1, Math.round(plan.ton * rate)) : null;
}

// Owner (Oleg) 2026-08-12: INTERNAL, permanent egg-buyback counter.
// Not shown to players — for on-request reporting only. Persisted in settings (Postgres),
// survives restarts. Tracks cumulative eggs bought back, TON paid out, and #trades.
function recordBuyback(eggs, ton, crown = 0) {
  const cur = db.getSetting('eggBuyback', {}) || {};
  db.setSetting('eggBuyback', {
    eggs: Number(cur.eggs || 0) + eggs,
    ton: +((Number(cur.ton || 0)) + ton).toFixed(6),
    crown: +((Number(cur.crown || 0)) + crown).toFixed(4),
    trades: Number(cur.trades || 0) + 1,
    lastAt: Math.floor(Date.now() / 1000),
  });
}

function publicPlayer(player) {
  const capacity = nestCapacity(player);
  const now = Math.floor(Date.now() / 1000);
  // While paused, FREEZE the remaining paid time (Oleg 2026-07-01): the countdown
  // must not tick down while the autopilot is off. We shift the displayed expiry
  // forward by however long the pause has lasted so `until - now` stays constant;
  // the real shift is committed on resume (see /auto-merge/pause).
  let amUntil = player.autoMergeUntil || 0;
  if (player.autoPilotPaused && player.autoPilotPausedAt && amUntil) {
    amUntil += Math.max(0, now - player.autoPilotPausedAt);
  }
  return {
    id: player.id,
    eggs: Math.floor(player.eggs || 0),
    tons: +(player.tons || 0).toFixed(4),
    crown: +(player.crown || 0).toFixed(2),   // отдельный баланс CROWN (Олег 2026-09-21)
    goldenEggs: Math.floor(player.goldenEggs || 0),   // золотые яйца из Crownville (Олег 2026-10-18)
    goldScales: Math.floor(player.goldScales || 0),   // CRUSHER: золотые чешуйки из «Дробилки»
    stars: +(player.stars || 0).toFixed(2),
    walletAddress: player.walletAddress || '',
    craftQuota: Math.floor(player.craftQuota || 0),
    basilisks: basiliskSummary(player),
    productionPerHour: +productionPerHour(player).toFixed(2),
    newbieBoost: newbieBoost(player), // буст новичков ×10: {mult, until} или null (Oleg 2026-10-03)
    nests: { capacity, used: nestsUsed(player), nextCost: nestExpandCost(capacity) },
    autoMerge: { until: amUntil, active: amUntil > now, paused: !!player.autoPilotPaused, plans: AUTO_MERGE.plans.map(p => ({ ...p, crown: autoMergeCrownPrice(p) })) },
    hydra: player.hydra || null,
    // Finished Гидра-10 collected on this account (Oleg 2026-09-05: multiple allowed).
    // Lets the client keep Hydra-maxed perks after a claim freed the active slot.
    hydraBuilt: completedHydraCount(player),
    // Daily repost reward state (Oleg 2026-08-11): 50🥚 once per UTC day for sharing.
    shareReward: { amount: 500, available: player.lastShareRewardDay !== Math.floor(now / 86400) },
    stats: player.stats || {},
    // FRIENDS-CONTEST-PAY (Олег 13.12.2026): окно «приз за конкурс «Приведи друга»» при входе —
    // только пока игрок его не закрыл (seenAt). Сам приз лежит в eggs, здесь только метка.
    contestPrize: player.contestPrize && !player.contestPrize.seenAt ? player.contestPrize : null,
    // ADV-CABINET (Олег 16.12.2026): кто зашёл — рекламодатель или исполнитель; null → экран выбора при входе.
    role: player.role === 'advertiser' || player.role === 'player' ? player.role : null,
    uiMode: player.uiMode === 'ads' || player.uiMode === 'game' ? player.uiMode : null,
  };
}

// ADV-CABINET: выбор при входе и переключатель «Игра | Кабинет». { role?, mode? }
router.post('/role', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const role = req.body?.role, mode = req.body?.mode;
  const patch = {};
  if (role != null) { if (role !== 'advertiser' && role !== 'player') return res.status(400).json({ error: 'bad_role' }); patch.role = role; }
  if (mode != null) { if (mode !== 'ads' && mode !== 'game') return res.status(400).json({ error: 'bad_mode' }); patch.uiMode = mode; }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing' });
  if (patch.role && !player.roleAt) patch.roleAt = Math.floor(Date.now() / 1000);
  const updated = db.updatePlayer(player.id, patch);
  res.json({ ok: true, player: publicPlayer(updated) });
});

// FRIENDS-CONTEST-PAY: победитель закрыл окно приза — больше не показываем (идемпотентно).
router.post('/contest-prize/seen', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const prize = player.contestPrize;
  if (!prize) return res.json({ ok: true, seen: false });
  const updated = prize.seenAt ? player : db.updatePlayer(player.id, { contestPrize: { ...prize, seenAt: Math.floor(Date.now() / 1000) } });
  res.json({ ok: true, seen: true, player: publicPlayer(updated) });
});

// TON-закат (Олег 2026-09-21): CROWN — новая валюта события. Оставшиеся у игроков
// внутренние TON после дедлайна `tonSunsetAt` пересчитываются в CROWN по курсу
// `crownRate` (была неделя, чтобы вывести). Односторонне, идемпотентно (tons→0).
// Реального TON on-chain НЕ трогаем. Лениво в /state + массово tonSunsetSweep()
// (поллер, Олег 2026-09-29: «пришёл период — пересчитай всем»).
export function tonSunsetConvert(player, now = Math.floor(Date.now() / 1000)) {
  const sunsetAt = Number(db.getSetting('tonSunsetAt', 0)) || 0;
  const sunsetRate = Number(db.getSetting('crownRate', 0)) || 0;
  if (!player || !sunsetAt || now < sunsetAt || !((player.tons || 0) > 0) || !(sunsetRate > 0)) return player;
  const movedTon = +(player.tons || 0).toFixed(6);
  const addCrown = +(movedTon * sunsetRate).toFixed(2);
  player = db.updatePlayer(player.id, {
    crown: +(((player.crown || 0) + addCrown)).toFixed(2),
    tons: 0,
    stats: { ...(player.stats || {}), tonSunsetTon: +(((player.stats?.tonSunsetTon) || 0) + movedTon).toFixed(6), tonSunsetCrown: +(((player.stats?.tonSunsetCrown) || 0) + addCrown).toFixed(2) },
  });
  console.log(`[ton-sunset] ${player.id} ${movedTon} TON → +${addCrown} CROWN (rate ${sunsetRate})`);
  return player;
}

export function tonSunsetSweep() {
  const sunsetAt = Number(db.getSetting('tonSunsetAt', 0)) || 0;
  const now = Math.floor(Date.now() / 1000);
  if (!sunsetAt || now < sunsetAt) return 0;
  let n = 0;
  for (const p of db.listPlayers()) {
    if (p && (p.tons || 0) > 0) { tonSunsetConvert(p, now); n++; }
  }
  if (n) console.log(`[ton-sunset] sweep converted ${n} players`);
  return n;
}

// Full state: collects pending eggs first, then returns player + economy.
// Surfaces an offline-earnings report after a real absence, and applies the
// paid auto-merge (if active) so ready stacks combine on every sync.
router.get('/state', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });

  const now = Math.floor(Date.now() / 1000);
  const seenGapSec = now - (player.lastSeenAt || now);

  ({ player } = collectEggs(player));
  const gained = Math.floor(player.awayEggs || 0); // всё собранное с прошлого /state, включая фоновые сборы

  player = tonSunsetConvert(player, now);

  // Offline-earnings popup: only after a genuine absence (not the 20s poll).
  let offline = null;
  if (seenGapSec >= OFFLINE_REPORT_MIN_SEC && gained > 0) {
    offline = { eggs: gained, seconds: Math.min(seenGapSec, OFFLINE_PROD_CAP_HOURS * 3600) };
  }

  // Auto-pilot: while the subscription is active AND not manually paused, craft
  // Commons from mined eggs AND cascade-merge every ready stack — full
  // hands-free progression. Pause lets the player buy a slot / arrange the board
  // without the autopilot instantly filling it (paid time keeps running).
  let autoMerged = 0, autoCrafted = 0, autoExpanded = 0;
  if (autoMergeActive(player) && !player.autoPilotPaused) {
    const r = autoProgress(player);
    player = r.player;
    autoMerged = r.merges;
    autoCrafted = r.crafted;
    autoExpanded = r.expanded;
  }

  player = db.updatePlayer(player.id, { lastSeenAt: now, awayEggs: 0 });
  res.json({ player: publicPlayer(player), economy: economySnapshot(), offline, autoMerged, autoCrafted, autoExpanded, feed: feedStatus(player) });
});

// Explicit collect (UI "harvest" button).
router.post('/collect', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const result = collectEggs(player);
  res.json({ gained: result.gained, player: publicPlayer(result.player) });
});

// Craft N Common basilisks from eggs.
router.post('/craft-common', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const count = Math.max(1, Math.min(100, parseInt(req.body?.count, 10) || 1));
  const result = craftCommon(player, count);
  if (result.error) return res.status(400).json(result);
  res.json({ ok: true, crafted: result.crafted, counterC: result.counterC, player: publicPlayer(result.player) });
});

// Owner 2026-08-06: game BUYS BACK eggs from the player at a fixed floor rate.
// Олег 2026-09-29 (TON-закат): выкуп платит CROWN по курсу — та же TON-стоимость
// яйца (EGG_BUYBACK_TON_PER_EGG) × живой `crownRate` (CROWN за 1 TON) → player.crown.
const EGG_BUYBACK_TON_PER_EGG = 0.0000066667; // Oleg 2026-11-20: урезано в 1,5 раза (было 0.00001, Oleg 2026-09-18 5×)
export function eggBuybackCrownPerEgg() {
  const rate = Number(db.getSetting('crownRate', 0)) || 0;
  return rate > 0 ? EGG_BUYBACK_TON_PER_EGG * rate : 0;
}
router.post('/sell-eggs', (req, res) => {
  // PKG-1212: с 12.12 игра зелёные не выкупает — только P2P между игроками и крафт золотых в Кроунвиле 1.0
  if (swOn()) return res.status(400).json({ error: 'egg_buyback_closed', since: swAt() });
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const want = Math.floor(Number(req.body?.eggs) || 0);
  if (want <= 0) return res.status(400).json({ error: 'bad_amount' });
  const eggs = Math.min(want, Math.floor(player.eggs || 0));
  if (eggs <= 0) return res.status(400).json({ error: 'not_enough_eggs' });
  const perEgg = eggBuybackCrownPerEgg();
  if (!(perEgg > 0)) return res.status(503).json({ error: 'rate_unavailable' });
  const crown = +(eggs * perEgg).toFixed(4);
  if (!(crown > 0)) return res.status(400).json({ error: 'bad_amount' });
  const ton = +(eggs * EGG_BUYBACK_TON_PER_EGG).toFixed(6); // TON-эквивалент — только для счётчика
  const updated = db.updatePlayer(player.id, {
    eggs: (player.eggs || 0) - eggs,
    crown: +((player.crown || 0) + crown).toFixed(4),
  });
  recordBuyback(eggs, ton, crown);
  console.log(`[egg-buyback] ${player.id} sold ${eggs} eggs → ${crown} CROWN (≈${ton} TON)`);
  res.json({ ok: true, soldEggs: eggs, crown, ton, rate: perEgg, currency: 'crown', player: publicPlayer(updated) });
});

// Buy one extra nest slot with eggs.
router.post('/expand-nests', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const result = expandNests(player);
  if (result.error) return res.status(400).json(result);
  res.json({ ok: true, capacity: result.capacity, cost: result.cost, player: publicPlayer(result.player) });
});

// Merge `ratio` same-stage basilisks (instanceIds[]) into one of next stage.
router.post('/merge', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const ids = Array.isArray(req.body?.instanceIds) ? req.body.instanceIds.map(Number) : [];
  const result = mergeUp(player, ids);
  if (result.error) return res.status(400).json(result);
  res.json({
    ok: true, newStage: result.newStage, label: result.label,
    reachedPlatinum: result.reachedPlatinum, player: publicPlayer(result.player),
  });
});

// Split a Legendary II/III (instanceId) back down into Legend I units — inverse of
// merge (Oleg 2026-08-09). Income-neutral; needs free nests for the extra units.
router.post('/split', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const result = splitBasilisk(player, req.body?.instanceId);
  if (result.error) return res.status(400).json(result);
  res.json({
    ok: true, parts: result.parts, label: result.label, fromStage: result.fromStage,
    player: publicPlayer(result.player),
  });
});

// 📌 Закрепить/открепить василиска (PIN, Дрон 12.12.2026). Закреплённый не соединяется:
// ни роботом-автопилотом, ни «Слить всё», ни вручную. Игровые балансы не меняются.
router.post('/pin', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const result = pinBasilisk(player, req.body?.instanceId, req.body?.pinned !== false);
  // С ошибкой отдаём и свежего игрока: василиска мог успеть слить робот — клиент перерисует доску.
  if (result.error) return res.status(400).json({ ...result, player: publicPlayer(player) });
  res.json({ ok: true, pinned: result.pinned, player: publicPlayer(result.player) });
});

// Merge every ready stack at once (cascades bottom-up). Free convenience.
router.post('/merge-all', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const result = mergeAll(player);
  if (result.merges === 0) return res.status(400).json({ error: 'nothing_to_merge' });
  res.json({
    ok: true, merges: result.merges, reachedPlatinum: result.reachedPlatinum,
    player: publicPlayer(result.player),
  });
});

// Buy a paid auto-merge subscription (CROWN by default). Extends from the current
// expiry if still active, otherwise starts from now.
router.post('/auto-merge/buy', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });

  const plan = autoMergePlan(req.body?.days);
  if (!plan) return res.status(400).json({ error: 'bad_plan' });

  // Pay with CROWN (default, Олег 2026-10-16) OR an internal STARS balance (e.g.
  // Stars earned via referrals). Currencies are never mixed. Legacy internal TON
  // is spendable only on an explicit pay:'ton' (after the TON sunset balances are 0).
  const pay = req.body?.pay === 'stars' ? 'stars' : req.body?.pay === 'ton' ? 'ton' : 'crown';
  const crownCost = autoMergeCrownPrice(plan);
  if (pay === 'crown') {
    if (crownCost == null) return res.status(503).json({ error: 'rate_unavailable' });
    if ((player.crown || 0) < crownCost) {
      return res.status(400).json({ error: 'insufficient_crown', need: crownCost, have: +(player.crown || 0).toFixed(2) });
    }
  }
  if (pay === 'ton' && (player.tons || 0) < plan.ton) {
    return res.status(400).json({ error: 'insufficient_ton', need: plan.ton, have: +(player.tons || 0).toFixed(4) });
  }
  if (pay === 'stars' && (player.stars || 0) < plan.stars) {
    return res.status(400).json({ error: 'insufficient_stars', need: plan.stars, have: +(player.stars || 0).toFixed(2) });
  }

  const now = Math.floor(Date.now() / 1000);
  // If the autopilot was paused, refund the frozen paid time onto the current
  // expiry first, so extending doesn't swallow the paused remainder.
  let curUntil = player.autoMergeUntil || 0;
  if (player.autoPilotPaused && player.autoPilotPausedAt && curUntil) {
    curUntil += Math.max(0, now - player.autoPilotPausedAt);
  }
  const base = Math.max(now, curUntil);
  const until = base + plan.days * 86400;

  ({ player } = collectEggs(player));
  // Run the autopilot immediately on purchase so the player sees the effect at
  // once (craft from eggs + cascade-merge). Buying (re)enables it — clear pause.
  const prog = autoProgress(player);
  const patch = { autoMergeUntil: until, autoPilotPaused: false, autoPilotPausedAt: 0 };
  if (pay === 'stars') patch.stars = +((prog.player.stars || 0) - plan.stars).toFixed(4);
  else if (pay === 'crown') patch.crown = +((prog.player.crown || 0) - crownCost).toFixed(2);
  else patch.tons = +((prog.player.tons || 0) - plan.ton).toFixed(6);
  player = db.updatePlayer(prog.player.id, patch);

  if (pay === 'stars') creditReferralFromStars(player.id, plan.stars);
  else if (pay === 'crown') {
    // Реферальный бонус берётся ИЗ потраченных CROWN (не чеканится сверху), остаток — в казну.
    const refBonus = creditReferralFromFeeCrown(player.id, crownCost, crownCost);
    treasuryCrownAdd(+(crownCost - refBonus).toFixed(2));
  }
  else { treasuryAdd(plan.ton); creditReferralFromSpend(player.id, plan.ton); }

  res.json({ ok: true, until, days: plan.days, pay, paid: pay === 'crown' ? crownCost : pay === 'stars' ? plan.stars : plan.ton, merges: prog.merges, crafted: prog.crafted, player: publicPlayer(player) });
});

// Pause / resume the autopilot WITHOUT burning the paid subscription. While
// paused, /state won't auto-craft or auto-merge, so the player can buy a nest
// slot and arrange the board manually. The paid timer is FROZEN while paused
// (Oleg 2026-07-01): we stamp autoPilotPausedAt on pause and, on resume, push
// autoMergeUntil forward by the paused duration so no paid time is lost.
router.post('/auto-merge/pause', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const paused = !!req.body?.paused;
  const now = Math.floor(Date.now() / 1000);
  const patch = { autoPilotPaused: paused };
  if (paused) {
    if (!player.autoPilotPausedAt) patch.autoPilotPausedAt = now;
  } else if (player.autoPilotPausedAt) {
    const pausedFor = Math.max(0, now - player.autoPilotPausedAt);
    if (player.autoMergeUntil) patch.autoMergeUntil = player.autoMergeUntil + pausedFor;
    patch.autoPilotPausedAt = 0;
  }
  const updated = db.updatePlayer(player.id, patch);
  res.json({ ok: true, paused, player: publicPlayer(updated) });
});

// Create a Telegram Stars invoice link for an auto-merge plan. The client opens
// it via Telegram.WebApp.openInvoice; the bot fulfills on successful_payment.
router.post('/auto-merge/stars-invoice', async (req, res) => {
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const r = await createAutoMergeInvoice(req.telegramId, req.body?.days);
  if (r.error) return res.status(400).json(r);
  res.json({ ok: true, link: r.link });
});

export default router;
export { publicPlayer };
