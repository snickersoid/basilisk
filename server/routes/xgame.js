// Cross-game bridge Basilisk → Crownville.
// A player who has reached Baby III (stage 3) in Basilisk unlocks FREE entry
// into the main game Crownville (which normally costs a 2-TON starter pack).
// We hand the client a SIGNED deep link; Crownville verifies the signature with
// the shared XGAME_SECRET and grants free activation. No server-to-server call.
import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import { HYDRA_FEED_STAGE } from '../config.js';
import { publicPlayer } from './farm.js';

const router = express.Router();

// Shared with Crownville. Override via env on both servers if desired.
const XGAME_SECRET = process.env.XGAME_SECRET || 'bskcrv-xgame-7f3a9c2d5e10';
const CROWNVILLE_BOT = process.env.CROWNVILLE_BOT || 'Crownvillebot';
const REQUIRED_STAGE = 3; // Baby III

function maxStage(p) {
  const held = (p.basilisks || []).reduce((m, b) => Math.max(m, b.stage || 0), 0);
  return Math.max(Number(p.stats?.maxStageReached || 0), held);
}

function sign(tgId, exp) {
  return crypto.createHmac('sha256', XGAME_SECRET).update(`${tgId}.${exp}`).digest('hex').slice(0, 12);
}

// Is this player eligible (has Baby III)? Used by the client to show the portal.
router.get('/eligible', (req, res) => {
  const p = db.getPlayer(req.telegramId);
  const ms = p ? maxStage(p) : 0;
  res.json({ eligible: ms >= REQUIRED_STAGE, maxStage: ms, requiredStage: REQUIRED_STAGE });
});

// ── Egg transfer Basilisk → Crownville (winter bridge, Oleg 2026-08-08) ───────
// A player moves their OWN Basilisk eggs INTO the main game Crownville, where in
// winter they're consumed so resource farming doesn't drop. Eggs are game
// currency (NEVER TON) — this is allowed to run autonomously.
//
// Safety model (no eggs are ever minted or lost):
//   • The debit happens SYNCHRONOUSLY before any await, so two concurrent
//     requests can't double-spend the same eggs.
//   • Every transfer carries a unique transferId; Crownville must dedupe on it
//     so a retry can never double-credit.
//   • We REFUND only when Crownville definitively did NOT credit (HTTP 4xx, or a
//     network error where no response was received). On an AMBIGUOUS outcome
//     (timeout / HTTP 5xx) we KEEP the debit and mark the transfer `unconfirmed`
//     rather than minting eggs — the ledger (`crownEggTransfers`) lets the owner
//     reconcile. Nothing here spends a wallet or moves TON.
const CROWNVILLE_INTERNAL_API = (process.env.CROWNVILLE_INTERNAL_API || '').replace(/\/$/, '');
const BRIDGE_SECRET = process.env.EVENT_BRIDGE_SECRET || process.env.INTERNAL_SECRET || '';
// Where eggs land on Crownville. The receiver now lives in Crownville's Warehouse
// → "valuables/jewelry" section (Oleg 2026-08-08). Its exact route is owned by the
// Crownville server, so the whole target is env-overridable WITHOUT a code deploy:
//   • CROWNVILLE_EGGS_URL — full URL, wins if set;
//   • else CROWNVILLE_INTERNAL_API + CROWNVILLE_EGGS_PATH (default `/grant-eggs`).
// Path fix (Oleg 2026-08-09): Crownville's receiver is `…/basilisk/grant-eggs`
// (short alias `…/grant-eggs`), NOT `…/eggs`. Sending to `/eggs` returned 404
// (verified live) so transfers never landed — default is now `/grant-eggs`, which
// probes to HTTP 400 (route found, shared secret accepted) instead of 404.
const CROWNVILLE_EGGS_PATH = process.env.CROWNVILLE_EGGS_PATH || '/grant-eggs';
const CROWNVILLE_EGGS_URL = (process.env.CROWNVILLE_EGGS_URL || (CROWNVILLE_INTERNAL_API && CROWNVILLE_INTERNAL_API + CROWNVILLE_EGGS_PATH) || '');
const CROWNVILLE_EGGS_DEST = process.env.CROWNVILLE_EGGS_DEST || 'warehouse:valuables';
const TRANSFER_MIN = 100;            // Oleg 2026-08-08: minimum 100 eggs per transfer
const TRANSFER_MAX = 1_000_000;      // eggs per single transfer
const TRANSFER_FEE_PCT = 10;         // 10% commission to the game (egg sink), rest reaches Crownville
const TRANSFER_TIMEOUT_MS = 10_000;

