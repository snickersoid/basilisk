import express from 'express';
import crypto from 'crypto';
import db from '../db.js';

// Player-facing cross-game account linking (Basilisk side). The player generates a one-time code
// here and enters it in Crownville → Settings → «Связать Basilisk». That two-sided flow proves the
// same person controls both accounts before we route Crownville fair eggs to this Basilisk account.
const router = express.Router();

const CODE_TTL = 15 * 60; // seconds
// Alphabet without confusable chars (no 0/O, 1/I) — codes are typed by hand in the other app.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genCode() {
  const buf = crypto.randomBytes(6);
  let s = '';
  for (let i = 0; i < 6; i++) s += ALPHABET[buf[i] % ALPHABET.length];
  return s;
}

// POST /api/link/code — issue a fresh one-time code for this player (invalidates any previous one).
router.post('/code', (req, res) => {
  const basiliskId = String(req.telegramId);
  const codes = db.getSetting('crownLinkCodes', {}) || {};
  const now = Math.floor(Date.now() / 1000);
  // Prune expired codes AND any prior code from this same player (one active code per player).
  for (const k of Object.keys(codes)) {
    if (!codes[k] || (codes[k].exp || 0) < now || String(codes[k].basiliskId) === basiliskId) delete codes[k];
  }
  let code = genCode();
  let guard = 0;
  while (codes[code] && guard++ < 20) code = genCode();
  codes[code] = { basiliskId, exp: now + CODE_TTL };
  db.setSetting('crownLinkCodes', codes);
  res.json({ ok: true, code, ttl: CODE_TTL });
});

// GET /api/link/status — is this Basilisk account linked from a Crownville account?
router.get('/status', (req, res) => {
  const basiliskId = String(req.telegramId);
  const rev = db.getSetting('crownLink', {}) || {};
  const link = rev[basiliskId] || null;
  res.json({ ok: true, linked: !!link, crownvilleId: link ? String(link.crownvilleId) : null });
});

export default router;
