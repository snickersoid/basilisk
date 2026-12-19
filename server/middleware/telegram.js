import crypto from 'crypto';
import db from '../db.js';
import { ONBOARDING } from '../config.js';
import { captureReferral, parseRefId, recordRefClick } from '../referral.js';
import { flushPendingBasilisks } from '../routes/internal-events.js';

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const MAX_AUTH_AGE_SEC = 604800; // 7d

function validateInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  const authDate = parseInt(params.get('auth_date'), 10);
  if (!authDate || (Math.floor(Date.now() / 1000) - authDate) > MAX_AUTH_AGE_SEC) {
    return null;
  }

  params.delete('hash');
  const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (computed !== hash) return null;

  try {
    return { user: JSON.parse(params.get('user')), startParam: params.get('start_param') || '' };
  } catch {
    return null;
  }
}

// OWNER-PROMO 19.11.2026 (Олег): служебный вход автопилота маркетинга к ЕГО рекламным
// заданиям. Ключ хранится вне сервера (136, /root/work/xp/bsk_owner.key), здесь только sha256.
// Пускает ТОЛЬКО в /api/tasks: place / cancel / reprice / topup / my-ads / my-ads/delete
// и просмотр скринов (GET ad-proofs). Подтверждать скрины, выводить, трогать кошельки нельзя.
const OWNER_PROMO_ID = '<ADMIN_TG_ID>';
const OWNER_PROMO_SHA = '<HEX_REDACTED>';
const OWNER_PROMO_POST = /^\/(place|cancel|reprice|topup|my-ads\/delete)$/;   // NO-AI-DECIDE 20.11 (Олег): ИИ скрины не решает, Олег проверяет вручную в приложении
const OWNER_PROMO_GET = /^\/(my-ads|ad-proofs)$/;
function ownerPromo(req) {
  const k = req.headers['x-owner-promo-key'];
  if (!k) return null;
  if (req.baseUrl !== '/api/tasks') return false;
  const h = Buffer.from(crypto.createHash('sha256').update(String(k)).digest('hex'));
  const ok = h.length === OWNER_PROMO_SHA.length && crypto.timingSafeEqual(h, Buffer.from(OWNER_PROMO_SHA));
  if (!ok) return false;
  const p = req.path || '';
  if (req.method === 'POST' && OWNER_PROMO_POST.test(p)) return true;
  if (req.method === 'GET' && OWNER_PROMO_GET.test(p)) return true;
  return false;
}

export async function telegramAuth(req, res, next) {
  const promo = ownerPromo(req);
  if (promo === false) return res.status(403).json({ error: 'owner_promo_denied' });
  if (promo === true) {
    if (!db.getPlayer(OWNER_PROMO_ID)) return res.status(404).json({ error: 'player_not_found' });
    req.telegramId = OWNER_PROMO_ID;
    req.telegramUser = { id: OWNER_PROMO_ID };
    req.ownerPromo = true;
    console.log(`[owner-promo] ${req.method} ${req.baseUrl}${req.path}`);
    return next();
  }
  // Dev escape hatch: if no bot token configured, allow a header-provided id.
  if (!BOT_TOKEN) {
    req.telegramId = String(req.headers['x-dev-telegram-id'] || '0');
    req.telegramUser = { id: req.telegramId };
    return next();
  }

  const initData = req.headers['x-telegram-init-data'];
  if (!initData) return res.status(401).json({ error: 'Telegram authorization required' });

  const result = validateInitData(initData);
  if (!result) return res.status(403).json({ error: 'Invalid Telegram authorization' });

  req.telegramUser = result.user;
  req.telegramId = String(result.user.id);

  let player = db.getPlayer(req.telegramId);
  if (!player) {
    // Auto-onboard with free starter eggs + basilisks.
    player = db.createPlayer(req.telegramId, { username: result.user.username || '' });
    grantStarter(player);
  }
  // Link to referrer for anyone not yet attributed: new players via the startapp
  // deep-link, AND existing players who opened before their referral was set
  // (e.g. they already had an account, then clicked a friend's invite). Safe &
  // idempotent — captureReferral never overwrites an existing refBy, blocks
  // self-referral, and only credits the referrer on real in-game TON spend.
  const clickedRef = parseRefId(result.startParam);
  if (!player.refBy) {
    const linked = captureReferral(db.getPlayer(req.telegramId), result.startParam);
    // Came in via an invite link but wasn't attributed: self-click, or the
    // referrer isn't a player. Still log the click so it can be traced.
    if (!linked && clickedRef) {
      recordRefClick(req.telegramId, clickedRef,
        String(clickedRef) === req.telegramId ? 'self' : 'referrer_missing');
    }
  } else if (clickedRef && String(clickedRef) !== String(player.refBy)) {
    // Opened via someone's invite link, but this player was already attributed to
    // another referrer (or joined earlier). This is the "went through the link but
    // NOT counted as a referral" case — record it so we can track these people.
    recordRefClick(req.telegramId, clickedRef, 'already_referred');
  }
  if (player.banned) return res.status(403).json({ error: 'Account suspended' });

  // Deliver any Lega 1 returned from Crownville that was held because the player's
  // nests were full (or they had no record yet). Cheap no-op when nothing pending.
  flushPendingBasilisks(req.telegramId);

  next();
}

export function grantStarter(player) {
  const now = Math.floor(Date.now() / 1000);
  const basilisks = [];
  let nextId = player.nextInstanceId || 1;
  for (let i = 0; i < ONBOARDING.startBasilisks; i++) {
    basilisks.push({ instanceId: nextId++, stage: 1, createdAt: now });
  }
  db.updatePlayer(player.id, {
    eggs: ONBOARDING.startEggs,
    basilisks,
    nextInstanceId: nextId,
    nests: ONBOARDING.startNests,
    onboardedAt: now,
  });
}