// The player spends `amount` eggs; the game keeps `fee` (10%) and only the
// remainder is delivered to Crownville. Fee is a pure egg sink (never TON).
function feeFor(amount) { return Math.floor((amount * TRANSFER_FEE_PCT) / 100); }

// Resolve the Crownville account to credit: the explicitly linked id if the
// player linked the two games, else the shared Telegram id (ecosystem ids match).
function linkedCrownvilleId(basiliskId) {
  const rev = db.getSetting('crownLink', {}) || {};
  const link = rev[String(basiliskId)];
  return link ? String(link.crownvilleId) : null;
}

function recordTransfer(id, rec) {
  const all = db.getSetting('crownEggTransfers', {}) || {};
  all[id] = { ...(all[id] || {}), ...rec };
  const keys = Object.keys(all);
  if (keys.length > 5000) {
    keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, keys.length - 5000).forEach(k => delete all[k]);
  }
  db.setSetting('crownEggTransfers', all);
}

// What the client needs to render the transfer UI.
router.get('/transfer-info', (req, res) => {
  const p = db.getPlayer(req.telegramId);
  const linked = linkedCrownvilleId(req.telegramId);
  res.json({
    enabled: !!(CROWNVILLE_EGGS_URL && BRIDGE_SECRET),
    min: TRANSFER_MIN,
    max: TRANSFER_MAX,
    feePct: TRANSFER_FEE_PCT,
    eggs: p ? Math.floor(p.eggs || 0) : 0,
    linked: !!linked,
    crownvilleId: linked || String(req.telegramId),
  });
});

