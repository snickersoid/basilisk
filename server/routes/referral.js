import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import { referralInfo, recordPendingReferral, parseRefId } from '../referral.js';
import { applyStarsPayment } from '../payments.js';
import { recordAdComment } from '../events.js';

// Shared secret with Crownville (same value on both servers). Used to verify
// server-to-server calls without any user init-data.
const XGAME_SECRET = process.env.XGAME_SECRET || 'bskcrv-xgame-7f3a9c2d5e10';
const XGAME_REQUIRED_STAGE = 3; // Baby III

function xgameMaxStage(p) {
  const held = (p.basilisks || []).reduce((m, b) => Math.max(m, b.stage || 0), 0);
  return Math.max(Number(p.stats?.maxStageReached || 0), held);
}

const router = express.Router();

// Authenticated: a player's invite link + referral stats.
router.get('/', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  res.json({ referral: referralInfo(player) });
});

export default router;

// Internal (bot-only) router: record a pending referral from `/start ref_<id>`
// before the user has opened the mini app. Guarded by a shared secret.
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || '';
export const internalRouter = express.Router();
internalRouter.post('/referral/pending', (req, res) => {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const userId = String(req.body?.userId || '');
  const refId = parseRefId(req.body?.param);
  if (!userId || !refId) return res.status(400).json({ error: 'bad_request' });
  const ok = recordPendingReferral(userId, refId);
  res.json({ ok });
});

// Comment sighting from the bot (Oleg 2026-08-23): the bot, admin of a channel's
// discussion group, reports each commenter here so auto-verified comment ads can
// confirm the doer for real. Body: { chatId, userId, postId? }. Idempotent-ish
// (last-write-wins per chat+user), no reward here — only records the sighting.
internalRouter.post('/comment', (req, res) => {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const chatId = String(req.body?.chatId || '');
  const userId = String(req.body?.userId || '');
  if (!chatId || !userId) return res.status(400).json({ error: 'bad_request' });
  recordAdComment({ chatId, userId, postId: req.body?.postId });
  res.json({ ok: true });
});

// Fulfill a Telegram Stars payment (called by the bot on successful_payment).
internalRouter.post('/stars/fulfill', (req, res) => {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const result = applyStarsPayment({
    userId: req.body?.userId,
    payload: req.body?.payload,
    chargeId: req.body?.chargeId,
  });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

// Cross-game (Crownville-only) eligibility check: does this Telegram id have
// Baby III in Basilisk? Called server-to-server by Crownville so a player who
// earned free entry gets it no matter how they open Crownville (no fragile
// one-hour deep-link needed). HMAC-signed with the shared XGAME_SECRET.
internalRouter.get('/xgame-eligible', (req, res) => {
  const tgId = String(req.query.tgId || '');
  const ts = Number(req.query.ts || 0);
  const sig = String(req.query.sig || '');
  if (!/^\d+$/.test(tgId) || !ts) return res.status(400).json({ error: 'bad_request' });
  // Timestamp within 5 minutes (replay window) and valid HMAC.
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return res.status(403).json({ error: 'stale' });
  const good = crypto.createHmac('sha256', XGAME_SECRET).update(`elig.${tgId}.${ts}`).digest('hex').slice(0, 16);
  if (good !== sig) return res.status(403).json({ error: 'bad_sig' });
  const p = db.getPlayer(tgId);
  const ms = p ? xgameMaxStage(p) : 0;
  res.json({ eligible: ms >= XGAME_REQUIRED_STAGE, maxStage: ms });
});
