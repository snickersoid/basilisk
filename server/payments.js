// Telegram Stars (XTR) payments. Used for paid auto-merge (and a base to add
// more Stars products later, e.g. egg packs). Flow:
//   1. client asks server for an invoice link (createAutoMergeInvoice)
//   2. client opens it via Telegram.WebApp.openInvoice
//   3. Telegram sends pre_checkout_query -> bot answers ok
//   4. on success Telegram sends successful_payment -> bot calls the internal
//      fulfill endpoint -> applyStarsPayment credits the purchase (idempotent).
import db from './db.js';
import { autoProgress, autoMergeActive } from './economy.js';
import { autoMergePlan } from './config.js';
import { creditReferralFromStars } from './referral.js';

const BOT_TOKEN = process.env.BOT_TOKEN || '';

async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

// Payload travels through Telegram and comes back on successful_payment, so it
// must fully identify the purchase: "am:<days>:<telegramId>".
function encodeAutoMergePayload(days, telegramId) {
  return `am:${days}:${telegramId}`;
}
function parsePayload(payload) {
  const [kind, ...rest] = String(payload || '').split(':');
  return { kind, parts: rest };
}

export async function createAutoMergeInvoice(telegramId, days) {
  if (!BOT_TOKEN) return { error: 'payments_unavailable' };
  const plan = autoMergePlan(days);
  if (!plan || !plan.stars) return { error: 'bad_plan' };

  const r = await tg('createInvoiceLink', {
    title: `Авто-мердж · ${plan.days} дн.`,
    description: 'Автоматическое слияние готовых василисков при каждом заходе.',
    payload: encodeAutoMergePayload(plan.days, telegramId),
    provider_token: '',          // empty == Telegram Stars
    currency: 'XTR',
    prices: [{ label: `Авто-мердж ${plan.days}д`, amount: plan.stars }],
  });
  if (!r.ok) return { error: 'invoice_failed', detail: r.description };
  return { link: r.result };
}

// PAY-TON-STARS (Олег 20.11.2026): общий счёт Stars, возврат звёзд и обработчики других
// модулей (рынок яиц регистрирует 'mk') — без циклических импортов.
export async function createStarsInvoice({ title, description, payload, label, stars }) {
  if (!BOT_TOKEN) return { error: 'payments_unavailable' };
  const r = await tg('createInvoiceLink', {
    title: String(title).slice(0, 32), description: String(description).slice(0, 255), payload,
    provider_token: '',          // empty == Telegram Stars
    currency: 'XTR',
    prices: [{ label: String(label).slice(0, 32), amount: Math.max(1, Math.round(stars)) }],
  });
  if (!r.ok) return { error: 'invoice_failed', detail: r.description };
  return { link: r.result };
}
export function refundStars(userId, chargeId) {
  if (!BOT_TOKEN || !chargeId) return;
  tg('refundStarPayment', { user_id: Number(userId), telegram_payment_charge_id: chargeId })
    .then((r) => console.log(`[stars] возврат ${chargeId} пользователю ${userId}: ${r.ok ? 'ok' : r.description}`))
    .catch((e) => console.error('[stars] возврат не прошёл', chargeId, e.message));
}
const starsHandlers = {};
export function registerStarsHandler(kind, fn) { starsHandlers[kind] = fn; }

// Idempotent: a Telegram payment charge id is consumed at most once.
function chargeAlreadyApplied(chargeId) {
  if (!chargeId) return false;
  const seen = db.getSetting('starsCharges', []);
  return Array.isArray(seen) && seen.includes(chargeId);
}
function markCharge(chargeId) {
  if (!chargeId) return;
  const seen = db.getSetting('starsCharges', []);
  const arr = Array.isArray(seen) ? seen : [];
  arr.push(chargeId);
  // Keep the ledger bounded.
  db.setSetting('starsCharges', arr.slice(-5000));
}

export function applyStarsPayment({ userId, payload, chargeId }) {
  if (chargeAlreadyApplied(chargeId)) return { ok: true, duplicate: true };
  const { kind, parts } = parsePayload(payload);

  if (kind === 'am') {
    const days = Number(parts[0]);
    const payloadUid = String(parts[1] || '');
    const uid = String(userId);
    if (payloadUid && payloadUid !== uid) return { error: 'uid_mismatch' };
    const plan = autoMergePlan(days);
    if (!plan) return { error: 'bad_plan' };

    let player = db.getPlayer(uid);
    if (!player) return { error: 'player_not_found' };
    const now = Math.floor(Date.now() / 1000);
    const base = Math.max(now, player.autoMergeUntil || 0);
    const prog = autoProgress(player);
    // Buying (re)enables the autopilot — clear any manual pause.
    player = db.updatePlayer(prog.player.id, { autoMergeUntil: base + plan.days * 86400, autoPilotPaused: false, autoPilotPausedAt: 0 });
    markCharge(chargeId);
    // Referral: a Stars purchase pays the referrer in STARS (not converted to
    // TON) — Stars and TON are tracked as separate currencies (Oleg 2026-07-02).
    creditReferralFromStars(uid, plan.stars);
    return { ok: true, kind: 'am', days: plan.days, until: player.autoMergeUntil };
  }

  // PAY-TON-STARS: обработчики других модулей (mk — лот рынка яиц). Чек помечаем
  // использованным и при покупке, и при возврате звёзд — повтор от Telegram ничего не сделает.
  if (starsHandlers[kind]) {
    const r = starsHandlers[kind]({ userId: String(userId), parts, chargeId });
    if (r && r.ok) markCharge(chargeId);
    return r;
  }

  return { error: 'unknown_payload' };
}

export { autoMergeActive };