// POST /api/xgame/transfer-eggs  { amount }
router.post('/transfer-eggs', async (req, res) => {
  if (!CROWNVILLE_EGGS_URL || !BRIDGE_SECRET) return res.status(503).json({ error: 'transfer_unavailable' });

  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'no_player' });

  const amount = Math.floor(Number(req.body?.amount ?? req.body?.eggs ?? 0));
  if (!Number.isFinite(amount) || amount < TRANSFER_MIN) return res.status(400).json({ error: 'bad_amount', min: TRANSFER_MIN });
  if (amount > TRANSFER_MAX) return res.status(400).json({ error: 'amount_too_large', max: TRANSFER_MAX });
  const have = Math.floor(player.eggs || 0);
  if (have < amount) return res.status(400).json({ error: 'not_enough_eggs', have, need: amount });

  const crownvilleId = linkedCrownvilleId(player.id) || String(player.id);
  const transferId = 'btx_' + crypto.randomBytes(9).toString('hex');
  const now = Math.floor(Date.now() / 1000);

  // 10% commission to the game: the player spends `amount`, only `delivered`
  // reaches Crownville, and `fee` is an egg sink (in favour of the game).
  const fee = feeFor(amount);
  const delivered = amount - fee;

  // Debit FIRST and synchronously (before any await) so concurrent requests can't
  // double-spend the same eggs. Refunded below unless Crownville confirms receipt.
  const stats = { ...(player.stats || {}) };
  stats.eggsToCrownville = Number(stats.eggsToCrownville || 0) + amount;
  const afterDebit = db.updatePlayer(player.id, { eggs: have - amount, stats });
  recordTransfer(transferId, { basiliskId: String(player.id), crownvilleId, eggs: delivered, spent: amount, fee, status: 'pending', at: now });

  // One POST attempt → {outcome, detail}. Crownville dedupes by `transferId`
  // (idempotent, replies {ok:true,replay:true} on re-send), so this may safely be
  // called more than once for the SAME transfer without risk of double-crediting.
  const attempt = async () => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TRANSFER_TIMEOUT_MS);
      const r = await fetch(CROWNVILLE_EGGS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Event-Secret': BRIDGE_SECRET },
        // `destination`/`section` tell Crownville to credit the Warehouse valuables
        // receiver; unknown fields are ignored by older receivers (backward-safe).
        // Field synonyms (userId/amount) mirror what Basilisk's OWN receiver accepts,
        // so the contract is symmetric; unknown fields are ignored by the receiver.
        body: JSON.stringify({ source: 'basilisk', transferId, crownvilleId, userId: crownvilleId, tgId: String(player.id), basiliskId: String(player.id), eggs: delivered, amount: delivered, destination: CROWNVILLE_EGGS_DEST, section: CROWNVILLE_EGGS_DEST }),
        signal: ctrl.signal,
      }).finally(() => clearTimeout(timer));
      if (r.ok) {
        let body = null; try { body = await r.json(); } catch {}
        return { outcome: (!body || body.ok !== false) ? 'delivered' : 'rejected', detail: 'http_' + r.status };
      }
      if (r.status >= 400 && r.status < 500) return { outcome: 'rejected', detail: 'http_' + r.status }; // route missing / validation → definitely not credited
      return { outcome: 'ambiguous', detail: 'http_' + r.status }; // 5xx → may or may not have credited
    } catch (e) {
      // AbortError (timeout) = ambiguous; any other throw = no response reached
      // Crownville, so it definitely did not credit → safe to refund.
      return { outcome: e.name === 'AbortError' ? 'ambiguous' : 'rejected', detail: e.name === 'AbortError' ? 'timeout' : (e.cause?.code || e.message || 'fetch_error') };
    }
  };

  let { outcome, detail } = await attempt();
  // Crownville very often CREDITS the eggs but then 5xx/times-out on the response,
  // leaving the transfer wrongly stuck as `unconfirmed` (player sees "processing"
  // although the eggs did arrive). Since the receiver is idempotent by transferId,
  // retry ONCE on an ambiguous result to get a definitive delivered/refunded verdict.
  if (outcome === 'ambiguous') {
    await new Promise((r) => setTimeout(r, 800));
    const retry = await attempt();
    if (retry.outcome !== 'ambiguous') { outcome = retry.outcome; detail = retry.detail + '_retry'; }
  }

  if (outcome === 'delivered') {
    recordTransfer(transferId, { status: 'done', detail });
    console.log(`[crown-transfer] -${amount} eggs (fee ${fee}, delivered ${delivered}) basilisk ${player.id} → crownville ${crownvilleId} (${transferId})`);
    return res.json({ ok: true, transferId, spent: amount, fee, delivered, eggs: delivered, playerEggs: Math.floor(afterDebit.eggs || 0), crownvilleId });
  }

  if (outcome === 'rejected') {
    // Crownville is confirmed NOT to have credited → refund so no eggs are lost.
    const cur = db.getPlayer(player.id);
    const rstats = { ...(cur.stats || {}) };
    rstats.eggsToCrownville = Math.max(0, Number(rstats.eggsToCrownville || 0) - amount);
    const refunded = db.updatePlayer(player.id, { eggs: Math.floor(cur.eggs || 0) + amount, stats: rstats });
    recordTransfer(transferId, { status: 'refunded', detail });
    console.warn(`[crown-transfer] REFUND ${amount} eggs → basilisk ${player.id} (crownville not credited: ${detail}) (${transferId})`);
    return res.status(502).json({ error: 'crownville_unconfirmed', detail, refunded: true, playerEggs: Math.floor(refunded.eggs || 0) });
  }

  // Ambiguous: keep the debit (never mint) and let the owner reconcile from the ledger.
  recordTransfer(transferId, { status: 'unconfirmed', detail });
  console.warn(`[crown-transfer] UNCONFIRMED ${amount} eggs (fee ${fee}, delivered ${delivered}) basilisk ${player.id} → crownville ${crownvilleId} (${detail}) (${transferId}) — needs reconciliation`);
  return res.status(202).json({ ok: true, pending: true, status: 'processing', transferId, spent: amount, fee, delivered, eggs: delivered, playerEggs: Math.floor(afterDebit.eggs || 0) });
});

