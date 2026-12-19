import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from '../db.js';
import { publicPlayer } from './farm.js';

// Daily repost reward (Oleg 2026-08-11): a player who reposts the game (to a story
// or anywhere) earns SHARE_REWARD_EGGS, at most once per calendar day. Telegram
// gives no callback confirming the repost landed, so — exactly like the simulated
// ad-tasks — we trust the share action and gate it to once/day per player. EGGS
// only, never TON.
const SHARE_REWARD_EGGS = 500;

// Share cards: the client renders a branded achievements image on <canvas> and
// uploads it here; we host it on a public URL so Telegram's shareToStory and
// t.me/share link previews can fetch it. Files are ephemeral (48h TTL) — they
// only need to live long enough to be posted.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(__dirname, 'share-cards');
fs.mkdirSync(DIR, { recursive: true });

const TTL_MS = 48 * 3600 * 1000;
const MAX_BYTES = 3 * 1024 * 1024;

function cleanup() {
  const now = Date.now();
  for (const f of fs.readdirSync(DIR)) {
    try { if (now - fs.statSync(path.join(DIR, f)).mtimeMs > TTL_MS) fs.unlinkSync(path.join(DIR, f)); } catch {}
  }
}

const router = express.Router();
const lastByPlayer = new Map(); // telegramId -> ts (simple per-player throttle)
// Oleg 2026-11-23: "500 яиц падает, а размещения в сторис не происходит". The
// reward used to fire the moment the share sheet opened. Now it is paid ONLY for
// a native shareMessage that Telegram confirmed as sent (client callback true),
// and only against a prepared message this server issued to this player (single
// use, 2h). Stories / t.me/share links give no confirmation → no reward.
const PREPARED_TTL_MS = 2 * 3600 * 1000;
const preparedByPlayer = new Map(); // telegramId -> Map(preparedId -> ts)
// Oleg 2026-11-28: "призыв в сторис не даёт 500 в сутки". Stories pay again, but
// only against a single-use story ticket issued with this player's uploaded card,
// and not sooner than STORY_MIN_MS after the upload (the story editor was opened).
const STORY_MIN_MS = 5000;

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_USERNAME = (process.env.BOT_USERNAME || 'BasiliskCrownvilleBot').replace(/^@/, '');

// Native Telegram share: pre-register an inline photo message (card + caption
// + "Play" button with the sharer's ref link). The client then calls
// WebApp.shareMessage(id) — the recipient sees a real photo message, not a URL.
async function prepareInlineMessage(telegramId, imgUrl, caption) {
  if (!BOT_TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/savePreparedInlineMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: Number(telegramId),
        allow_user_chats: true, allow_group_chats: true, allow_channel_chats: true, allow_bot_chats: false,
        result: {
          type: 'photo',
          id: crypto.randomBytes(8).toString('hex'),
          photo_url: imgUrl,
          thumbnail_url: imgUrl,
          ...(caption ? { caption } : {}),
          reply_markup: { inline_keyboard: [[{ text: '🐍 Play Basilisk', url: `https://t.me/${BOT_USERNAME}?start=ref_${telegramId}` }]] },
        },
      }),
    });
    const j = await r.json();
    return j.ok ? j.result.id : null;
  } catch { return null; }
}

