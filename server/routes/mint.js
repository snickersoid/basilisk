import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import { stageToTier, stageLabel } from '../config.js';
import { getEventState } from '../lifecycle.js';

const router = express.Router();

// Basilisk is fully self-contained: minting a legendary NEVER calls any external
// game. We verify the player owns a Platinum, consume it (anti-double), and record
// a claim entry in Basilisk's own DB + a ledger setting. The real NFT/legendary is
// delivered off-band (manually, like the Fair gift) using the claim code.
const MINT_ENABLED = process.env.BASILISK_MINT_ENABLED === 'true';
// Structural cap on total legendaries ever minted ("first N Platinums"). This
// guarantees a hard ceiling on finishers regardless of how big the playerbase
// gets — economy tuning alone scales with population, this does not.
const MINT_CAP = Math.max(0, parseInt(process.env.BASILISK_MINT_CAP || '100', 10));

function genClaimCode() {
  return 'BSK-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// Authoritative count of legendaries already minted (the claim ledger length).
function mintedCount() {
  return (db.getSetting('basiliskMints', []) || []).length;
}

// Eligibility: player owns a Platinum basilisk AND the event has reached finale
// AND there are mint slots left.
router.get('/eligibility', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  const platinum = (player?.basilisks || []).filter(b => stageToTier(b.stage) === 3);
  const ev = getEventState();
  const minted = mintedCount();
  const slotsLeft = Math.max(0, MINT_CAP - minted);
  const open = MINT_ENABLED && ev.finale && slotsLeft > 0;
  let note = null;
  if (!MINT_ENABLED) note = 'Минт пока выключен.';
  else if (!ev.finale) note = 'Минт легендарок откроется после завершения события.';
  else if (slotsLeft <= 0) note = `Все ${MINT_CAP} слотов легендарок уже разобраны.`;
  res.json({
    enabled: open,
    finale: ev.finale,
    cap: MINT_CAP,
    minted,
    slotsLeft,
    platinumCount: platinum.length,
    platinum: platinum.map(b => ({ instanceId: b.instanceId, stage: b.stage, label: stageLabel(b.stage) })),
    note,
  });
});

// Request a mint. Idempotent per Platinum instance. Legendaries are only mintable
// during the finale (owner rule: legendary payout strictly after the event).
router.post('/request', (req, res) => {
  const ev = getEventState();
  if (!MINT_ENABLED || !ev.finale) {
    return res.status(503).json({ error: 'mint_disabled', note: 'Минт легендарок откроется после завершения события.' });
  }

  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });

  const instanceId = Number(req.body?.platinumInstanceId);

  // Idempotent: reuse a prior completed/pending request for this instance.
  // An already-completed request returns its claim WITHOUT consuming a slot.
  let mr = db.data.mintRequests.find(
    m => String(m.telegramId) === player.id && m.platinumInstanceId === instanceId && m.status !== 'failed'
  );
  if (mr && mr.status === 'completed') {
    return res.json({ ok: true, status: 'completed', claimCode: mr.claimCode, mintedLabel: mr.mintedLabel });
  }

  // Structural slot cap. Read the ledger once and reuse it for the append below.
  // The whole handler is synchronous, so the check + push are atomic on the
  // single-threaded event loop (no race between concurrent requests).
  const ledger = db.getSetting('basiliskMints', []) || [];
  if (ledger.length >= MINT_CAP) {
    return res.status(409).json({ error: 'mint_cap_reached', cap: MINT_CAP, minted: ledger.length });
  }

  const target = (player.basilisks || []).find(b => b.instanceId === instanceId && stageToTier(b.stage) === 3);
  if (!target) return res.status(400).json({ error: 'no_platinum' });

  if (!mr) {
    mr = db.createMintRequest({
      telegramId: player.id,
      platinumInstanceId: instanceId,
      mintRequestId: crypto.randomUUID(),
      status: 'pending',
    });
  }

  const claimCode = genClaimCode();
  const mintedLabel = stageLabel(target.stage);
  const now = Math.floor(Date.now() / 1000);

  // Consume the Platinum first (anti-double), then finalize the claim locally.
  db.updatePlayer(player.id, { basilisks: (player.basilisks || []).filter(b => b.instanceId !== instanceId) });
  db.updateMintRequest(mr.id, {
    status: 'completed',
    completedAt: now,
    claimCode,
    mintedLabel,
    mintedStage: target.stage,
  });

  // Append to the ledger (claim record + slot consumption) for admin visibility
  // + off-band delivery.
  ledger.push({
    telegramId: player.id,
    claimCode,
    mintedStage: target.stage,
    mintedLabel,
    mintRequestId: mr.mintRequestId,
    at: now,
  });
  db.setSetting('basiliskMints', ledger);

  res.json({ ok: true, status: 'completed', claimCode, mintedLabel, slotsLeft: Math.max(0, MINT_CAP - ledger.length) });
});

export default router;