// ── Lega 1 (Legend I) basilisk transfer Basilisk → Crownville (Oleg 2026-08-09) ─
// The player sends ONE of their Legend I basilisks ("Лега 1", stage HYDRA_FEED_STAGE)
// into the main game Crownville, where it lands in the HydraNFT craft slot
// (Улучшения → Кузня → HydraNFT). The commission is a FLAT 500 EGGS — game
// currency, NEVER TON — a pure egg sink. One-way (Basilisk → Crownville only).
//
// Safety model mirrors the egg transfer above (nothing is minted or lost):
//   • The debit (remove the Lega 1 + burn the 500-egg fee) happens SYNCHRONOUSLY
//     before any await, so two concurrent requests can't send the same unit twice
//     nor double-spend the fee. A second request for the same instanceId then
//     can't find it → basilisk_not_found.
//   • Every transfer carries a unique transferId; Crownville must dedupe on it.
//   • We REFUND (re-grant one Legend I + the fee) only when Crownville definitively
//     did NOT credit (HTTP 4xx, or a non-timeout network error). On an AMBIGUOUS
//     outcome (timeout / 5xx) we KEEP the debit and mark `unconfirmed` so the owner
//     can reconcile from the ledger (`crownBasiliskTransfers`) — never re-mint.
//
// The RECEIVER (the HydraNFT forge slot) lives on the Crownville server (a DIFFERENT
// host this autopilot does not deploy). Target is fully env-overridable so its exact
// route can change WITHOUT a Basilisk redeploy:
//   • CROWNVILLE_BASILISK_URL — full URL, wins if set;
//   • else CROWNVILLE_INTERNAL_API + CROWNVILLE_BASILISK_PATH (default `/grant-unit`).
// Crownville's live receiver (confirmed by Oleg 2026-08-09) is
//   POST https://crownville.online/api/internal/grant-basilisk-unit
//   (alias .../api/internal/basilisk/grant-unit — both work), auth X-Event-Secret,
//   idempotent on grantId, 409 basilisk_slot_occupied if the slot is taken.
// Since CROWNVILLE_INTERNAL_API already ends in `/api/internal/basilisk`, the default
// `/grant-unit` resolves to the working alias. (The old `/hydra-nft/deposit` was a
// guessed route that Crownville never implemented → every send 404'd and refunded.)
const CROWNVILLE_BASILISK_PATH = process.env.CROWNVILLE_BASILISK_PATH || '/grant-unit';
const CROWNVILLE_BASILISK_URL = (process.env.CROWNVILLE_BASILISK_URL || (CROWNVILLE_INTERNAL_API && CROWNVILLE_INTERNAL_API + CROWNVILLE_BASILISK_PATH) || '');
const CROWNVILLE_BASILISK_DEST = process.env.CROWNVILLE_BASILISK_DEST || 'forge:hydranft';
const BASILISK_XFER_FEE_EGGS = Math.max(0, parseInt(process.env.CROWNVILLE_BASILISK_FEE_EGGS || '500', 10)); // flat 500 eggs
const LEGA1_STAGE = HYDRA_FEED_STAGE; // stage 10 = Legend I ("Лега 1")

function recordBasiliskTransfer(id, rec) {
  const all = db.getSetting('crownBasiliskTransfers', {}) || {};
  all[id] = { ...(all[id] || {}), ...rec };
  const keys = Object.keys(all);
  if (keys.length > 5000) {
    keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, keys.length - 5000).forEach(k => delete all[k]);
  }
  db.setSetting('crownBasiliskTransfers', all);
}