router.post('/card', async (req, res) => {
  const id = req.telegramId;
  const now = Date.now();
  if (now - (lastByPlayer.get(id) || 0) < 3000) return res.status(429).json({ error: 'too_fast' });

  const m = String(req.body?.image || '').match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return res.status(400).json({ error: 'bad_image' });
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > MAX_BYTES) return res.status(400).json({ error: 'too_large' });

  lastByPlayer.set(id, now);
  cleanup();
  const name = crypto.randomBytes(10).toString('hex') + (m[1] === 'png' ? '.png' : '.jpg');
  fs.writeFileSync(path.join(DIR, name), buf);
  const base = `${req.protocol}://${req.get('host')}`;
  const url = `${base}/share/${name}`;

  const caption = String(req.body?.text || '').slice(0, 900);
  const preparedId = await prepareInlineMessage(id, url, caption);
  const storyTicket = 'st_' + crypto.randomBytes(12).toString('hex');
  const m2 = preparedByPlayer.get(id) || new Map();
  for (const [k, ts] of m2) if (now - ts > PREPARED_TTL_MS) m2.delete(k);
  if (preparedId) m2.set(preparedId, now);
  m2.set(storyTicket, now);
  preparedByPlayer.set(id, m2);

  res.json({
    ok: true,
    url,
    // Fallback wrapper page for clients without shareMessage: OG preview of
    // the card + redirect into the bot with the sharer's ref code.
    page: `${base}/s/${name}?r=${id}`,
    preparedId,
    storyTicket,
  });
});

// Grant the once-a-day repost reward. Idempotent within a UTC day: a second call
// the same day returns { ok:false, already:true } and pays nothing.
router.post('/reward', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const day = Math.floor(Date.now() / 86400000);
  if (player.lastShareRewardDay === day) {
    return res.json({ ok: false, already: true, reward: 0, player: publicPlayer(player) });
  }
  const pid = String(req.body?.preparedId || '');
  const issued = preparedByPlayer.get(req.telegramId);
  const ts = pid && issued?.get(pid);
  if (!ts || Date.now() - ts > PREPARED_TTL_MS) {
    return res.status(400).json({ error: 'share_not_confirmed' });
  }
  if (pid.startsWith('st_') && Date.now() - ts < STORY_MIN_MS) {
    return res.status(400).json({ error: 'share_not_confirmed' });
  }
  issued.delete(pid);
  const updated = db.updatePlayer(player.id, {
    eggs: Math.floor(player.eggs || 0) + SHARE_REWARD_EGGS,
    lastShareRewardDay: day,
  });
  console.log(`[share-reward] +${SHARE_REWARD_EGGS} eggs to ${player.id} (daily repost)`);
  res.json({ ok: true, reward: SHARE_REWARD_EGGS, player: publicPlayer(updated) });
});

// Public (unauthenticated) serving — Telegram's servers fetch these.
export const shareServeRouter = express.Router();
shareServeRouter.get('/:file', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^[0-9a-f]{20}\.(png|jpg)$/.test(file)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=172800');
  res.sendFile(path.join(DIR, file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
});

// Landing wrapper for chat shares: link previews (Telegram/Twitter/etc.) pull
// the card via OG tags, while a human tapping the link is bounced straight
// into the bot with the sharer's referral code.
const esc = (s) => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export const sharePageRouter = express.Router();
sharePageRouter.get('/:file', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^[0-9a-f]{20}\.(png|jpg)$/.test(file)) return res.status(404).end();
  if (!fs.existsSync(path.join(DIR, file))) return res.status(404).end();

  const ref = /^\d{1,15}$/.test(String(req.query.r || '')) ? String(req.query.r) : '';
  const botLink = `https://t.me/${BOT_USERNAME}${ref ? `?start=ref_${ref}` : ''}`;
  const img = `${req.protocol}://${req.get('host')}/share/${file}`;

  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(`<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Basilisk — TON farm</title>
<meta property="og:title" content="Basilisk 🐍 TON farm">
<meta property="og:description" content="Merge basilisks, farm eggs, earn TON. Join the event!">
<meta property="og:image" content="${esc(img)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${esc(img)}">
<meta http-equiv="refresh" content="0;url=${esc(botLink)}">
<style>body{margin:0;background:#11140f;color:#fff6da;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;gap:16px;padding:24px}img{max-width:320px;width:80%;border-radius:16px}a{color:#f3c64e;font-weight:700;font-size:18px}</style>
</head><body>
<img src="${esc(img)}" alt="Basilisk farm">
<a href="${esc(botLink)}">▶ Open Basilisk</a>
<script>location.replace(${JSON.stringify(botLink)})</script>
</body></html>`);
});

export default router;