// What the client needs to render the Lega 1 → Crownville transfer action.
router.get('/basilisk-transfer-info', (req, res) => {
  const p = db.getPlayer(req.telegramId);
  const linked = linkedCrownvilleId(req.telegramId);
  const lega1Count = p ? (p.basilisks || []).filter(b => b.stage === LEGA1_STAGE).length : 0;
  res.json({
    enabled: !!(CROWNVILLE_BASILISK_URL && BRIDGE_SECRET),
    feeEggs: BASILISK_XFER_FEE_EGGS,
    stage: LEGA1_STAGE,
    lega1Count,
    eggs: p ? Math.floor(p.eggs || 0) : 0,
    linked: !!linked,
    crownvilleId: linked || String(req.telegramId),
  });
});

// POST /api/xgame/transfer-basilisk  { instanceId }  — send ONE Lega 1 to Crownville.
router.post('/transfer-basilisk', async (req, res) => {
  if (!CROWNVILLE_BASILISK_URL || !BRIDGE_SECRET) return res.status(503).json({ error: 'transfer_unavailable' });

  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'no_player' });

  const instanceId = Number(req.body?.instanceId);
  const target = (player.basilisks || []).find(b => Number(b.instanceId) === instanceId);
  if (!target) return res.status(404).json({ error: 'basilisk_not_found' });
  if (target.stage !== LEGA1_STAGE) return res.status(400).json({ error: 'not_lega1', stage: target.stage, needStage: LEGA1_STAGE });

  const have = Math.floor(player.eggs || 0);
  if (have < BASILISK_XFER_FEE_EGGS) return res.status(400).json({ error: 'not_enough_eggs', have, need: BASILISK_XFER_FEE_EGGS });

  const crownvilleId = linkedCrownvilleId(player.id) || String(player.id);
  const transferId = 'bnx_' + crypto.randomBytes(9).toString('hex');
  const now = Math.floor(Date.now() / 1000);

  // Debit FIRST and synchronously (before any await): remove the Lega 1 from the
  // bag AND burn the 500-egg fee, so concurrent requests can't send the same unit
  // twice or double-spend the fee. Refunded below only if Crownville definitely
  // did NOT credit.
  const remaining = (player.basilisks || []).filter(b => Number(b.instanceId) !== instanceId);
  const stats = { ...(player.stats || {}) };
  stats.basilisksToCrownville = Number(stats.basilisksToCrownville || 0) + 1;
  stats.eggsToCrownville = Number(stats.eggsToCrownville || 0) + BASILISK_XFER_FEE_EGGS;
  const afterDebit = db.updatePlayer(player.id, { eggs: have - BASILISK_XFER_FEE_EGGS, basilisks: remaining, stats });
  recordBasiliskTransfer(transferId, { basiliskId: String(player.id), crownvilleId, stage: LEGA1_STAGE, feeEggs: BASILISK_XFER_FEE_EGGS, status: 'pending', at: now });

  let outcome = 'ambiguous', detail = '';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TRANSFER_TIMEOUT_MS);
    const r = await fetch(CROWNVILLE_BASILISK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Event-Secret': BRIDGE_SECRET },
      // Field synonyms mirror the egg bridge so the contract is symmetric; unknown
      // fields are ignored by the receiver. `destination`/`slot` tell Crownville to
      // place the unit in the HydraNFT forge slot.
      body: JSON.stringify({
        // Canonical fields Crownville's grant-basilisk-unit expects:
        //   telegramId (shared tg id), grantId (idempotency key). Synonyms kept for symmetry.
        source: 'basilisk', transferId, grantId: transferId,
        telegramId: String(crownvilleId), crownvilleId, userId: crownvilleId, tgId: String(player.id), basiliskId: String(player.id),
        kind: 'basilisk_lega1', asset: 'basilisk_lega1', rarity: 'legendary', stage: LEGA1_STAGE, tier: 'legend', level: 1, count: 1,
        label: 'Legend I', name: 'Basilisk Lega1',
        // Per Oleg's screenshot (2026-08-09) the unit must land in the "ЮНИТ BASILISK"
        // sub-slot of the HydraNFT forge (not the 10 legendary-artifact slots). Send
        // both the forge-level key and the precise unit-slot key so Crownville can route
        // it exactly there; extra/unknown fields are ignored by the receiver.
        destination: CROWNVILLE_BASILISK_DEST, section: CROWNVILLE_BASILISK_DEST,
        slot: 'unit_basilisk', slots: ['hydra_nft', 'unit_basilisk'], unitSlot: 'basilisk',
        slotLabel: 'ЮНИТ BASILISK',
      }),
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer));
    detail = 'http_' + r.status;
    if (r.ok) {
      let body = null; try { body = await r.json(); } catch {}
      outcome = (!body || body.ok !== false) ? 'delivered' : 'rejected';
    } else if (r.status >= 400 && r.status < 500) {
      outcome = 'rejected';               // route missing / validation → definitely not credited
    } else {
      outcome = 'ambiguous';              // 5xx → may or may not have credited
    }
  } catch (e) {
    outcome = e.name === 'AbortError' ? 'ambiguous' : 'rejected';
    detail = e.name === 'AbortError' ? 'timeout' : (e.cause?.code || e.message || 'fetch_error');
  }

  if (outcome === 'delivered') {
    recordBasiliskTransfer(transferId, { status: 'done', detail });
    console.log(`[crown-basilisk] Lega1 (inst ${instanceId}) + fee ${BASILISK_XFER_FEE_EGGS} eggs · basilisk ${player.id} → crownville ${crownvilleId} HydraNFT (${transferId})`);
    return res.json({ ok: true, transferId, feeEggs: BASILISK_XFER_FEE_EGGS, crownvilleId, player: publicPlayer(afterDebit) });
  }

  if (outcome === 'rejected') {
    // Crownville is confirmed NOT to have credited → restore the Lega 1 and the fee.
    const cur = db.getPlayer(player.id);
    const rstats = { ...(cur.stats || {}) };
    rstats.basilisksToCrownville = Math.max(0, Number(rstats.basilisksToCrownville || 0) - 1);
    rstats.eggsToCrownville = Math.max(0, Number(rstats.eggsToCrownville || 0) - BASILISK_XFER_FEE_EGGS);
    let nextId = cur.nextInstanceId || 1;
    const restored = [...(cur.basilisks || []), { instanceId: nextId++, stage: LEGA1_STAGE, createdAt: now }];
    const refunded = db.updatePlayer(player.id, { eggs: Math.floor(cur.eggs || 0) + BASILISK_XFER_FEE_EGGS, basilisks: restored, nextInstanceId: nextId, stats: rstats });
    recordBasiliskTransfer(transferId, { status: 'refunded', detail });
    console.warn(`[crown-basilisk] REFUND Lega1 + ${BASILISK_XFER_FEE_EGGS} eggs → basilisk ${player.id} (crownville not credited: ${detail}) (${transferId})`);
    return res.status(502).json({ error: 'crownville_unconfirmed', detail, refunded: true, player: publicPlayer(refunded) });
  }

  // Ambiguous: keep the debit (never re-mint) and let the owner reconcile.
  recordBasiliskTransfer(transferId, { status: 'unconfirmed', detail });
  console.warn(`[crown-basilisk] UNCONFIRMED Lega1 + ${BASILISK_XFER_FEE_EGGS} eggs · basilisk ${player.id} → crownville ${crownvilleId} (${detail}) (${transferId}) — needs reconciliation`);
  return res.status(202).json({ ok: true, pending: true, status: 'processing', transferId, feeEggs: BASILISK_XFER_FEE_EGGS, player: publicPlayer(afterDebit) });
});

// Issue a signed Crownville deep link (only if eligible). Token embeds the
// telegram id + expiry + HMAC so Crownville can trust it without a callback.
router.get('/crownville-link', (req, res) => {
  const p = db.getPlayer(req.telegramId);
  if (!p) return res.status(404).json({ error: 'no_player' });
  const ms = maxStage(p);
  if (ms < REQUIRED_STAGE) return res.status(403).json({ error: 'need_baby3', maxStage: ms });
  const exp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600; // 30d (eligibility is permanent; long window avoids expired-link failures)
  const token = `bsk_${req.telegramId}_${exp}_${sign(req.telegramId, exp)}`;
  res.json({ url: `https://t.me/${CROWNVILLE_BOT}?startapp=${token}`, token });
});

export default router;
