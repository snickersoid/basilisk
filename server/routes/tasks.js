import express from 'express';
import { gooberSpendable } from '../goober.js';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from '../db.js';
import { creditReferralFromTaskEarn } from '../referral.js';   // TAXI-REF
import { isScalesAd, scalesCost, scalesRewardBad, scalesPayDoer, scalesRefund, feeUnitOf, curLabel, adMoney } from '../ad-scales.js';   // ADS-SCALES
import { coinsPatch, toCrown, toCoins, adHave, adPatch, isFundAd } from '../coins.js';   // COINS-2212
import { ADS_SCALES } from '../config.js';   // ADS-SCALES
import { swOn, swAt, swState, eggAdsAutoCancelOn } from '../sw1212.js';   // PKG-1212
import { publicPlayer } from './farm.js';
import { verifyTask, parseChannelPost, getLinkedDiscussion, isBotAdminOfChat, partnerBotOf } from '../events.js';
import { notifyPlayer, broadcastAll, taskOpenMarkup } from '../notify.js';
import { postComplaintToChat, complaintWho, complaintEsc } from '../chat-feed.js';   // жалобы в чат (Олег 05.12)
import { SUB_STAY_DAYS, isSubTask } from '../sub-recheck.js';
import { buildIndex, priceHint, adReport } from '../ad-insights.js';   // ADX 26.11
import { isGoober, isCrownx, crownxFollowing, normXUser, gooberGuard, gooberAfterGrant, discordMember, vkMember, gooberAutoApprove } from '../goober.js';

const router = express.Router();

// ADX 26.11: индекс выполнений по всем игрокам, пересчёт не чаще раза в 5 минут.
let adxCache = { at: 0, idx: null };
function adxIndex() {
  if (Date.now() - adxCache.at > 300000) adxCache = { at: Date.now(), idx: buildIndex(db.listPlayers()) };
  return adxCache.idx;
}
router.get('/price-hint', (req, res) => {
  res.json(priceHint(db.listTasks(), adxIndex(),
    { type: String(req.query.type || ''), currency: String(req.query.currency || ''), price: Number(req.query.price) || 0 },
    Math.floor(Date.now() / 1000)));
});

// ── Manual-proof verification for unverifiable ads (Oleg 2026-08-23) ──────────
// like / comment / bot ("зайди в бота") completions can't be checked by the bot.
// Instead of the old simulated auto-pass, the DOER uploads a screenshot proof
// (a like/comment screenshot; for `bot` also their @username) and the ADVERTISER
// reviews the screenshots+usernames and approves each one manually — only then do
// the eggs (or TON) land on the doer's balance. Screenshots are stored as files
// on disk (ad-proofs/), the task record keeps only the small proof metadata.
// instagram/tiktok follow-ads (Oleg 2026-09-07): the bot can't check a follow on those
// platforms either, so they use the same screenshot-proof + advertiser-approval flow.
// youtube/youtube_like/youtube_comment (Oleg 2026-11-04): same screenshot-proof flow.
const MANUAL_PROOF_TYPES = ['like', 'comment', 'bot', 'instagram', 'tiktok', 'instagram_like', 'tiktok_like', 'youtube', 'youtube_like', 'youtube_comment', 'x', 'x_like', 'facebook', 'facebook_like', 'instagram_comment', 'tiktok_comment'];   // X-ADS 19.11, FB-ADS 20.11, IGTT-COMMENT 20.11
function isManualAd(task) {
  if (task && isGoober(task) && task.manualProof) return true;
  // A COMMENT ad the advertiser set to auto-verify (bot in the discussion group)
  // is NOT manual — it goes through the instant-claim path with a real check.
  return !!(task && task.adStatus && MANUAL_PROOF_TYPES.includes(task.type) && task.verifyMode !== 'auto');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROOF_DIR = path.join(__dirname, '..', 'ad-proofs');
fs.mkdirSync(PROOF_DIR, { recursive: true });
const PROOF_TTL_MS = 45 * 24 * 3600 * 1000;   // keep proofs ~45 days for review
const PROOF_MAX_BYTES = 3 * 1024 * 1024;      // decoded screenshot cap

function proofCleanup() {
  const now = Date.now();
  // Instruction screenshots of still-live contract tasks must outlive the 45-day TTL.
  const keep = new Set();
  try {
    for (const t of db.listTasks()) {
      if (!t.active || !Array.isArray(t.instrImages)) continue;
      for (const u of t.instrImages) keep.add(String(u).replace('/adproof/', ''));
    }
  } catch {}
  try {
    for (const f of fs.readdirSync(PROOF_DIR)) {
      if (keep.has(f)) continue;
      try { if (now - fs.statSync(path.join(PROOF_DIR, f)).mtimeMs > PROOF_TTL_MS) fs.unlinkSync(path.join(PROOF_DIR, f)); } catch {}
    }
  } catch {}
}

// This player's latest proof status on a manual ad: none|pending|approved|rejected.
function proofStatusFor(task, playerId) {
  if (!isManualAd(task)) return null;
  const mine = (task.proofs || []).filter(p => String(p.playerId) === String(playerId));
  if (!mine.length) return 'none';
  return mine[mine.length - 1].status || 'none';
}

// The doer's latest rejection details (reason + the advertiser's evidence screenshot,
// e.g. a referral-list screenshot), so the app can explain WHY it was not paid. Only
// returned while the last proof is still 'rejected' — clears once the doer resubmits.
function proofRejectFor(task, playerId) {
  if (!isManualAd(task)) return null;
  const mine = (task.proofs || []).filter(p => String(p.playerId) === String(playerId));
  const last = mine[mine.length - 1];
  if (!last || last.status !== 'rejected') return null;
  return { reason: last.rejectReason || '', image: last.rejectImage || null };
}

// ── Договорные задания (Contract tasks, Oleg 2026-08-23) ──────────────────────
// A free-form paid task: the advertiser writes WHAT to do, sets the pay (eggs or the
// internal TON balance) and how many people. A doer "takes" it — that reserves one
// prepaid slot (−1 held) and drops them into an in-app CHAT with the advertiser,
// where they can message and (if required) send a screenshot. The advertiser then
// APPROVES (pays the doer, the slot is consumed for good) or REJECTS. On a reject the
// doer may press «Суд» → the OWNER gets a notification and settles it by hand. Once
// the advertiser has paid (approved) the «Суд» button never shows.
//
// TON safety: like every other ad, the pay is the advertiser's OWN pre-escrowed
// internal balance moved to the doer's internal balance — NO payout-wallet spend, NO
// withdrawal, NO seed phrase is ever touched here (same model as /ad-proofs/decide).
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '<ADMIN_TG_ID>'); // «Суд» / admin signals → owner (Oleg)
const CONTRACT_MAX_MSG_LEN = 1000;    // characters per chat message
const CONTRACT_MAX_MESSAGES = 400;    // hard cap on a single thread
const CONTRACT_MAX_DESC = 2000;       // full task description
const CONTRACT_MAX_SPEC = 600;        // "что нужно для проверки" text
// Скрины-инструкция к заданию по заказу (Олег 2026-10-18): до 5 картинок от рекламодателя
// (можно с пометками-рисунком). Необязательно. Хранятся в ad-proofs/, пока задание живо.
const CONTRACT_MAX_INSTR = 5;
const CONTRACT_INSTR_MAX_BYTES = 1536 * 1024;
const CONTRACT_MAX_NOTE = 600;        // rework / complaint note
const CONTRACT_MAX_ANSWER = 200;      // auto-check correct answer (Oleg 2026-08-24)

// Submission lifecycle (Oleg 2026-08-24 «доделать поле Задание по заказу»):
//   taken      — doer took it; has `deadlineAt` hours to send a report
//   submitted  — doer sent the report; advertiser has `reviewDeadlineAt` (24h) to decide
//   rework     — advertiser asked to redo it («Доработать»); doer clock restarts
//   approved   — paid (terminal)
//   rejected   — advertiser rejected; doer may open «Суд» or complain
//   disputed   — «Суд» opened → owner settles by hand
//   abandoned  — doer dropped it («Отказаться»); slot re-opens
//   expired    — doer missed the deadline; not counted; slot re-opens
const CONTRACT_RESERVED = ['taken', 'submitted', 'rework', 'disputed', 'approved']; // hold a slot
const CONTRACT_WRITABLE = ['taken', 'submitted', 'rework', 'disputed', 'rejected']; // chat allowed
const CONTRACT_GONE = ['abandoned', 'expired'];   // treated as "never taken" → re-takeable

// Time budgets. The doer gets 1h–3d (advertiser-set) to report; the advertiser then
// gets 24h to decide or the completion auto-approves (Oleg: «не успел — засчитываем»).
const CONTRACT_MIN_HOURS = 1, CONTRACT_MAX_HOURS = 72, CONTRACT_DEFAULT_HOURS = 24;
const CONTRACT_REVIEW_HOURS = 24;
function clampContractHours(h) {
  return Math.min(CONTRACT_MAX_HOURS, Math.max(CONTRACT_MIN_HOURS, Math.floor(Number(h) || CONTRACT_DEFAULT_HOURS)));
}

// Egg-price floor for contract tasks so nobody spams users for pennies (Oleg 2026-08-24):
// base 50🥚 per completion, +50 if a screenshot is required, +50 if "new refs only".
// (50 base · 100 for one flag · 150 for both.) TON contracts keep the 0.01–1 caps.
const CONTRACT_MIN_EGGS_BASE = 50, CONTRACT_MIN_EGGS_STEP = 50;
function contractMinEggs(proofRequired, newRefsOnly) {
  return CONTRACT_MIN_EGGS_BASE + (proofRequired ? CONTRACT_MIN_EGGS_STEP : 0) + (newRefsOnly ? CONTRACT_MIN_EGGS_STEP : 0);
}

// Auto-check answer matching (Oleg 2026-08-24 «чекбокс автопроверка + поле для ответа»):
// case-insensitive, trimmed, inner whitespace collapsed — so «200»/« 200 » and
// «Синяя»/«синяя» match. Deliberately lenient (his example: «сколько стоит синяя
// машина» → «200»). No fuzzy match beyond that — the advertiser sets the exact answer.
function normalizeAnswer(s) {
  return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
}

// «Уже ходили по такой ссылке» (Oleg 2026-09-25): mark red + block a task whose link
// the player already went through in ANOTHER already-completed task. Links are
// normalized so cosmetic differences (protocol, case, @, t.me/ prefix, query/hash,
// trailing slash) don't let the same channel be farmed twice via two ad listings.
function normLink(link) {
  let s = String(link || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^https?:\/\//, '').replace(/^t\.me\//, '').replace(/^telegram\.me\//, '').replace(/^@/, '');
  s = s.split(/[?#]/)[0];        // drop query / hash
  s = s.replace(/\/+$/, '');     // drop trailing slashes
  return s;
}
// Scope: only user-placed ads (ad-taxi / manual / contract) participate in link-dedup.
// Seeded system/partner tasks (subscribe, crownville, retain…) may legitimately share a
// channel link across several tasks, so they must NOT block each other.
function isUserAd(t) {
  return !!(t && (t.createdBy || t.adStatus));
}
// Set of normalized links this player has ALREADY completed a USER AD for.
function doneLinkSet(player) {
  const set = new Set();
  for (const id of (player?.tasksDone || [])) {
    const t = db.data.partnerTasks[id];
    if (!isUserAd(t)) continue;
    const n = normLink(t?.link);
    if (n) set.add(n);
  }
  return set;
}
// True when the player already went through this ad's link via a DIFFERENT completed
// user ad (so this listing should show red and can't be taken). `set` optional (perf).
function linkAlreadyDone(player, task, set) {
  if (!isUserAd(task)) return false;
  const n = normLink(task?.link);
  if (!n) return false;
  if ((player?.tasksDone || []).includes(task.id)) return false;  // that's "done", not "link-done"
  return (set || doneLinkSet(player)).has(n);
}

// Anti-abuse. A doer who collects 3 advertiser complaints («отказ с жалобой») inside
// 24h is barred from the whole contract-task block. A task that collects too many doer
// complaints is auto-pulled and handed to the admins.
const DOER_COMPLAINT_BAN = 3;      // advertiser complaints in 24h → contract-ban the doer
const TASK_COMPLAINT_NOTIFY = 3;   // doer complaints on a task → ping the owner to review
const TASK_COMPLAINT_BLOCK = 5;    // doer complaints on a task → auto-deactivate + hand to admins

function isContractAd(task) {
  return !!(task && task.type === 'contract' && task.adStatus);
}
// How many prepaid slots are currently spoken for.
function contractReserved(task) {
  return (task.submissions || []).filter(s => CONTRACT_RESERVED.includes(s.status)).length;
}
// This player's most-recent submission on a contract (or null).
function mySubmission(task, playerId) {
  const mine = (task.submissions || []).filter(s => String(s.playerId) === String(playerId));
  return mine.length ? mine[mine.length - 1] : null;
}
// Visible reputation counter (Oleg: «сколько заданий принято и сколько отклонено»).
function contractRep(task) {
  const subs = task.submissions || [];
  return {
    approved: subs.filter(s => s.status === 'approved').length,
    rejected: subs.filter(s => s.status === 'rejected').length,
  };
}
// Advertiser complaints against a doer in the trailing 24h (→ contract-ban at 3).
function contractStrikeCount(player) {
  const cutoff = Math.floor(Date.now() / 1000) - 24 * 3600;
  return (player?.contractStrikes || []).filter(ts => Number(ts) >= cutoff).length;
}
function isContractBanned(player) {
  return !!player?.contractBanned || contractStrikeCount(player) >= DOER_COMPLAINT_BAN;
}

// RATING 28.11 (Олег: «рейтинг рекламодателей и исполнителей; кто не платит, на кого много
// жалоб / кто обманывает — красным»). Lifetime counters per PERSON across ALL user ads:
//   advertiser: paid (approved), refused (rejected), complaints (unique doers who complained
//               + «Суд» disputes) over his contract submissions and screenshot proofs;
//   doer:       accepted, rejected, cheats («отказ с жалобой» from advertisers).
// Display-only: nothing is blocked or charged by this. Cached 60s (one pass over tasks).
const RATING_TTL_MS = 60 * 1000;
const ADV_RED_COMPLAINTS = 3;   // ≥3 doers complained about this advertiser → red
const DOER_RED_CHEATS = 2;      // ≥2 advertisers' «отказ с жалобой» → red
const RATING_MIN_DECIDED = 5;   // ratio rule only after enough decisions
const RATING_COMPLAINT_SHARE = 20; // complaints count only if ≥1 per 20 paid (5%) — big honest players stay green
let ratingCache = { at: 0, adv: new Map(), doer: new Map() };
function bump(map, id, key) {
  if (!id) return;
  const r = map.get(id) || {};
  r[key] = (r[key] || 0) + 1;
  map.set(id, r);
}
function getRatings() {
  if (Date.now() - ratingCache.at < RATING_TTL_MS) return ratingCache;
  const adv = new Map(), doer = new Map();
  for (const t of db.listTasks()) {
    if (!isUserAd(t)) continue;
    const a = String(t.createdBy || '');
    const complainers = new Set((t.complaints || []).map(c => String(c.playerId)));
    for (const s of t.submissions || []) {
      const d = String(s.playerId || '');
      if (s.status === 'approved') { bump(adv, a, 'paid'); bump(doer, d, 'accepted'); }
      else if (s.status === 'rejected') { bump(adv, a, 'refused'); bump(doer, d, 'rejected'); }
      if (s.status === 'disputed') complainers.add(d);
      if (s.withComplaint) bump(doer, d, 'cheats');
    }
    for (const p of t.proofs || []) {
      const d = String(p.playerId || '');
      if (p.status === 'approved') { bump(adv, a, 'paid'); bump(doer, d, 'accepted'); }
      else if (p.status === 'rejected') { bump(adv, a, 'refused'); bump(doer, d, 'rejected'); }
    }
    if (a && complainers.size) {
      const r = adv.get(a) || {};
      r.complaints = (r.complaints || 0) + complainers.size;
      adv.set(a, r);
    }
  }
  ratingCache = { at: Date.now(), adv, doer };
  return ratingCache;
}
const ADV_NEVER_RED = new Set(['<ADMIN_TG_ID>', '983862654']); // Алексей (владелец, Олег 28.11.2026); Света @Sveta_ring — жалобы от «не новых рефералов» при условии «только новые» (Олег, 04.12.2026)
function advRating(advertiserId) {
  const r = getRatings().adv.get(String(advertiserId || '')) || {};
  const paid = r.paid || 0, refused = r.refused || 0, complaints = r.complaints || 0;
  // Red = «не платит»: many complaints, or refuses most of what he reviews.
  const red = !ADV_NEVER_RED.has(String(advertiserId || '')) && (
    (complaints >= ADV_RED_COMPLAINTS && complaints * RATING_COMPLAINT_SHARE >= paid)
    || (paid + refused >= RATING_MIN_DECIDED && refused > paid));
  return { paid, refused, complaints, red };
}
function doerRating(playerId) {
  const r = getRatings().doer.get(String(playerId || '')) || {};
  const accepted = r.accepted || 0, rejected = r.rejected || 0, cheats = r.cheats || 0;
  const p = db.getPlayer(playerId);
  // Red = «обманывает»: banned, repeated advertiser complaints, or mostly rejected work.
  const red = !!p?.contractBanned || (cheats >= DOER_RED_CHEATS && cheats * RATING_COMPLAINT_SHARE >= accepted)
    || (accepted + rejected >= RATING_MIN_DECIDED && rejected > accepted * 2);
  return { accepted, rejected, cheats, red };
}
// Self-cleaning proofs (Oleg: «чтоб старые скрины не хранил»): drop a submission's
// screenshot files and null their urls. Returns a NEW messages array (safe to reassign
// on a copied submission). Called on approve/expire — the review is over, keep no image.
function deleteSubmissionImages(sub) {
  if (!sub || !Array.isArray(sub.messages)) return;
  sub.messages = sub.messages.map(m => {
    if (!m || !m.url) return m;
    const f = String(m.url).replace('/adproof/', '');
    if (/^[0-9a-f]{24}\.(png|jpg)$/.test(f)) { try { fs.unlinkSync(path.join(PROOF_DIR, f)); } catch {} }
    return { ...m, url: null, imgCleared: true };
  });
}
// Save a base64 dataURL screenshot to ad-proofs/ → { url } or { error }.
function saveProofImage(rawImg) {
  const m = String(rawImg || '').match(/^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return { error: 'bad_image' };
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > PROOF_MAX_BYTES) return { error: 'too_large' };
  proofCleanup();
  const ext = m[1] === 'png' ? 'png' : 'jpg';
  const fname = crypto.randomBytes(12).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(PROOF_DIR, fname), buf);
  return { url: '/adproof/' + fname };
}
// Validate the advertiser's instruction screenshots (dataURLs) → { list } or { error }.
// Nothing is written here — files are saved only after the escrow is charged.
function parseInstrImages(raw) {
  if (raw == null) return { list: [] };
  if (!Array.isArray(raw) || raw.length > CONTRACT_MAX_INSTR) return { error: 'bad_instr_images' };
  const list = [];
  for (const img of raw) {
    const m = String(img || '').match(/^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return { error: 'bad_instr_images' };
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > CONTRACT_INSTR_MAX_BYTES) return { error: 'instr_image_too_large' };
    list.push({ ext: m[1] === 'png' ? 'png' : 'jpg', buf });
  }
  return { list };
}
function saveInstrImages(list) {
  const urls = [];
  for (const { ext, buf } of list) {
    const fname = crypto.randomBytes(12).toString('hex') + '.' + ext;
    try { fs.writeFileSync(path.join(PROOF_DIR, fname), buf); urls.push('/adproof/' + fname); } catch {}
  }
  return urls;
}
function subSummary(sub) {
  if (!sub) return null;
  return {
    id: sub.id,
    status: sub.status,
    messages: (sub.messages || []).length,
    deadlineAt: sub.deadlineAt || null,           // doer must report by (taken/rework)
    reviewDeadlineAt: sub.reviewDeadlineAt || null, // advertiser must decide by (submitted)
    reworkNote: sub.reworkNote || null,
    hasProof: (sub.messages || []).some(m => m.from === 'doer' && m.url),
    complained: !!sub.complained,
  };
}

// ── User-placed ads ("Рекламное такси") ──────────────────────────────────────
// A player pays EGGS up-front to place an ad-task (subscribe to my channel / like
// my post). It goes to admin MODERATION (active:false, adStatus:'pending'); once
// approved it becomes a normal task everyone can complete for eggs, funded by the
// advertiser's up-front payment. Verification uses the simulated path (bot can't
// check likes / random channels) — types map to 'join'/'like' in verifyTask.
// Owner/Oleg list #2, built 2026-08-04: pay = eggs, moderation = admin.
// join=subscribe channel, like=like post, retain=stay on channel, comment=comment.
// All go through the simulated verification (bot can't verify these). Owner/Oleg 2026-08-06.
// bot = "Зайди в Бота" — a link into a Telegram bot/game (Oleg 2026-08-08); like the
// other social actions the bot can't verify it, so it uses the simulated check path.
// Telegram actions + off-Telegram follow ads (Oleg 2026-09-07: «то же самое для
// Instagram и ТикТок»). instagram/tiktok = "follow my profile", verified by screenshot.
// instagram_like/tiktok_like = "поставь лайк" on those platforms (Oleg 2026-09-07 voice:
// «под разделы лайки в TikTok и лайки в Instagram»). Same screenshot-proof flow as follows.
// YouTube (Oleg 2026-11-04): подписка / лайк / комментарий на YouTube, тоже по скриншоту.
const AD_TYPES = ['partner_bot', 'join', 'like', 'retain', 'comment', 'bot', 'instagram', 'tiktok', 'instagram_like', 'tiktok_like', 'youtube', 'youtube_like', 'youtube_comment', 'x', 'x_like', 'facebook', 'facebook_like', 'instagram_comment', 'tiktok_comment'];   // X-ADS 19.11, FB-ADS 20.11, IGTT-COMMENT 20.11
// Egg pricing has a MIN only — no upper cap (Oleg 2026-08-16: advertiser may set any
// egg price/budget "сколько желает"). The advertiser can only escrow eggs they own, so
// the balance check below is the natural ceiling (no TON-wallet movement). TON per-action
// stays capped (0.01–1) — Oleg's request was about eggs, and TON is kept conservative.
const AD_MIN_REWARD = 5;                             // EGGS per completion (no max)
const AD_MIN_TON = 0.1, AD_MAX_TON = 1000;           // CROWN per completion (Oleg 2026-10-02: min 5 CROWN for any ad; was 0.01; 2026-10-22 max 10→1000; 2026-11-26 min 5→0.1)
const AD_LIST_MIN_TON = AD_MIN_TON;                  // Oleg 2026-10-04: sub-5 CROWN ads are hidden + auto-cancelled (cancelSubMinCrownAds)
const AD_MIN_COUNT = 1;                              // number of completions (no max — Oleg 2026-08-16; min 1 — Oleg 2026-10-31)
// PROMO-EGGS 19.11.2026 (Олег): рекламный баланс Олега — только для заданий служебного входа.
const PROMO_GRANT_ID = '20261119', PROMO_GRANT_AMOUNT = 1000000;
function adEggField(task) { return task && task.promoFunded ? 'promoEggs' : 'eggs'; }
function ensurePromoGrant() {
  const key = 'promoGrant_' + PROMO_GRANT_ID;
  if (!PROMO_GRANT_AMOUNT || db.getSetting(key, null)) return;
  const p = db.getPlayer(OWNER_ID);
  if (!p) return;
  db.setSetting(key, { at: Math.floor(Date.now() / 1000), amount: PROMO_GRANT_AMOUNT, before: p.promoEggs || 0 });
  db.updatePlayer(p.id, { promoEggs: (p.promoEggs || 0) + PROMO_GRANT_AMOUNT });
  console.log(`[promo-eggs] grant ${PROMO_GRANT_ID}: +${PROMO_GRANT_AMOUNT} → ${(p.promoEggs || 0) + PROMO_GRANT_AMOUNT}`);
}
const AD_MAX_OPEN_OWNER = 100;                        // OWNER-PROMO 19.11.2026: Олегу до 100 открытых заданий
const AD_MAX_OPEN_PER_USER = 6;                      // pending+approved ads a user may hold at once (Oleg 2026-09-16: raised 3→6)
const AD_TITLES = { partner_bot: 'Запусти бота', join: 'Подписка на канал', like: 'Лайк на пост', retain: 'Остаться на канале', comment: 'Комментарий к посту', bot: 'Зайди в бота и зайди в приложение', instagram: 'Подписка в Instagram', tiktok: 'Подписка в TikTok', instagram_like: 'Лайк в Instagram', tiktok_like: 'Лайк в TikTok', youtube: 'Подписка на YouTube', youtube_like: 'Лайк на YouTube', youtube_comment: 'Комментарий на YouTube', x: 'Подписка в X', x_like: 'Лайк в X', facebook: 'Подписка в Facebook', facebook_like: 'Лайк в Facebook', instagram_comment: 'Комментарий в Instagram', tiktok_comment: 'Комментарий в TikTok', contract: 'Договорное задание' };

// Off-Telegram follow ads must point at the matching platform's profile (Oleg 2026-09-07).
// Keeps the same anti-scam spirit as the t.me-only rule — no arbitrary external landing pages.
const SOCIAL_LINK = {
  instagram: /^https:\/\/(?:www\.)?instagram\.com\/\S+/i,
  tiktok: /^https:\/\/(?:www\.|vm\.|vt\.)?tiktok\.com\/\S+/i,
  // Like ads point at a specific post/video but share the same domain rules.
  instagram_like: /^https:\/\/(?:www\.)?instagram\.com\/\S+/i,
  tiktok_like: /^https:\/\/(?:www\.|vm\.|vt\.)?tiktok\.com\/\S+/i,
  instagram_comment: /^https:\/\/(?:www\.)?instagram\.com\/\S+/i,          // IGTT-COMMENT 20.11
  tiktok_comment: /^https:\/\/(?:www\.|vm\.|vt\.)?tiktok\.com\/\S+/i,   // IGTT-COMMENT 20.11
  youtube: /^https:\/\/(?:(?:www\.|m\.)?youtube\.com|youtu\.be)\/\S+/i,
  youtube_like: /^https:\/\/(?:(?:www\.|m\.)?youtube\.com|youtu\.be)\/\S+/i,
  youtube_comment: /^https:\/\/(?:(?:www\.|m\.)?youtube\.com|youtu\.be)\/\S+/i,
  x: /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/\S+/i,        // X-ADS 19.11: профиль
  x_like: /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/\S+/i,   // X-ADS 19.11: пост
  facebook: /^https:\/\/(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.com|fb\.watch)\/\S+/i,        // FB-ADS 20.11: страница
  facebook_like: /^https:\/\/(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.com|fb\.watch)\/\S+/i,   // FB-ADS 20.11: пост/Reels
};

// Auto-approve (Oleg 2026-08-23): user ads publish AUTOMATICALLY without admin
// moderation, so the owner no longer has to visit the admin panel. The ONLY thing
// blocked is ads that point at a Telegram BOT — only channel/chat links are allowed.
// A bot username always ends in "bot"; a deep-link with a start* query opens a bot /
// mini-app. Invite links (t.me/+hash, t.me/joinchat/…) are private chats, not bots.
function isBotLink(link) {
  const m = String(link || '').match(/^https?:\/\/t\.me\/(?:s\/)?([^/?#]+)([^#]*)$/i);
  if (!m) return false;
  const user = m[1];
  const rest = m[2] || '';
  if (/[?&]start(app|group|channel)?=/i.test(rest)) return true; // bot / mini-app deep-link
  if (user.startsWith('+') || /^joinchat$/i.test(user)) return false; // private chat invite
  return /bot$/i.test(user); // bot usernames always end in "bot"
}

// A direct image URL (…/pic.jpg, .png, .gif, .webp …). Oleg 2026-09-05: advertisers may
// put an image link in the ad — the client shows it as a thumbnail in the task list
// («если ссылка содержит картинку — показывать её»). Allowed ALONGSIDE t.me links: an
// image is just a picture, not a clickable casino/scam landing page, so it doesn't
// re-open the external-link scam hole the t.me-only rule closed.
function isImageUrl(u) {
  return /^https?:\/\/\S+\.(png|jpe?g|gif|webp|bmp|svg)(\?[^\s#]*)?(#\S*)?$/i.test(String(u || '').trim());
}

// ton.app catalogue pages (Oleg 2026-10-18: «ссылки такого типа принимай в рекламу»,
// e.g. https://ton.app/games/crown-miner?id=5972). Whitelisted domain only — the general
// external-link ban stays. Membership can't be bot-checked, so these go through manual
// proof (contract / like / comment in 'manual' mode), not join/retain.
function isTonAppLink(u) {
  return /^https:\/\/(?:www\.)?ton\.app\/\S+/i.test(String(u || '').trim());
}

// ATF ban lifted (owner/Oleg 2026-09-27): ATF ads are allowed again.

// Big auto-published ads still broadcast once to all players (same thresholds as the
// old admin-moderation path). Kept local to avoid coupling to the admin route module.
// Олег 20.11.2026: рассылка яичного объявления — бюджет от 100000🥚 И плата от 500🥚 за действие
// (было 10000🥚 бюджета, плата любая).
const AD_BROADCAST_MIN_EGGS = 100000, AD_BROADCAST_MIN_REWARD_EGGS = 500, AD_BROADCAST_MIN_TONS = 10;

// Paid-entry guard (Oleg 2026-09-28, жалоба @Not_Happy_Meal): an ad that makes the doer
// PAY (e.g. «верификация кошелька за 0.05 тона») must pay back at least that much —
// otherwise the advertiser farms referrals at the doer's expense. We read the largest
// "N TON" figure from the brief (only when a pay/verify/deposit word is present) and
// compare it to the reward's TON value: CROWN via the live `crownRate`, eggs at the egg
// floor price (conservative). Returns { needTon, rewardTon } when underpaid, else null.
const PAID_ENTRY_WORD_RE = /(?:оплат|заплат|плат[иа]|верифик|вериф|депозит|пополн|внес|купи|покуп|стоит|pay|deposit|verif|buy|fee)/i;
const PAID_ENTRY_TON_RE = /(\d+(?:[.,]\d+)?)\s*(?:ton\b|тон)/gi;
const PAID_ENTRY_EGG_TON = 0.00005;  // = MARKET.floorMin (TON/egg)
function paidEntryShortfall({ title, desc, proofSpec }, currency, reward) {
  const text = [title, desc, proofSpec].filter(Boolean).join('\n');
  if (!PAID_ENTRY_WORD_RE.test(text)) return null;
  let needTon = 0;
  for (const m of text.matchAll(PAID_ENTRY_TON_RE)) needTon = Math.max(needTon, Number(m[1].replace(',', '.')) || 0);
  if (!(needTon > 0)) return null;
  const rate = Number(db.getSetting('crownRate', 0)) || 0;   // CROWN per 1 TON
  if (currency === 'scales') { currency = 'tons'; reward = reward / 100; }   // COINS-2212: монетки → CROWN
  if (currency === 'tons' && !(rate > 0)) return null;        // rate unknown → can't judge
  const rewardTon = currency === 'tons' ? reward / rate : reward * PAID_ENTRY_EGG_TON;
  if (rewardTon + 1e-9 >= needTon) return null;
  const minReward = currency === 'tons' ? Math.ceil(needTon * rate * 100) / 100 : Math.ceil(needTon / PAID_ENTRY_EGG_TON);
  return { needTon, rewardTon: +rewardTon.toFixed(4), minReward };
}
function adQualifiesForBroadcast(t) {
  // Oleg 2026-09-28: ЛЮБОЕ объявление за CROWN (rewardCurrency==='tons') рассылается в бота,
  // не важно за какую сумму — порога больше нет. Порог остаётся только для яичных объявлений.
  if (t.rewardCurrency === 'tons' || t.rewardCurrency === 'scales') return true;   // ADS-SCALES: как CROWN — всегда
  return (t.escrowEggs || 0) >= AD_BROADCAST_MIN_EGGS && (t.rewardEggs || 0) >= AD_BROADCAST_MIN_REWARD_EGGS;
}
function adBroadcastText(t) {
  const isTon = t.rewardCurrency === 'tons';
  const isScl = t.rewardCurrency === 'scales';   // ADS-SCALES
  const sym = isTon ? 'CROWN' : isScl ? 'CROWN' : '🥚';
  const rew = isTon ? (t.rewardTons || 0) : isScl ? toCrown(t.rewardScales) : (t.rewardEggs || 0);
  return [
    `📢 <b>Новое рекламное задание в «Василисках»!</b>`,
    ``,
    `«${t.title}» — платит <b>+${rew} ${sym}</b> за выполнение.`,
    `Жми «Открыть задание» ниже и забери награду, пока бюджет не разобрали.`,
  ].join('\n');
}

function publicAd(t) {
  return {
    id: t.id,
    type: t.type,
    title: t.title,
    link: t.link || null,
    rewardCurrency: t.rewardCurrency || 'eggs',
    rewardEggs: t.rewardEggs ?? null,
    rewardTons: t.rewardTons ?? null,
    rewardScales: t.rewardScales ?? null,   // ADS-SCALES
    ...adMoney(t),   // COINS-2212
    status: t.adStatus,                       // pending | approved | rejected | done
    budgetTotal: t.budgetTotal ?? null,
    budgetLeft: t.budgetLeft ?? null,
    escrowEggs: t.escrowEggs ?? null,
    escrowTons: t.escrowTons ?? null,
    escrowScales: t.escrowScales ?? null,   // ADS-SCALES: бюджет, сбор и что из них осталось/ушло
    feeScales: t.feeScales ?? null,
    ...(t.rewardCurrency === 'scales' ? { scalesLeft: t.scalesLeft || 0, feeLeft: t.feeLeft || 0, feeToRef: t.feeToRef || 0, feeBurned: t.feeBurned || 0, paidScales: t.paidScales || 0 } : {}),
    createdBy: t.createdBy ?? null,
    createdAt: t.createdAt ?? null,
  };
}

// Public-facing task shape. `metric`/`threshold` let the client show progress
// for Crownville tasks ("townhall 3/5"); `requirement` is a short hint string.
// LINK-CLEAN 27.11: ссылка = первое слово; приклеенный после пробела текст отбрасываем.
function cleanAdLink(link) {
  const s = String(link || '').trim();
  return s ? s.split(/\s+/)[0] : '';
}

function publicTask(t, done, proofStatus, playerId, linkSet) {
  const contract = isContractAd(t);
  const rawSub = contract ? mySubmission(t, playerId) : null;
  // An abandoned/expired submission holds no slot and is treated as "never taken" —
  // the doer sees «Взять задание» again and may re-take.
  const sub = rawSub && CONTRACT_GONE.includes(rawSub.status) ? null : rawSub;
  return {
    id: t.id,
    type: t.type,
    metric: t.metric || null,
    threshold: t.threshold ?? null,
    title: t.title,
    rewardCurrency: t.rewardCurrency || 'eggs',
    rewardEggs: t.rewardEggs ?? null,
    rewardTons: t.rewardTons ?? null,
    rewardScales: t.rewardScales ?? null,   // ADS-SCALES
    ...adMoney(t),   // COINS-2212
    link: cleanAdLink(t.link) || null,
    // Manual-proof ads (like/comment/bot): the client shows a screenshot-upload
    // flow instead of instant "check", and surfaces the advertiser-review status.
    manual: isManualAd(t),
    needsUsername: t.type === 'bot' || (isGoober(t) && !!t.manualProof),
    noImage: t.type === 'crownx_follow' || undefined,
    proofStatus: proofStatus || null,
    // On a rejected proof: the advertiser's reason + optional evidence screenshot.
    proofReject: proofStatus === 'rejected' ? proofRejectFor(t, playerId) : undefined,
    // Договорное задание по заказу: free-text brief + in-app chat with the advertiser.
    contract,
    desc: contract ? (t.desc || '') : undefined,
    proofSpec: contract ? (t.proofSpec || '') : undefined,
    instrImages: contract && Array.isArray(t.instrImages) && t.instrImages.length ? t.instrImages : undefined,
    proofRequired: contract ? !!t.proofRequired : undefined,
    newRefsOnly: contract ? !!t.newRefsOnly : undefined,
    // Auto-check: doer types the advertiser's answer for instant credit. Expose the FLAG
    // only — never the answer itself (that would let anyone read it off the task list).
    autoCheck: contract ? !!t.autoCheck : undefined,
    deadlineHours: contract ? (t.deadlineHours || CONTRACT_DEFAULT_HOURS) : undefined,
    rep: contract ? contractRep(t) : undefined,
    // RATING 28.11: advertiser's lifetime rating across all his ads (red = не платит / жалобы).
    advRating: isUserAd(t) && t.createdBy ? advRating(t.createdBy) : undefined,
    banned: contract ? isContractBanned(db.getPlayer(playerId)) : undefined,
    mine: contract ? String(t.createdBy || '') === String(playerId) : undefined,
    mySub: subSummary(sub),
    // Красным + без кнопки «взять»: игрок уже ходил по такой же ссылке в другом
    // выполненном задании (Олег 2026-09-25).
    linkDone: !done && linkAlreadyDone(db.getPlayer(playerId), t, linkSet),
    // Подписка: нужно оставаться на канале SUB_STAY_DAYS дней (Олег 2026-10-28).
    stayDays: isSubTask(t) ? SUB_STAY_DAYS : undefined,
    done,
  };
}

// Catalog of active tasks + this player's completion state.
// Ordering (Oleg 2026-08-10): TON-paid ("GRAM") ads first, then higher reward first.
// Also hide sub-min TON ads (the old "+0 TON" listings) — min visible price is 0.01 TON;
// an ad priced exactly 0.01 TON stays.
router.get('/', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  const done = new Set(player?.tasksDone || []);
  const linkSet = doneLinkSet(player);   // links this player already went through
  const tasks = db.listTasks()
    .filter(t => t.active !== false)
    .filter(t => !(t.rewardCurrency === 'tons' && (Number(t.rewardTons) || 0) < AD_LIST_MIN_TON))
    .sort((a, b) => {
      const rk = x => (x.rewardCurrency === 'tons' || x.rewardCurrency === 'scales') ? 2 : 0;   // COINS-2212: всё за CROWN вместе, потом яйца
      const aTon = rk(a), bTon = rk(b);
      if (aTon !== bTon) return bTon - aTon;                       // GRAM/TON ads first
      const rv = (x, k) => k === 2 ? (isScalesAd(x) ? toCrown(x.rewardScales) : Number(x.rewardTons) || 0) : (Number(x.rewardEggs) || 0);
      const ar = rv(a, aTon);
      const br = rv(b, bTon);
      return br - ar;                                              // then higher reward first
    })
    .map(t => publicTask(t, done.has(t.id), proofStatusFor(t, req.telegramId), req.telegramId, linkSet));
  res.json({ tasks });
});

// Claim a task. EVERY type is verified server-side (no trust-on-click):
//   subscribe        → Telegram chat/channel membership
//   basilisk_deposit → deposited TON into the event
//   crownville       → main-game action snapshot (postback + pull fallback)
// Rewards are EGGS only (never TON) per anti-abuse rule. One-time per task.
// PARTNER-BOT 26.11.2026: игрок открыл ссылку задания partner_bot — запоминаем ПЕРВЫЙ момент,
// /start у партнёрского бота засчитывается только не раньше него.
router.post('/open', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || task.type !== 'partner_bot') return res.json({ ok: true });
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const opened = player.taskOpenedAt || {};
  if (!opened[taskId] && !(player.tasksDone || []).includes(taskId)) {
    db.updatePlayer(player.id, { taskOpenedAt: { ...opened, [taskId]: Math.floor(Date.now() / 1000) } });
  }
  res.json({ ok: true });
});

router.post('/claim', async (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || task.active === false) return res.status(400).json({ error: 'task_unavailable' });
  // like/comment/bot user-ads are NOT auto-verified — they require a screenshot
  // proof + advertiser approval (see /submit-proof). Block the instant-claim path
  // so nobody can bypass the manual review (Oleg 2026-08-23).
  if (isManualAd(task)) return res.status(400).json({ error: 'use_proof_flow' });
  // Договорные задания go through the take → chat → advertiser-approve flow, not /claim.
  if (isContractAd(task)) return res.status(400).json({ error: 'use_contract_flow' });

  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  if ((player.tasksDone || []).includes(taskId)) return res.status(400).json({ error: 'already_claimed' });
  // Уже ходил по такой же ссылке в другом задании — не даём брать (Олег 2026-09-25).
  if (linkAlreadyDone(player, task)) return res.status(400).json({ error: 'link_already_done' });
  // A user-placed ad can't be claimed by its own author.
  if (task.createdBy && String(task.createdBy) === String(req.telegramId)) {
    return res.status(400).json({ error: 'own_ad' });
  }
  // User-ad out of pre-paid budget = unavailable (also deactivated on last claim).
  if (task.adStatus && (task.budgetLeft ?? 0) <= 0) {
    return res.status(400).json({ error: 'task_unavailable' });
  }
  if (isGoober(task)) { const g = gooberGuard(player, task); if (!g.ok) return res.status(400).json({ error: g.error }); }

  const result = await verifyTask(task, player);
  if (!result.ok) {
    return res.status(400).json({
      error: result.error || 'not_verified',
      progress: result.progress,
      need: result.need,
      metric: result.metric,
      detail: result.detail,
    });
  }

  player = db.getPlayer(req.telegramId) || player;
  // ESCROW-FIX: пока шла проверка (await), объявление могли отменить или выбрать до конца — платим только из
  // живого эскроу. Запись сменилась — ниже сохранилась бы устаревшая копия (оживала отменённая, терялось списание слота).
  if (task.adStatus) {
    const ft = db.data.partnerTasks[taskId];
    if (!ft || ft.active === false || !EF_OPEN.includes(ft.adStatus) || (ft.budgetLeft ?? 0) <= 0) return res.status(400).json({ error: 'task_unavailable' });
    if (ft !== task) return res.status(409).json({ error: 'try_again' });
  }
  if ((player.tasksDone || []).includes(taskId)) return res.status(400).json({ error: 'already_claimed' });
  if (isGoober(task)) { const g = gooberGuard(player, task); if (!g.ok) return res.status(400).json({ error: g.error }); }
  const rewardIsTon = task.rewardCurrency === 'tons';
  const rewardIsScl = isScalesAd(task);   // ADS-SCALES
  let sclPaid = 0;
  if (rewardIsScl && task.adStatus) {
    // свежая запись после await verifyTask: объявление могли отменить или выбрать до конца
    const ft = db.data.partnerTasks[taskId];
    if (!ft || ft.active === false || ft.adStatus !== 'approved' || (ft.budgetLeft ?? 0) <= 0) return res.status(400).json({ error: 'task_unavailable' });
    const pr = scalesPayDoer(taskId, player.id);   // исполнителю награда, эскроу и сбор вниз, доля пригласившему
    if (!pr.ok) return res.status(400).json({ error: 'task_unavailable' });
    sclPaid = pr.reward;
  }
  const rewardAmt = rewardIsTon ? (task.rewardTons || 0) : rewardIsScl ? (sclPaid || Math.floor(task.rewardScales || 0)) : (task.rewardEggs || 0);
  player = db.updatePlayer(player.id, {
    ...(rewardIsTon
      ? { crown: +((player.crown || 0) + rewardAmt).toFixed(2) }   // CROWN-native ad-taxi (Олег 2026-09-24): reward paid in real CROWN
      : rewardIsScl ? coinsPatch(db.getPlayer(player.id), rewardAmt)   // ADS-SCALES: из эскроу (свежий баланс: исполнитель мог быть и пригласившим)
      : { eggs: (player.eggs || 0) + rewardAmt }),
    tasksDone: [...(player.tasksDone || []), taskId],
    tasksDoneAt: { ...(player.tasksDoneAt || {}), [taskId]: Math.floor(Date.now() / 1000) },
    // Retention tasks pay again DAILY (~00:00) via the retention poller for as long
    // as the player stays on the channel. Stamp today so the poller doesn't pay a
    // second time on the same day this first claim already rewarded. (Oleg 2026-08-23)
    ...(task.type === 'retain'
      ? { retainPaid: { ...(player.retainPaid || {}), [taskId]: Math.floor(Date.now() / 86400000) } }
      : {}),
  });
  creditReferralFromTaskEarn(player.id, rewardIsScl ? rewardAmt / 100 : rewardAmt, rewardIsScl || rewardIsTon);   // TAXI-REF claim: 2% пригласившему
  // User-ad: spend one unit of the advertiser's pre-paid budget; close when empty.
  if (task.adStatus) {
    const bt = rewardIsScl ? (db.data.partnerTasks[task.id] || task) : task;   // ADS-SCALES: свежая запись (эскроу уже списан)
    const left = Math.max(0, (bt.budgetLeft ?? 0) - 1);
    db.upsertTask(task.id, { ...bt, budgetLeft: left, active: left > 0, adStatus: left > 0 ? bt.adStatus : 'done' });
  }
  if (isGoober(task)) gooberAfterGrant(player, task);
  if (isSubTask(task)) {
    notifyPlayer(player.id, `✅ Награда за подписку «${task.title}» получена. Оставайтесь на канале не менее ${SUB_STAY_DAYS} дней — если отпишетесь раньше, награда будет списана.`);
  }
  res.json({ ok: true, reward: rewardIsScl ? toCrown(rewardAmt) : rewardAmt, currency: rewardIsTon || rewardIsScl ? 'tons' : 'eggs', rewardEggs: task.rewardEggs || 0, player: publicPlayer(player) });
});

// ── Manual proof: doer submits a screenshot (+ username for `bot`) ────────────
// Body: { taskId, image: dataURL, username? }. Creates a PENDING proof on the ad;
// no reward is paid until the advertiser approves it via /ad-proofs/decide.
router.post('/submit-proof', async (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const pre = db.data.partnerTasks[taskId];
  let discordId = null, vkId = null, crownxState = null;
  if (pre && isGoober(pre) && pre.type === 'goober_discord') {
    const r = await discordMember(req.body?.username);
    if (!r.ok) return res.status(400).json({ error: r.error });
    discordId = r.id;
  }
  if (pre && isGoober(pre) && pre.type === 'goober_vk') {
    const r = await vkMember(req.body?.username);
    if (!r.ok) return res.status(400).json({ error: r.error });
    vkId = r.id;
  }
  const task = db.data.partnerTasks[taskId];
  if (!task || !isManualAd(task)) return res.status(400).json({ error: 'task_unavailable' });
  if (task.active === false || (task.adStatus !== 'approved' && !isGoober(task))) return res.status(400).json({ error: 'task_unavailable' });

  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  if (task.createdBy && String(task.createdBy) === String(req.telegramId)) return res.status(400).json({ error: 'own_ad' });
  if ((player.tasksDone || []).includes(taskId)) return res.status(400).json({ error: 'already_claimed' });
  // Уже ходил по такой же ссылке в другом задании — не даём брать (Олег 2026-09-25).
  if (linkAlreadyDone(player, task)) return res.status(400).json({ error: 'link_already_done' });
  if (isGoober(task)) {
    const g = gooberGuard(player, task);
    if (!g.ok) return res.status(400).json({ error: g.error });
    const un = String(req.body?.username || '').trim().replace(/^@/, '').toLowerCase();
    const dup = (task.proofs || []).some(p => p.status !== 'rejected' && String(p.playerId) !== String(player.id)
      && (String(p.username || '').toLowerCase() === un || (discordId && p.discordId === discordId) || (vkId && p.vkId === vkId)));
    if (dup) return res.status(400).json({ error: 'Этот аккаунт уже использован / This account is already used' });
    if (isCrownx(task)) {
      const xu = normXUser(req.body?.username);
      if (!xu) return res.status(400).json({ error: 'Укажите ник X (@username) / Enter your X username' });
      const dup2 = (task.proofs || []).some(p => p.status !== 'rejected' && String(p.playerId) !== String(player.id) && normXUser(p.username) === xu);
      if (dup2) return res.status(400).json({ error: 'Этот аккаунт X уже использован / This X account is already used' });
      crownxState = crownxFollowing(xu).state;
      if (crownxState === 'missing') return res.status(400).json({ error: 'Подписка не найдена. Подпишитесь на @crowntoken_ton в X, проверьте ник и повторите через 30 минут / Follow not found. Follow @crowntoken_ton on X, check the username and try again in 30 minutes' });
    }
  }

  const proofs = Array.isArray(task.proofs) ? task.proofs : [];
  const mine = proofs.filter(p => String(p.playerId) === String(player.id));
  if (mine.some(p => p.status === 'pending')) return res.status(400).json({ error: 'proof_pending' });
  if (mine.some(p => p.status === 'approved')) return res.status(400).json({ error: 'already_claimed' });

  // A pending proof reserves a prepaid slot; approved+pending can't exceed budget.
  const approved = proofs.filter(p => p.status === 'approved').length;
  const pending = proofs.filter(p => p.status === 'pending').length;
  if (!isGoober(task) && approved + pending >= (task.budgetTotal || 0)) return res.status(400).json({ error: 'ad_full' });

  // `bot` ads need the doer's @username so the advertiser can find them in the bot.
  const username = String(req.body?.username || '').trim().replace(/^@/, '').slice(0, 64);
  if ((task.type === 'bot' || isGoober(task)) && !username) return res.status(400).json({ error: 'username_required' });

  let fname = null;
  if (!isCrownx(task)) {
    const m = String(req.body?.image || '').match(/^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return res.status(400).json({ error: 'bad_image' });
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > PROOF_MAX_BYTES) return res.status(400).json({ error: 'too_large' });
    proofCleanup();
    const ext = m[1] === 'png' ? 'png' : 'jpg';
    fname = crypto.randomBytes(12).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(PROOF_DIR, fname), buf);
  }

  const proof = {
    id: 'pf_' + crypto.randomBytes(5).toString('hex'),
    playerId: String(player.id),
    username,
    ...(discordId ? { discordId } : {}),
    ...(vkId ? { vkId } : {}),
    url: fname ? '/adproof/' + fname : '',
    file: fname,
    status: 'pending',
    createdAt: Math.floor(Date.now() / 1000),
  };
  db.upsertTask(task.id, { ...task, proofs: [...proofs, proof] });
  if (isGoober(task) && (vkId || crownxState === 'found')) {
    const r = gooberAutoApprove(task.id, proof.id);
    if (!r.ok) return res.status(400).json({ error: r.error });
    return res.json({ ok: true, status: 'approved' });
  }
  if (isGoober(task) && false) {
    const nowS = Math.floor(Date.now() / 1000);
    if (nowS - (Number(db.getSetting('gooberNotifyAt', 0)) || 0) > 600) {
      db.setSetting('gooberNotifyAt', nowS);
      const waiting = db.listTasks().filter(isGoober).reduce((n, t) => n + (t.proofs || []).filter(p => p.status === 'pending').length, 0);
      notifyPlayer('<ADMIN_TG_ID>', `🔎 Goober: ${waiting} заявок ждут проверки. Очередь: https://app.basilisk.test.crownville.online/api/admin/goober/review`);
    }
  } else
  notifyPlayer(task.createdBy, `🔎 Новое выполнение по вашей рекламе «${task.title}» ждёт проверки. Откройте «Такси» → «Проверка выполнений».`);
  res.json({ ok: true, status: 'pending' });
});

// ── Advertiser: list PENDING proofs across the caller's own manual ads ────────
router.get('/ad-proofs', (req, res) => {
  const id = String(req.telegramId);
  const ads = db.listTasks()
    .filter(t => isManualAd(t) && String(t.createdBy || '') === id)
    .map(t => ({
      taskId: t.id,
      title: t.title,
      type: t.type,
      link: t.link || null,
      rewardCurrency: t.rewardCurrency || 'eggs',
      rewardEggs: t.rewardEggs ?? null,
      rewardTons: t.rewardTons ?? null,
      rewardScales: t.rewardScales ?? null,   // ADS-SCALES
      ...adMoney(t),   // COINS-2212
      budgetLeft: t.budgetLeft ?? null,
      budgetTotal: t.budgetTotal ?? null,
      proofs: (t.proofs || [])
        .filter(p => p.status === 'pending')
        .map(p => ({ id: p.id, username: p.username || '', url: p.url, createdAt: p.createdAt,
          doerRating: doerRating(p.playerId) })),   // RATING 28.11
    }))
    .filter(t => t.proofs.length > 0)
    .sort((a, b) => (a.proofs[0]?.createdAt || 0) - (b.proofs[0]?.createdAt || 0));
  res.json({ ads });
});

// ── Advertiser: approve/reject one pending proof ──────────────────────────────
// Body: { taskId, proofId, approve }. Approve → pay the doer + consume one prepaid
// slot. Reject → free the slot (nothing paid); the doer may resubmit. This moves
// only the advertiser's OWN pre-escrowed game balance — no payout-wallet TON.
router.post('/ad-proofs/decide', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const proofId = String(req.body?.proofId || '');
  const approve = !!req.body?.approve;
  const reason = String(req.body?.reason || '').slice(0, CONTRACT_MAX_NOTE).trim();

  const task = db.data.partnerTasks[taskId];
  if (!task || !isManualAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  if (String(task.createdBy || '') !== String(req.telegramId)) return res.status(403).json({ error: 'not_your_ad' });
  if (req.ownerPromo && !task.promoFunded) return res.status(403).json({ error: 'promo_only' });   // AI-DECIDE 19.11: ИИ решает только по рекламному балансу

  const proofs = Array.isArray(task.proofs) ? [...task.proofs] : [];
  const idx = proofs.findIndex(p => p.id === proofId && p.status === 'pending');
  if (idx < 0) return res.status(404).json({ error: 'proof_not_found' });
  // Оleg 2026-09-17: отказ платить = обязательно с причиной.
  if (!approve && !reason) return res.status(400).json({ error: 'need_reason' });
  const proof = { ...proofs[idx] };
  const now = Math.floor(Date.now() / 1000);

  if (approve) {
    const doer = db.getPlayer(proof.playerId);
    if (!doer) {
      proof.status = 'rejected'; proof.decidedAt = now; proofs[idx] = proof;
      db.upsertTask(task.id, { ...task, proofs });
      return res.status(400).json({ error: 'player_not_found' });
    }
    // ESCROW-FIX: закрытое объявление платит только из удержанного эскроу; нечем платить — пруф закрываем
    if (!(doer.tasksDone || []).includes(task.id) && !efCanPay(task)) {
      proof.status = 'rejected'; proof.decidedAt = now; proof.rejectReason = 'Объявление закрыто — оплата невозможна / Ad closed'; proofs[idx] = proof;
      db.upsertTask(task.id, { ...task, proofs });
      notifyPlayer(doer.id, `⛔ Объявление «${task.title}» закрыто — выполнение не оплачено.`);
      return res.status(400).json({ error: 'escrow_empty' });
    }
    const rewardIsTon = task.rewardCurrency === 'tons';
    const rewardIsScl = isScalesAd(task);   // ADS-SCALES
    const rewardAmt = rewardIsTon ? (task.rewardTons || 0) : rewardIsScl ? Math.floor(task.rewardScales || 0) : (task.rewardEggs || 0);
    const alreadyDone = (doer.tasksDone || []).includes(task.id);
    if (!alreadyDone && rewardIsScl) {
      const pr = scalesPayDoer(task.id, doer.id);
      if (!pr.ok) {   // эскроу нет (объявление закрыто, остаток возвращён) — оплатить нечем: пруф закрываем
        proof.status = 'rejected'; proof.decidedAt = now; proof.rejectReason = 'Объявление закрыто / Ad closed'; proofs[idx] = proof;
        db.upsertTask(task.id, { ...(db.data.partnerTasks[task.id] || task), proofs });
        return res.status(400).json({ error: 'escrow_empty' });
      }
    }
    if (!alreadyDone) {
      db.updatePlayer(doer.id, {
        ...(rewardIsTon
          ? { crown: +((doer.crown || 0) + rewardAmt).toFixed(2) }   // CROWN-native ad-taxi (Олег 2026-09-24)
          : rewardIsScl ? coinsPatch(db.getPlayer(doer.id), rewardAmt)   // ADS-SCALES: из эскроу, свежий баланс
          : { eggs: (doer.eggs || 0) + rewardAmt }),
        tasksDone: [...(doer.tasksDone || []), task.id],
        tasksDoneAt: { ...(doer.tasksDoneAt || {}), [task.id]: now },
      });
      creditReferralFromTaskEarn(doer.id, rewardIsScl ? rewardAmt / 100 : rewardAmt, rewardIsScl || rewardIsTon);   // TAXI-REF proof: 2% пригласившему
    }
    proof.status = 'approved'; proof.decidedAt = now; proofs[idx] = proof;
    // Consume one prepaid slot; close the ad when the budget runs out.
    const left = alreadyDone ? (task.budgetLeft ?? 0) : Math.max(0, (task.budgetLeft ?? 0) - 1);
    db.upsertTask(task.id, {
      ...(rewardIsScl ? (db.data.partnerTasks[task.id] || task) : task), proofs, budgetLeft: left,   // ADS-SCALES: свежая запись
      active: left > 0, adStatus: left > 0 ? task.adStatus : (rewardIsScl && task.adStatus === 'cancelled' ? 'cancelled' : 'done'),
    });
    efAfterPay(task, alreadyDone);   // ESCROW-FIX: закрытое не становится done, удержанный слот −1
    if (!alreadyDone) {
      notifyPlayer(doer.id, `✅ Рекламодатель подтвердил ваше выполнение «${task.title}»: +${curLabel(task, rewardAmt)} зачислено.`);
    }
    return res.json({ ok: true, status: 'approved' });
  }

  // Reject: free the reserved slot, pay nothing, let the doer try again. The advertiser
  // may attach a screenshot proving the reason — e.g. their referral list where this
  // "doer" does not appear, so a referral-gated ad was rightly not paid (Oleg 2026-09-26).
  let rejectImage = null;
  const rim = String(req.body?.reasonImage || '').match(/^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/);
  if (rim) {
    const rbuf = Buffer.from(rim[2], 'base64');
    if (rbuf.length && rbuf.length <= PROOF_MAX_BYTES) {
      proofCleanup();
      const rfname = crypto.randomBytes(12).toString('hex') + '.' + (rim[1] === 'png' ? 'png' : 'jpg');
      fs.writeFileSync(path.join(PROOF_DIR, rfname), rbuf);
      rejectImage = '/adproof/' + rfname;
    }
  }
  proof.status = 'rejected'; proof.decidedAt = now; proof.rejectReason = reason;
  if (rejectImage) proof.rejectImage = rejectImage;
  proofs[idx] = proof;
  db.upsertTask(task.id, { ...task, proofs });
  try { if (proof.file) fs.unlinkSync(path.join(PROOF_DIR, proof.file)); } catch {}
  notifyPlayer(proof.playerId, `❌ Рекламодатель отклонил ваше выполнение «${task.title}». Причина: ${reason}.${rejectImage ? ' Он приложил скрин-доказательство — откройте задание в приложении.' : ''} Проверьте условия и пришлите корректный скрин.`);
  res.json({ ok: true, status: 'rejected' });
});

// ── Договорное задание: doer TAKES the task (reserves a slot, opens the chat) ──
router.post('/contract/take', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task) || task.active === false || task.adStatus !== 'approved') {
    return res.status(400).json({ error: 'task_unavailable' });
  }
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  if (String(task.createdBy || '') === String(player.id)) return res.status(400).json({ error: 'own_ad' });
  if ((player.tasksDone || []).includes(taskId)) return res.status(400).json({ error: 'already_claimed' });
  // Уже ходил по такой же ссылке в другом задании — не даём брать (Олег 2026-09-25).
  if (linkAlreadyDone(player, task)) return res.status(400).json({ error: 'link_already_done' });
  // Barred from the contract block after 3 advertiser complaints in a day (Oleg 2026-08-24).
  if (isContractBanned(player)) return res.status(403).json({ error: 'contract_banned' });

  const subs = Array.isArray(task.submissions) ? task.submissions : [];
  const mine = mySubmission(task, player.id);
  // Idempotent: re-taking while already in-flight just re-opens the same chat.
  if (mine && ['taken', 'submitted', 'rework', 'disputed'].includes(mine.status)) {
    return res.json({ ok: true, submissionId: mine.id, status: mine.status });
  }
  if (mine && mine.status === 'approved') return res.status(400).json({ error: 'already_claimed' });
  // A reserved submission holds one prepaid slot; reserved can't exceed budget.
  if (contractReserved(task) >= (task.budgetTotal || 0)) return res.status(400).json({ error: 'ad_full' });

  const now = Math.floor(Date.now() / 1000);
  const hours = clampContractHours(task.deadlineHours);
  const sub = {
    id: 'sb_' + crypto.randomBytes(5).toString('hex'),
    playerId: String(player.id),
    username: String(player.username || '').replace(/^@/, '').slice(0, 64),
    status: 'taken',
    messages: [],
    createdAt: now,
    takenAt: now,
    deadlineAt: now + hours * 3600,   // doer must send a report by this time
  };
  db.upsertTask(task.id, { ...task, submissions: [...subs, sub] });
  notifyPlayer(task.createdBy, `🤝 Игрок взял ваше договорное задание «${task.title}». Откройте «Задания» → «Договорные задания», чтобы переписаться и подтвердить оплату.`);
  res.json({ ok: true, submissionId: sub.id, status: 'taken' });
});

// ── Contract chat: either party posts a message (doer may attach a screenshot) ──
router.post('/contract/message', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId);
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });

  const sub = { ...subs[idx], messages: [...(subs[idx].messages || [])] };
  const isDoer = String(sub.playerId) === String(req.telegramId);
  const isAdv = String(task.createdBy || '') === String(req.telegramId);
  if (!isDoer && !isAdv) return res.status(403).json({ error: 'not_a_party' });
  if (!CONTRACT_WRITABLE.includes(sub.status)) return res.status(400).json({ error: 'not_writable', status: sub.status });
  if (sub.messages.length >= CONTRACT_MAX_MESSAGES) return res.status(400).json({ error: 'thread_full' });

  const text = String(req.body?.text || '').slice(0, CONTRACT_MAX_MSG_LEN).trim();
  let url = null;
  const rawImg = String(req.body?.image || '');
  if (rawImg) {
    // Only the doer sends proof screenshots (the advertiser reviews them).
    if (!isDoer) return res.status(400).json({ error: 'only_doer_uploads' });
    const saved = saveProofImage(rawImg);
    if (saved.error) return res.status(400).json({ error: saved.error });
    url = saved.url;
  }
  if (!text && !url) return res.status(400).json({ error: 'empty_message' });

  const msg = { from: isDoer ? 'doer' : 'advertiser', text, url, at: Math.floor(Date.now() / 1000) };
  sub.messages.push(msg);
  subs[idx] = sub;
  db.upsertTask(task.id, { ...task, submissions: subs });
  notifyPlayer(isDoer ? task.createdBy : sub.playerId, `💬 Новое сообщение по договорному заданию «${task.title}».`);
  res.json({ ok: true, message: msg });
});

// ── Contract chat: fetch the thread (either party) ─────────────────────────────
router.get('/contract/thread', (req, res) => {
  const taskId = String(req.query?.taskId || '');
  const submissionId = String(req.query?.submissionId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  const sub = (task.submissions || []).find(s => s.id === submissionId);
  if (!sub) return res.status(404).json({ error: 'submission_not_found' });
  const isDoer = String(sub.playerId) === String(req.telegramId);
  const isAdv = String(task.createdBy || '') === String(req.telegramId);
  if (!isDoer && !isAdv) return res.status(403).json({ error: 'not_a_party' });
  res.json({
    role: isDoer ? 'doer' : 'advertiser',
    status: sub.status,
    title: task.title,
    desc: task.desc || '',
    link: task.link || null,
    proofSpec: task.proofSpec || '',
    instrImages: Array.isArray(task.instrImages) ? task.instrImages : [],
    proofRequired: !!task.proofRequired,
    newRefsOnly: !!task.newRefsOnly,
    autoCheck: !!task.autoCheck,   // flag only — never send task.answer to the doer
    deadlineHours: task.deadlineHours || CONTRACT_DEFAULT_HOURS,
    deadlineAt: sub.deadlineAt || null,
    reviewDeadlineAt: sub.reviewDeadlineAt || null,
    reworkNote: sub.reworkNote || null,
    complained: !!sub.complained,
    hasProof: (sub.messages || []).some(m => m.from === 'doer' && m.url),
    rewardCurrency: task.rewardCurrency || 'eggs',
    rewardEggs: task.rewardEggs ?? null,
    rewardTons: task.rewardTons ?? null,
    rewardScales: task.rewardScales ?? null,   // ADS-SCALES
    ...adMoney(task),   // COINS-2212
    counterpart: isDoer ? String(task.createdBy || '') : String(sub.playerId),
    counterpartUsername: isDoer ? '' : (sub.username || ''),
    // RATING 28.11: rating of the OTHER side (doer sees advertiser's, advertiser sees doer's).
    counterpartRating: isDoer ? advRating(task.createdBy) : doerRating(sub.playerId),
    messages: (sub.messages || []).map(m => ({ from: m.from, text: m.text || '', url: m.url || null, at: m.at })),
  });
});

// ── Advertiser: list contracts with submissions needing attention ──────────────
router.get('/contract/inbox', (req, res) => {
  const id = String(req.telegramId);
  const ads = db.listTasks()
    .filter(t => isContractAd(t) && String(t.createdBy || '') === id)
    .map(t => ({
      taskId: t.id,
      title: t.title,
      desc: t.desc || '',
      rewardCurrency: t.rewardCurrency || 'eggs',
      rewardEggs: t.rewardEggs ?? null,
      rewardTons: t.rewardTons ?? null,
      rewardScales: t.rewardScales ?? null,   // ADS-SCALES
      ...adMoney(t),   // COINS-2212
      budgetLeft: t.budgetLeft ?? null,
      budgetTotal: t.budgetTotal ?? null,
      submissions: (t.submissions || [])
        // Show the advertiser only doers who ALREADY reported (submitted/rework/disputed).
        // «в работе» (taken, no report yet) is hidden — it just clutters the list (Олег 2026-08-24).
        .filter(s => ['submitted', 'rework', 'disputed'].includes(s.status))
        .map(s => ({
          id: s.id, playerId: s.playerId, username: s.username || '', status: s.status,
          messages: (s.messages || []).length,
          hasProof: (s.messages || []).some(m => m.from === 'doer' && m.url),
          reviewDeadlineAt: s.reviewDeadlineAt || null,
          doerRating: doerRating(s.playerId),   // RATING 28.11: red = обманывает
          lastAt: (s.messages || []).slice(-1)[0]?.at || s.createdAt,
        }))
        // A submitted report waiting on the advertiser floats to the top.
        .sort((a, b) => {
          const rank = x => (x.status === 'disputed' ? 3 : x.status === 'submitted' ? 2 : 1);
          if (rank(a) !== rank(b)) return rank(b) - rank(a);
          return (b.lastAt || 0) - (a.lastAt || 0);
        }),
    }))
    .filter(t => t.submissions.length > 0)
    .sort((a, b) => (b.submissions[0]?.lastAt || 0) - (a.submissions[0]?.lastAt || 0));
  res.json({ ads });
});

// Shared APPROVAL: pay the doer, consume a slot, self-clean the screenshots, close the
// ad when the budget is spent. Mutates `sub` + `subs` in place and PERSISTS the task.
// Moves ONLY the advertiser's own pre-escrowed internal balance (eggs / internal TON) —
// no payout-wallet TON, no withdrawal. Used by /contract/decide AND the 24h auto-approve.
// Returns { ok, error?, rewardAmt, rewardIsTon, doerId, alreadyDone }.
function applyContractApproval(task, subs, idx, { auto = false } = {}) {
  const sub = subs[idx];
  const now = Math.floor(Date.now() / 1000);
  const doer = db.getPlayer(sub.playerId);
  if (!doer) {
    sub.status = 'rejected'; sub.decidedAt = now;
    db.upsertTask(task.id, { ...task, submissions: subs });
    return { ok: false, error: 'player_not_found' };
  }
  // ESCROW-FIX: закрытое объявление платит только из удержанного эскроу; нечем платить — слот закрываем без выплаты
  if (!(doer.tasksDone || []).includes(task.id) && !efCanPay(task)) {
    sub.status = 'expired'; sub.expiredAt = now; sub.escrowEmpty = true;
    deleteSubmissionImages(sub);
    db.upsertTask(task.id, { ...task, submissions: subs });
    notifyPlayer(doer.id, `⛔ Объявление «${task.title}» закрыто — выполнение не оплачено.`);
    return { ok: false, error: 'escrow_empty' };
  }
  const rewardIsTon = task.rewardCurrency === 'tons';
  const rewardIsScl = isScalesAd(task);   // ADS-SCALES
  const rewardAmt = rewardIsTon ? (task.rewardTons || 0) : rewardIsScl ? Math.floor(task.rewardScales || 0) : (task.rewardEggs || 0);
  const alreadyDone = (doer.tasksDone || []).includes(task.id);
  if (!alreadyDone && rewardIsScl) {
    const pr = scalesPayDoer(task.id, doer.id);
    if (!pr.ok) {   // эскроу нет (объявление закрыто, остаток возвращён): слот закрываем, без выплаты
      sub.status = 'expired'; sub.expiredAt = now;
      deleteSubmissionImages(sub);
      db.upsertTask(task.id, { ...(db.data.partnerTasks[task.id] || task), submissions: subs });
      notifyPlayer(doer.id, `⛔ Объявление «${task.title}» закрыто — выполнение не оплачено.`);
      return { ok: false, error: 'escrow_empty' };
    }
  }
  if (!alreadyDone) {
    db.updatePlayer(doer.id, {
      ...(rewardIsTon
        ? { crown: +((doer.crown || 0) + rewardAmt).toFixed(2) }   // CROWN-native ad-taxi (Олег 2026-09-24)
        : rewardIsScl ? coinsPatch(db.getPlayer(doer.id), rewardAmt)   // ADS-SCALES: из эскроу, свежий баланс
        : { eggs: (doer.eggs || 0) + rewardAmt }),
      tasksDone: [...(doer.tasksDone || []), task.id],
      tasksDoneAt: { ...(doer.tasksDoneAt || {}), [task.id]: now },
    });
    creditReferralFromTaskEarn(doer.id, rewardIsScl ? rewardAmt / 100 : rewardAmt, rewardIsScl || rewardIsTon);   // TAXI-REF contract: 2% пригласившему
  }
  sub.status = 'approved'; sub.decidedAt = now; if (auto) sub.autoApproved = true;
  deleteSubmissionImages(sub);   // review done → keep no screenshot (self-cleaning server)
  const approvedCount = subs.filter(s => s.status === 'approved').length;
  // Закрытое (отменено/отклонено/заблокировано) объявление НЕ воскрешаем: эскроу уже
  // возвращён рекламодателю, пересчёт total−approved снова выставлял его в ленту (2026-09-29).
  const isOpen = task.adStatus === 'pending' || task.adStatus === 'approved';
  const left = isOpen ? Math.max(0, (task.budgetTotal || 0) - approvedCount) : 0;
  db.upsertTask(task.id, {
    ...(rewardIsScl ? (db.data.partnerTasks[task.id] || task) : task), submissions: subs, budgetLeft: left,   // ADS-SCALES: свежая запись
    active: left > 0, adStatus: left > 0 || !isOpen ? task.adStatus : 'done',
  });
  efAfterPay(task, alreadyDone);   // ESCROW-FIX: удержанный слот −1, статус закрытого не меняем
  if (!alreadyDone) {
    const tail = auto ? ' (рекламодатель не проверил вовремя — засчитано автоматически)' : '';
    notifyPlayer(doer.id, `✅ Договорное задание «${task.title}» принято${tail}: +${curLabel(task, rewardAmt)} зачислено.`);
  }
  return { ok: true, rewardAmt, rewardIsTon, doerId: doer.id, alreadyDone };
}

// ── Doer: SEND the report for review («Отправить отчёт») ───────────────────────
// Requires the submission to be in-flight (taken/rework). If the advertiser required a
// screenshot, one must be present (or attached now) — «если нужен скрин, без загрузки
// не отправляет». Flips to `submitted` and starts the advertiser's 24h review clock.
router.post('/contract/submit', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId && String(s.playerId) === String(req.telegramId));
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });
  const sub = { ...subs[idx], messages: [...(subs[idx].messages || [])] };
  if (sub.status !== 'taken' && sub.status !== 'rework') return res.status(400).json({ error: 'not_submittable', status: sub.status });

  // Optional text/screenshot delivered with the report itself.
  const text = String(req.body?.text || '').slice(0, CONTRACT_MAX_MSG_LEN).trim();
  let url = null;
  if (req.body?.image) {
    if (sub.messages.length >= CONTRACT_MAX_MESSAGES) return res.status(400).json({ error: 'thread_full' });
    const saved = saveProofImage(req.body.image);
    if (saved.error) return res.status(400).json({ error: saved.error });
    url = saved.url;
  }
  if (text || url) sub.messages.push({ from: 'doer', text, url, at: Math.floor(Date.now() / 1000) });

  // Screenshot gate: can't submit for review without the required proof uploaded.
  if (task.proofRequired && !sub.messages.some(m => m.from === 'doer' && m.url)) {
    return res.status(400).json({ error: 'need_screenshot' });
  }
  const now = Math.floor(Date.now() / 1000);
  sub.status = 'submitted';
  sub.reportedAt = now;
  sub.reviewDeadlineAt = now + CONTRACT_REVIEW_HOURS * 3600;   // 24h → auto-approve
  subs[idx] = sub;
  db.upsertTask(task.id, { ...task, submissions: subs });
  notifyPlayer(task.createdBy, `📨 Исполнитель отправил отчёт по договорному заданию «${task.title}». Проверьте в течение 24 часов, иначе выполнение засчитается автоматически.`);
  res.json({ ok: true, status: 'submitted', reviewDeadlineAt: sub.reviewDeadlineAt });
});

// ── Doer: AUTO-CHECK answer («Проверить ответ») ────────────────────────────────
// For an auto-check contract task the advertiser stored a secret correct answer. The
// doer types theirs; on a match the completion is approved INSTANTLY — pays the
// advertiser's OWN pre-escrowed eggs to the doer (no payout-wallet TON, no withdrawal,
// same money path as /contract/decide). A miss just returns wrong_answer so they can
// retry or complain about the advertiser. Screenshot/new-refs flags don't apply here.
router.post('/contract/answer', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  if (!task.autoCheck) return res.status(400).json({ error: 'not_auto_check' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId && String(s.playerId) === String(req.telegramId));
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });
  const sub = { ...subs[idx] };
  subs[idx] = sub;
  if (sub.status !== 'taken' && sub.status !== 'rework') return res.status(400).json({ error: 'not_answerable', status: sub.status });

  const guess = normalizeAnswer(req.body?.answer);
  if (!guess) return res.status(400).json({ error: 'empty_answer' });
  const now = Math.floor(Date.now() / 1000);
  if (guess !== normalizeAnswer(task.answer)) {
    sub.answerTries = (sub.answerTries || 0) + 1;
    sub.lastWrongAt = now;
    db.upsertTask(task.id, { ...task, submissions: subs });
    return res.status(400).json({ error: 'wrong_answer', tries: sub.answerTries });
  }
  // Correct → pay out immediately (advertiser's own escrowed balance).
  const r = applyContractApproval(task, subs, idx, { auto: false });
  if (!r.ok) return res.status(400).json({ error: r.error });
  res.json({ ok: true, status: 'approved', correct: true });
});

// ── Advertiser: DECIDE a submission — accept / reject / reject-with-complaint ───
// Approve moves ONLY the advertiser's own pre-escrowed internal balance to the doer.
// Reject frees the slot (doer may open «Суд»). `complaint:true` = «отказ с жалобой»:
// a strike against the doer — 3 in a day bars them from the contract block.
router.post('/contract/decide', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const approve = !!req.body?.approve;
  const complaint = !!req.body?.complaint;
  const reason = String(req.body?.reason || '').slice(0, CONTRACT_MAX_NOTE).trim();

  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  if (String(task.createdBy || '') !== String(req.telegramId)) return res.status(403).json({ error: 'not_your_ad' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId);
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });
  const sub = { ...subs[idx], messages: [...(subs[idx].messages || [])] };
  subs[idx] = sub;
  if (!['taken', 'submitted', 'rework', 'disputed'].includes(sub.status)) {
    return res.status(400).json({ error: 'not_actionable', status: sub.status });
  }
  // Оleg 2026-09-17: отказ платить = обязательно с причиной (исполнитель должен знать, за что).
  if (!approve && !reason) return res.status(400).json({ error: 'need_reason' });
  const now = Math.floor(Date.now() / 1000);

  if (approve) {
    // If the advertiser required a screenshot, the doer must have sent one first.
    if (task.proofRequired && !sub.messages.some(m => m.from === 'doer' && m.url)) {
      return res.status(400).json({ error: 'need_screenshot' });
    }
    const r = applyContractApproval(task, subs, idx, { auto: false });
    if (!r.ok) return res.status(400).json({ error: r.error });
    return res.json({ ok: true, status: 'approved' });
  }

  // Reject: free the slot; the doer may open «Суд» or complain about the advertiser.
  // Причина отказа обязательна — сохраняем на отчёте и в переписке, шлём исполнителю.
  sub.status = 'rejected'; sub.decidedAt = now; sub.rejectReason = reason;
  if (complaint) sub.withComplaint = true;
  sub.messages.push({ from: 'advertiser', text: 'Отказ: ' + reason, url: null, at: now });
  db.upsertTask(task.id, { ...task, submissions: subs });

  if (complaint) {
    // «Отказ с жалобой» → strike the doer; 3 strikes in 24h bar them from the block.
    const doer = db.getPlayer(sub.playerId);
    if (doer) {
      const strikes = [...(doer.contractStrikes || []), now].filter(ts => ts >= now - 24 * 3600);
      const banned = strikes.length >= DOER_COMPLAINT_BAN;
      db.updatePlayer(doer.id, { contractStrikes: strikes, ...(banned ? { contractBanned: true } : {}) });
      notifyPlayer(doer.id, banned
        ? `🚫 Рекламодатель отклонил ваше выполнение «${task.title}» с жалобой. Причина: ${reason}. Жалоб слишком много — доступ к договорным заданиям закрыт.`
        : `⚠️ Рекламодатель отклонил ваше выполнение «${task.title}» с жалобой (${strikes.length}/${DOER_COMPLAINT_BAN}). Причина: ${reason}. При 3 жалобах за день доступ к заданиям закрывается.`);
      if (banned) notifyPlayer(OWNER_ID, `🚫 Игрок <code>${doer.id}</code> получил ${strikes.length} жалоб за день и отстранён от договорных заданий.`);
    }
    // Олег 05.12: жалобы — в общий чат на рассмотрение комьюнити, с юзернеймами.
    postComplaintToChat([
      `🚩 <b>Жалоба рекламодателя на исполнителя</b>`,
      `Задание: «${complaintEsc(task.title || '')}» (<code>${task.id}</code>)`,
      `Рекламодатель: ${complaintWho(db.getPlayer(task.createdBy), task.createdBy)}`,
      `Исполнитель: ${complaintWho(doer, sub.playerId)}`,
      `Причина: ${complaintEsc(reason)}`,
    ]);
    return res.json({ ok: true, status: 'rejected', complaint: true });
  }

  notifyPlayer(sub.playerId, `❌ Рекламодатель отклонил ваше договорное задание «${task.title}». Причина: ${reason}. Если не согласны — откройте задание: «Суд» или «Пожаловаться на рекламодателя».`);
  res.json({ ok: true, status: 'rejected' });
});

// ── Advertiser: «Доработать» — send it back with a note; the doer's clock restarts ──
router.post('/contract/rework', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const note = String(req.body?.note || '').slice(0, CONTRACT_MAX_NOTE).trim();
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  if (String(task.createdBy || '') !== String(req.telegramId)) return res.status(403).json({ error: 'not_your_ad' });
  if (!note) return res.status(400).json({ error: 'need_note' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId);
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });
  const sub = { ...subs[idx], messages: [...(subs[idx].messages || [])] };
  if (!['taken', 'submitted', 'rework', 'disputed'].includes(sub.status)) {
    return res.status(400).json({ error: 'not_actionable', status: sub.status });
  }
  const now = Math.floor(Date.now() / 1000);
  const hours = clampContractHours(task.deadlineHours);
  sub.status = 'rework';
  sub.reworkNote = note;
  sub.reworkAt = now;
  sub.deadlineAt = now + hours * 3600;    // doer clock restarts (Oleg: «время пошло сначала»)
  sub.reviewDeadlineAt = null;
  sub.messages.push({ from: 'advertiser', text: 'Доработать: ' + note, url: null, at: now });
  subs[idx] = sub;
  db.upsertTask(task.id, { ...task, submissions: subs });
  notifyPlayer(sub.playerId, `✏️ Рекламодатель просит доработать задание «${task.title}»: ${note}. Отправьте отчёт заново — время пошло сначала.`);
  res.json({ ok: true, status: 'rework' });
});

// ── Doer: «Пожаловаться на рекламодателя» — flag a scammy/abusive task to admins ──
// Many complaints on one task → it's auto-pulled and handed to the admins to review.
router.post('/contract/complain-advertiser', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const note = String(req.body?.note || '').slice(0, CONTRACT_MAX_NOTE).trim();
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId && String(s.playerId) === String(req.telegramId));
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });
  const sub = { ...subs[idx] };
  if (sub.complained) return res.status(400).json({ error: 'already_complained' });
  const now = Math.floor(Date.now() / 1000);
  sub.complained = true; sub.complaintNote = note; sub.complainedAt = now;
  subs[idx] = sub;

  const complaints = [...(task.complaints || []), { playerId: String(req.telegramId), at: now, note }];
  const uniqueComplainers = new Set(complaints.map(c => String(c.playerId))).size;
  // Rejection pressure: a task rejecting a lot AND drawing complaints deserves a look.
  const rejected = subs.filter(s => s.status === 'rejected').length;
  const approved = subs.filter(s => s.status === 'approved').length;
  const block = uniqueComplainers >= TASK_COMPLAINT_BLOCK;
  db.upsertTask(task.id, {
    ...task, submissions: subs, complaints,
    ...(block ? { active: false, adStatus: 'under_review' } : {}),
  });

  // Олег 05.12: жалобы — в общий чат на рассмотрение комьюнити, с юзернеймами.
  postComplaintToChat([
    `🚩 <b>Жалоба исполнителя на рекламодателя</b>`,
    `Задание: «${complaintEsc(task.title || '')}» (<code>${task.id}</code>)`,
    `Рекламодатель: ${complaintWho(db.getPlayer(task.createdBy), task.createdBy)}`,
    `Исполнитель: ${complaintWho(db.getPlayer(req.telegramId), req.telegramId)}`,
    note ? `Причина: ${complaintEsc(note)}` : null,
    `Жалоб на это задание: ${uniqueComplainers} · принято ${approved} · отклонено ${rejected}` + (block ? ' · задание приостановлено' : ''),
  ]);

  if (block) {
    notifyPlayer(OWNER_ID, [
      `🚫 <b>Договорное задание авто-приостановлено</b> (много жалоб)`,
      `«${task.title}» (<code>${task.id}</code>) · рекламодатель <code>${task.createdBy}</code>`,
      `Жалоб: ${uniqueComplainers} · принято ${approved} · отклонено ${rejected}`,
      `Проверьте отчёты: <code>bsk-admin.sh contract-block ${task.id}</code> (заблокировать + раздать остаток отказникам) или <code>bsk-admin.sh contract-clear ${task.id}</code> (снять санкции).`,
    ].join('\n'));
    notifyPlayer(task.createdBy, `⛔ Ваше договорное задание «${task.title}» приостановлено из-за жалоб и передано на проверку администрации.`);
  } else if (uniqueComplainers >= TASK_COMPLAINT_NOTIFY) {
    notifyPlayer(OWNER_ID, [
      `⚠️ <b>Жалобы на договорное задание</b>`,
      `«${task.title}» (<code>${task.id}</code>) · рекламодатель <code>${task.createdBy}</code>`,
      `Жалоб: ${uniqueComplainers} · принято ${approved} · отклонено ${rejected}. Возможно, стоит выборочно проверить отчёты.`,
    ].join('\n'));
  }
  res.json({ ok: true, complained: true, blocked: block });
});

// ── Doer: ABANDON a taken contract task («Отказаться») → frees the reserved slot ──
// Only a still-in-flight `taken` submission can be dropped; not after reject/approve/dispute.
// Status → `abandoned` (NOT in CONTRACT_RESERVED) so the prepaid slot re-opens for everyone,
// and the same player may take the task again later (mySubmission treats abandoned as gone).
router.post('/contract/abandon', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId && String(s.playerId) === String(req.telegramId));
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });
  const sub = { ...subs[idx] };
  if (sub.status !== 'taken' && sub.status !== 'rework') return res.status(400).json({ error: 'not_abandonable', status: sub.status });
  sub.status = 'abandoned'; sub.abandonedAt = Math.floor(Date.now() / 1000); subs[idx] = sub;
  db.upsertTask(task.id, { ...task, submissions: subs });
  notifyPlayer(task.createdBy, `↩️ Игрок отказался от вашего договорного задания «${task.title}» — слот снова свободен.`);
  res.json({ ok: true, status: 'abandoned' });
});

// ── Doer: open «Суд» on a rejected submission → notify the OWNER to settle it ──
router.post('/contract/dispute', (req, res) => {
  const taskId = String(req.body?.taskId || '');
  const submissionId = String(req.body?.submissionId || '');
  const reason = String(req.body?.reason || '').trim().slice(0, 2000);
  const task = db.data.partnerTasks[taskId];
  if (!task || !isContractAd(task)) return res.status(404).json({ error: 'ad_not_found' });
  const subs = Array.isArray(task.submissions) ? [...task.submissions] : [];
  const idx = subs.findIndex(s => s.id === submissionId && String(s.playerId) === String(req.telegramId));
  if (idx < 0) return res.status(404).json({ error: 'submission_not_found' });
  const sub = { ...subs[idx] };
  // «Суд» is only for a rejected submission — never after the advertiser has paid.
  if (sub.status !== 'rejected') return res.status(400).json({ error: 'not_disputable', status: sub.status });
  sub.status = 'disputed'; sub.disputedAt = Math.floor(Date.now() / 1000); sub.disputeReason = reason; subs[idx] = sub;
  db.upsertTask(task.id, { ...task, submissions: subs });

  const doer = db.getPlayer(sub.playerId);
  const rew = curLabel(task, task.rewardCurrency === 'tons' ? task.rewardTons : isScalesAd(task) ? task.rewardScales : task.rewardEggs);   // ADS-SCALES
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  notifyPlayer(OWNER_ID, [
    `⚖️ <b>СУД по договорному заданию</b>`,
    `Задание: «${task.title}» (<code>${task.id}</code>)`,
    `Исполнитель: <code>${sub.playerId}</code>${doer?.username ? ' (@' + doer.username + ')' : ''}`,
    `Рекламодатель: <code>${task.createdBy}</code>`,
    `Награда: ${rew}`,
    reason ? `Причина суда: ${esc(reason)}` : `Исполнитель оспаривает отказ рекламодателя — нужно вмешательство.`,
  ].join('\n'));
  notifyPlayer(task.createdBy, `⚖️ Исполнитель открыл «Суд» по вашему договорному заданию «${task.title}». Решение примет администрация.`);
  // Doer who pressed «Суд» is asked to explain — what happened and why no screenshot to the advertiser (Oleg 2026-08-23).
  notifyPlayer(sub.playerId, [
    `⚖️ Вы открыли «Суд» по договорному заданию «${task.title}».`,
    reason ? `Ваша причина передана администрации. Если нужно — добавьте детали в чат задания.` : `Опишите в чате задания, что произошло — это поможет администрации принять справедливое решение.`,
  ].join('\n'));
  res.json({ ok: true, status: 'disputed' });
});

// Public (unauthenticated) proof-image serving — the advertiser's WebView <img>
// can't attach auth headers, so images are gated by an unguessable 24-hex name
// (same model as share-cards). Only URLs are handed out via the authed /ad-proofs.
export const adProofServeRouter = express.Router();
adProofServeRouter.get('/:file', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^[0-9a-f]{24}\.(png|jpg)$/.test(file)) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.join(PROOF_DIR, file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
});

// Place a paid ad. Body: { type, link, rewardEggs, completions, title? }
// Deducts eggs up-front (escrow) and creates a PENDING task for admin moderation.
router.post('/place', async (req, res) => {
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });

  const type = String(req.body?.type || '');
  // Normalize a "bare" t.me link. The UI placeholders/hints show the format as "t.me/…"
  // (no scheme), so users type/paste "t.me/Foo_bot?start=…" verbatim — but the validators
  // below require "https://t.me/…" and reject it with a confusing «ссылка должна начинаться
  // с t.me/» (Oleg 2026-08-26). Prepend the scheme when it's missing so the correct link
  // passes. Also folds an optional "www." and http:// into the canonical https://t.me/.
  let link = String(req.body?.link || '').trim();
  link = cleanAdLink(link);   // LINK-CLEAN 27.11: текст после ссылки («(+ссылка первым комментарием)») ломал переход
  if (link) link = link.replace(/^(?:https?:\/\/)?(?:www\.)?t\.me\//i, 'https://t.me/');
  // Instagram/TikTok: accept a bare-domain paste and prepend https:// so validation passes.
  if (link && !/^https?:\/\//i.test(link) && /^(?:www\.|vm\.|vt\.)?(?:instagram\.com|tiktok\.com)\//i.test(link)) link = 'https://' + link;
  if (link && !/^https?:\/\//i.test(link) && /^(?:(?:www\.|m\.)?youtube\.com|youtu\.be)\//i.test(link)) link = 'https://' + link;
  if (link) link = link.replace(/^http:\/\/((?:www\.|m\.)?youtube\.com|youtu\.be)\//i, 'https://$1/');
  if (link && !/^https?:\/\//i.test(link) && /^(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(link)) link = 'https://' + link;   // X-ADS
  if (link) link = link.replace(/^http:\/\/((?:www\.|mobile\.)?(?:x|twitter)\.com)\//i, 'https://$1/');
  if (link && !/^https?:\/\//i.test(link) && /^(?:www\.|m\.|web\.)?(?:facebook\.com|fb\.com|fb\.watch)\//i.test(link)) link = 'https://' + link;   // FB-ADS
  if (link) link = link.replace(/^(?:https?:\/\/)?(?:www\.)?ton\.app\//i, 'https://ton.app/');
  // Олег (2026-10-30, «пропускай от меня задания на любые сайты»): владелец может ставить
  // задания по заказу и ручные like/comment на ЛЮБОЙ http(s)-сайт. Голый домен → https://.
  const anySite = String(player.id) === OWNER_ID;
  if (anySite && link && !/^https?:\/\//i.test(link) && /^[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(link)) link = 'https://' + link;
  const isWebLink = (u) => /^https?:\/\/[^\s\/]+\.[^\s\/]+\S*$/i.test(u);
  // Договорное задание (Oleg 2026-08-23): a free-text brief instead of a link, plus an
  // optional "screenshot required" flag. Completions run through the take→chat→approve
  // flow, not the link/verify path.
  const isContract = type === 'contract';
  const desc = String(req.body?.desc || '').slice(0, CONTRACT_MAX_DESC).trim();
  const proofSpec = String(req.body?.proofSpec || '').slice(0, CONTRACT_MAX_SPEC).trim();
  // Автопроверка (Oleg 2026-08-24): advertiser sets a secret correct answer; the doer
  // types it for instant credit. When on, screenshot & new-refs-only are FORCED OFF —
  // the answer itself is the proof («если выбран чек-бокс, скрин и реферал не активны»).
  const autoCheck = isContract && !!req.body?.autoCheck;
  const answer = autoCheck ? String(req.body?.answer || '').slice(0, CONTRACT_MAX_ANSWER).trim() : '';
  const proofRequired = !autoCheck && !!req.body?.proofRequired;
  const newRefsOnly = !autoCheck && !!req.body?.newRefsOnly;
  const deadlineHours = clampContractHours(req.body?.deadlineHours);
  // Comment & like ads: advertiser chooses how completions are verified —
  // 'manual' (screenshot proof + advertiser approval) or 'auto'. For comment
  // (Oleg 2026-08-23) 'auto' = our bot in the channel's discussion group confirms
  // the comment. For like (Oleg 2026-08-24) 'auto' = instant claim via the standard
  // verify flow (no screenshots); the Bot API can't read per-user reactions, so
  // there's no discussion-group requirement. Only comment/like offer the choice.
  const verifyMode = ((type === 'comment' || type === 'like') && req.body?.verifyMode === 'auto') ? 'auto' : 'manual';
  const count = Math.floor(Number(req.body?.completions) || 0);
  const title = String(req.body?.title || '').slice(0, 80).trim();
  // Рекламное такси в яйцах И в CROWN (Олег 2026-09-21): вернули выбор валюты.
  // 'crown' с клиента = внутренний баланс игрока (поле `tons`, теперь показывается
  // как CROWN) — это НЕ вывод/выплата, тратится только собственный пред-эскроу
  // рекламодателя. Реальный TON никуда не двигается. Яйца — как прежде.
  // ADS-SCALES (Олег 01.12.2026): третья валюта — золотые чешуйки (player.goldScales).
  // COINS-2212 (Олег 22.12.2026): реклама только за CROWN. Любое новое объявление ведётся в монетках (0,01 CROWN) с
  // эскроу и сбором 10% (внутреннее имя валюты — 'scales'). Из чешуек платит только служебный вход — рекламный фонд.
  const reqCur = String(req.body?.currency || '');
  if (reqCur === 'scales' && !req.ownerPromo) return res.status(400).json({ error: 'scales_ads_closed' });
  const fromFund = reqCur === 'scales';
  const currency = (reqCur === 'crown' || reqCur === 'tons' || reqCur === 'scales') ? 'scales' : 'eggs';
  const reward = currency === 'scales' ? (fromFund ? Number(req.body?.rewardScales ?? req.body?.reward ?? 0) : toCoins(req.body?.rewardTons))
    : Math.floor(Number(req.body?.rewardEggs) || 0);
  // PKG-1212: с даты 12.12 новые объявления — только за золотые чешуйки или CROWN (зелёные из рекламы ушли,
  // в т.ч. служебный вход автопромо); до даты чешуек в рекламе ещё нет. Дата — settings.sw1212 (set-date.sh).
  if (currency === 'eggs' && swOn()) return res.status(400).json({ error: 'green_ads_closed', since: swAt(), allowed: ['crown'] });

  let instrList = [];
  let partnerBot = null;   // PARTNER-BOT 26.11
  if (!isContract && !AD_TYPES.includes(type)) return res.status(400).json({ error: 'bad_type', allowed: [...AD_TYPES, 'contract'] });
  // ATF ban lifted (Oleg 2026-09-27): ATF ads are allowed again — no source-level block.
  if (isContract) {
    if (desc.length < 3) return res.status(400).json({ error: 'bad_desc' });
    const ins = parseInstrImages(req.body?.instrImages);
    if (ins.error) return res.status(400).json({ error: ins.error, max: CONTRACT_MAX_INSTR });
    instrList = ins.list;
    if (autoCheck && answer.length < 1) return res.status(400).json({ error: 'bad_answer' });
    // The "start object" link is OPTIONAL for a contract task, but if given it must be
    // a Telegram link (Oleg: «пусть это так же будет только внутри ТГ») OR a direct image
    // URL (Oleg 2026-09-05 — shown as a thumbnail). Bot deep-links are allowed here too.
    if (link && !/^https:\/\/t\.me\/\S+/i.test(link) && !isImageUrl(link) && !isTonAppLink(link) && !(anySite && isWebLink(link))) return res.status(400).json({ error: 'bad_link' });
    // LINK-CLEAN 27.11: без ссылки, без адреса/@ника в описании и без скринов исполнителю некуда идти
    // («зайти в бот», а бота нет) — такое задание не принимаем.
    if (!link && !instrList.length && !/(?:https?:\/\/|t\.me\/|@\w{4,})/i.test(desc)) return res.status(400).json({ error: 'bad_link' });
  } else if (type === 'partner_bot') {
    // PARTNER-BOT 26.11.2026: только боты из белого списка (PARTNER_BOTS в events.js, сейчас @CleanPandaBot).
    // Ссылку с меткой задания (?start=bsk_<id>) сервер подставит сам после создания id.
    partnerBot = partnerBotOf(link);
    if (!partnerBot) return res.status(400).json({ error: 'partner_bot_not_allowed' });
  } else if (SOCIAL_LINK[type]) {
    // Instagram/TikTok follow ads (Oleg 2026-09-07): link must be the matching platform's
    // profile/page — same anti-scam intent as the t.me-only rule for Telegram ads.
    if (!SOCIAL_LINK[type].test(link)) return res.status(400).json({ error: 'bad_link_social', platform: type });
  } else {
    // Scam guard (owner/Oleg 2026-08-06): ONLY Telegram links — plus direct image URLs
    // (Oleg 2026-09-05), which are just pictures shown inline, not clickable scam pages.
    const tonApp = (isTonAppLink(link) || (anySite && isWebLink(link))) && (type === 'like' || type === 'comment') && verifyMode === 'manual';
    if (!/^https:\/\/t\.me\/\S+/i.test(link) && !isImageUrl(link) && !tonApp) return res.status(400).json({ error: 'bad_link' });
    // Bot ads blocked (Oleg 2026-08-23): only channel/chat links may be auto-published.
    if (type === 'bot' || isBotLink(link)) return res.status(400).json({ error: 'bot_ads_not_allowed' });
  }
  if (count < AD_MIN_COUNT) return res.status(400).json({ error: 'bad_count', min: AD_MIN_COUNT });
  if (currency === 'tons') {
    if (!(reward >= AD_MIN_TON && reward <= AD_MAX_TON)) return res.status(400).json({ error: 'bad_reward_ton', min: AD_MIN_TON, max: AD_MAX_TON });
  } else if (currency === 'scales') {   // ADS-SCALES: 10–10 000 чешуек за действие, целое
    if (scalesRewardBad(reward)) return res.status(400).json({ error: 'bad_reward_ton', min: AD_MIN_TON, max: AD_MAX_TON });
  } else if (isContract) {
    // Raised egg floor for contract tasks (50 base, +50/screenshot, +50/new-refs-only).
    const min = contractMinEggs(proofRequired, newRefsOnly);
    if (reward < min) return res.status(400).json({ error: 'bad_reward_contract', min });
  } else {
    if (reward < AD_MIN_REWARD) return res.status(400).json({ error: 'bad_reward', min: AD_MIN_REWARD });
  }
  const paid = paidEntryShortfall({ title, desc, proofSpec }, currency, reward);
  if (paid) return res.status(400).json({ error: 'reward_below_entry_cost', ...paid, currency: currency === 'eggs' ? 'eggs' : 'crown' });

  const mine =db.listTasks().filter(t => String(t.createdBy || '') === String(player.id) && (t.adStatus === 'pending' || t.adStatus === 'approved'));
  const maxOpen = String(player.id) === OWNER_ID ? AD_MAX_OPEN_OWNER : AD_MAX_OPEN_PER_USER;   // OWNER-PROMO
  if (mine.length >= maxOpen) return res.status(400).json({ error: 'too_many_ads', max: maxOpen });

  // Auto-verified comment ad: resolve the channel's linked discussion group and make
  // sure our bot is admin there BEFORE charging — otherwise the bot can't see comments.
  // Only COMMENT auto-verify needs the linked discussion group + bot admin there.
  // LIKE auto-verify has no such prerequisite (it uses the standard verify flow).
  let autoChatId = null, autoPostId = null;
  if (verifyMode === 'auto' && type === 'comment') {
    const { channel, postId } = parseChannelPost(link);
    if (!channel) return res.status(400).json({ error: 'auto_needs_channel_post' });
    const discussion = await getLinkedDiscussion(channel);
    if (!discussion) return res.status(400).json({ error: 'no_discussion_group' });
    if (!(await isBotAdminOfChat(discussion))) return res.status(400).json({ error: 'bot_not_in_discussion' });
    autoChatId = discussion;
    autoPostId = postId;
  }

  const cost = currency === 'tons' ? +(reward * count).toFixed(2) : reward * count;
  const sc = currency === 'scales' ? scalesCost(reward, count) : null;   // ADS-SCALES: бюджет + сбор 10%
  let updated;
  if (currency === 'tons') {
    // Рекламное такси теперь CROWN-native (Олег 2026-09-24): реклама «в CROWN» тратит
    // РЕАЛЬНЫЙ баланс CROWN игрока (`player.crown`), как рынок яиц/василисков. Старый
    // внутренний TON-баланс тут больше не используется — иначе рекламу нечем оплатить
    // (депозиты TON отключены). `rewardCurrency:'tons'` оставлен как есть — он и так
    // отображается как CROWN; суммы rewardTons/escrowTons теперь деноминированы в CROWN.
    if (gooberSpendable(player) < cost) return res.status(400).json({ error: 'not_enough_crown', need: cost, have: +(player.crown || 0).toFixed(2) });
    updated = db.updatePlayer(player.id, { crown: +((player.crown || 0) - cost).toFixed(2) });
  } else if (currency === 'scales') {   // ADS-SCALES: бюджет и сбор сразу с золотых чешуек
    const pl = db.getPlayer(player.id) || player;   // свежая запись (выше мог быть await)
    const have = adHave(pl, fromFund);
    if (have < sc.total) return res.status(400).json(fromFund ? { error: 'not_enough_scales', need: sc.total, have, fee: sc.fee }
      : { error: 'not_enough_crown', need: toCrown(sc.total), have: toCrown(have), fee: toCrown(sc.fee) });
    updated = db.updatePlayer(pl.id, { ...adPatch(pl, -sc.total, fromFund), ...(pl.scalesAdFirstAt ? {} : { scalesAdFirstAt: Math.floor(Date.now() / 1000) }) });
  } else if (req.ownerPromo) {   // PROMO-EGGS: служебный вход платит только рекламными яйцами
    ensurePromoGrant(); const pp = db.getPlayer(player.id);
    if ((pp.promoEggs || 0) < cost) return res.status(400).json({ error: 'not_enough_promo_eggs', need: cost, have: pp.promoEggs || 0 });
    updated = db.updatePlayer(pp.id, { promoEggs: (pp.promoEggs || 0) - cost });
  } else {
    if ((player.eggs || 0) < cost) return res.status(400).json({ error: 'not_enough_eggs', need: cost, have: player.eggs || 0 });
    updated = db.updatePlayer(player.id, { eggs: (player.eggs || 0) - cost });
  }

  const id = 'uad_' + crypto.randomBytes(6).toString('hex');
  const instrImages = instrList.length ? saveInstrImages(instrList) : [];
  // Auto-published live (Oleg 2026-08-23): no admin moderation step. Bot links were
  // already rejected above, so only channel/chat ads reach here.
  // Oleg 2026-09-28: любое CROWN-объявление рассылается в бота при публикации,
  // независимо от суммы. Для яичных объявлений порог сохраняется.
  // QUIET-1312 (Олег 13.12): наши автолайки (служебный вход, тип like, quiet:true) — без рассылки в личку. Чужих объявлений не касается.
  const quiet = !!req.ownerPromo && type === 'like' && req.body?.quiet === true;
  const willBroadcast = quiet ? false : (currency === 'tons' || currency === 'scales')   // ADS-SCALES: как CROWN — всегда
    ? true
    : cost >= AD_BROADCAST_MIN_EGGS && reward >= AD_BROADCAST_MIN_REWARD_EGGS;
  const rec = db.upsertTask(id, {
    type,
    title: title || AD_TITLES[type] || 'Задание',
    link: isContract ? (link || null) : partnerBot ? `https://t.me/${partnerBot.username}?start=bsk_${id}` : link,
    ...(partnerBot ? { partnerBot: partnerBot.key } : {}),   // PARTNER-BOT 26.11
    rewardCurrency: currency,
    ...(currency === 'tons' ? { rewardTons: reward } : currency === 'scales' ? { rewardScales: reward } : { rewardEggs: reward }),
    active: true,                  // Oleg 2026-08-23: auto-approve (no admin panel), bot links blocked above
    adStatus: 'approved',
    verifyMode,                    // 'manual' (screenshot proof) | 'auto' (bot / standard verify flow)
    ...(autoChatId ? { autoChatId, autoPostId } : {}),
    // Договорное задание по заказу: brief, "how to verify" text, flags, deadline, log.
    ...(isContract ? { desc, proofSpec, proofRequired, newRefsOnly, deadlineHours, submissions: [], ...(instrImages.length ? { instrImages } : {}), ...(autoCheck ? { autoCheck: true, answer } : {}) } : {}),
    createdBy: String(player.id),
    ...(currency === 'scales' && !fromFund ? { crownFunded: true } : {}),   // COINS-2212: оплачено с баланса CROWN, не из фонда
    budgetTotal: count,
    budgetLeft: count,
    ...(currency === 'tons' ? { escrowTons: cost } : currency === 'scales'
      ? { escrowScales: sc.budget, scalesLeft: sc.budget, feeUnit: sc.feeUnit, feeScales: sc.fee, feeLeft: sc.fee }   // ADS-SCALES
      : { escrowEggs: cost }),
    ...(req.ownerPromo && currency === 'eggs' ? { promoFunded: true } : {}),   // PROMO-EGGS
    ...(willBroadcast ? { broadcasted: true } : {}),
    createdAt: Math.floor(Date.now() / 1000),
  });
  // Big ads still get a one-time broadcast to all players (fire-and-forget).
  if (willBroadcast && adQualifiesForBroadcast(rec)) {
    broadcastAll(adBroadcastText(rec), { replyMarkup: taskOpenMarkup(rec.id) })
      .then(r => {
        console.log(`[ad-broadcast] ${rec.id}: sent=${r.sent} failed=${r.failed} total=${r.total}`);
        notifyPlayer(rec.createdBy, `📢 Ваше объявление «${rec.title}» опубликовано и разослано игрокам (${r.sent} чел.). Оно уже в разделе «Задания».`);
      })
      .catch(e => console.warn('[ad-broadcast]', e?.message));
  }
  res.json({ ok: true, ad: publicAd(rec), cost: sc ? toCrown(cost) : cost, currency: sc ? 'tons' : currency, ...(sc ? { fee: toCrown(sc.fee), total: toCrown(sc.total) } : {}), player: publicPlayer(updated), ...(req.ownerPromo ? { promoEggs: updated.promoEggs || 0 } : {}) });
});

// Cancel one of the caller's OWN ads (Oleg 2026-08-08). Only the author may cancel,
// and only ads still pending/approved (done/rejected/cancelled are final). The
// UNCLAIMED portion of the escrow (budgetLeft × reward-per-completion) is refunded;
// already-claimed rewards stay paid out. This spends no TON off any wallet — it only
// returns the advertiser's own up-front game-balance escrow.
router.post('/cancel', (req, res) => {
  const id = String(req.body?.adId || req.body?.id || '');
  const task = db.data.partnerTasks[id];
  if (!task || !task.adStatus) return res.status(404).json({ error: 'ad_not_found' });
  if (String(task.createdBy || '') !== String(req.telegramId)) return res.status(403).json({ error: 'not_your_ad' });
  if (task.adStatus !== 'pending' && task.adStatus !== 'approved') {
    return res.status(400).json({ error: 'not_cancelable', status: task.adStatus });
  }

  if (isScalesAd(task)) {   // ADS-SCALES: вернуть неизрасходованный бюджет и сбор; занятые слоты (пруф на проверке,
    // договорное в работе) держим до решения — потом остаток вернёт scalesReleaseSweep.
    const reserved = scalesReserved(task);
    const r = scalesRefund(task, reserved);
    db.upsertTask(task.id, { ...task, ...r.patch, active: false, adStatus: 'cancelled', budgetLeft: 0 });
    return res.json({ ok: true, status: 'cancelled', refunded: toCrown(r.refunded), refundedBudget: toCrown(r.budget), refundedFee: toCrown(r.fee),
      held: toCrown(r.patch.scalesLeft + r.patch.feeLeft), currency: 'tons', player: publicPlayer(db.getPlayer(req.telegramId)) });
  }
  const player = db.getPlayer(req.telegramId);
  const refundTon = task.rewardCurrency === 'tons';
  const perUnit = refundTon ? (task.rewardTons || 0) : (task.rewardEggs || 0);
  // ESCROW-FIX: пруфы на проверке и взятые договорные держат свой эскроу до решения (heldSlots)
  const heldSlots = Math.min(Math.max(0, task.budgetLeft ?? 0), efReserved(task));
  const left = Math.max(0, (task.budgetLeft ?? 0) - heldSlots);
  const refundAmt = refundTon ? +(perUnit * left).toFixed(6) : perUnit * left;
  if (player && refundAmt > 0) {
    db.updatePlayer(player.id, refundTon
      ? { crown: +((player.crown || 0) + refundAmt).toFixed(2) }   // CROWN-native ad-taxi (Олег 2026-09-24): refund real CROWN escrow
      : { [adEggField(task)]: (player[adEggField(task)] || 0) + refundAmt });   // PROMO-EGGS
  }
  db.upsertTask(task.id, { ...task, active: false, adStatus: 'cancelled', budgetLeft: 0, heldSlots });   // ESCROW-FIX
  const updated = db.getPlayer(req.telegramId);
  res.json({ ok: true, status: 'cancelled', refunded: refundAmt, currency: refundTon ? 'tons' : 'eggs', player: publicPlayer(updated) });
});

// Reprice one of the caller's OWN live ads (Oleg 2026-08-27: «долго лот стоит — хочется
// снизить ценник, чтобы быстрее пошло»). Only the author, only pending/approved ads.
// Changes the per-completion reward; the escrow held for the UNCLAIMED slots
// (budgetLeft × reward) is re-settled on the advertiser's OWN pre-escrowed game balance:
//   • price lowered → refund the freed eggs/internal-TON back to the advertiser;
//   • price raised  → charge the extra (must have the balance).
// Never touches a payout/deposit wallet — same money model as /place and /cancel.
// Blocked while a doer already started at the OLD price (pending manual proof or an
// in-flight contract taker): their reward is read at approval time, so decide those first.
router.post('/reprice', (req, res) => {
  const id = String(req.body?.adId || req.body?.id || '');
  const task = db.data.partnerTasks[id];
  if (!task || !task.adStatus) return res.status(404).json({ error: 'ad_not_found' });
  if (String(task.createdBy || '') !== String(req.telegramId)) return res.status(403).json({ error: 'not_your_ad' });
  if (task.adStatus !== 'pending' && task.adStatus !== 'approved') {
    return res.status(400).json({ error: 'not_repriceable', status: task.adStatus });
  }
  if (isScalesAd(task)) return repriceScales(req, res, task);   // ADS-SCALES
  // PKG-1212: объявление за зелёные после 12.12 дорабатывает внесённый бюджет — пополнять и переоценивать нельзя
  if (task.rewardCurrency !== 'tons' && !isScalesAd(task) && swOn()) return res.status(400).json({ error: 'green_ads_closed', since: swAt() });

  const isTon = task.rewardCurrency === 'tons';
  const oldReward = isTon ? (task.rewardTons || 0) : (task.rewardEggs || 0);
  const newReward = isTon
    ? +Number(req.body?.rewardTons ?? req.body?.reward ?? 0).toFixed(6)
    : Math.floor(Number(req.body?.rewardEggs ?? req.body?.reward) || 0);

  // Same floor/ceiling as placement, so a reprice can't dodge the min price.
  if (isTon) {
    if (!(newReward >= AD_MIN_TON && newReward <= AD_MAX_TON)) return res.status(400).json({ error: 'bad_reward_ton', min: AD_MIN_TON, max: AD_MAX_TON });
  } else if (isContractAd(task)) {
    const min = contractMinEggs(!!task.proofRequired, !!task.newRefsOnly);
    if (newReward < min) return res.status(400).json({ error: 'bad_reward_contract', min });
  } else {
    if (newReward < AD_MIN_REWARD) return res.status(400).json({ error: 'bad_reward', min: AD_MIN_REWARD });
  }
  if (newReward === oldReward) return res.status(400).json({ error: 'same_price' });
  const paid = paidEntryShortfall(task, isTon ? 'tons' : 'eggs', newReward);
  if (paid) return res.status(400).json({ error: 'reward_below_entry_cost', ...paid, currency: isTon ? 'crown' : 'eggs' });

  // Protect doers who already started at the old price.
  if (isManualAd(task) && (task.proofs || []).some(p => p.status === 'pending')) {
    return res.status(400).json({ error: 'has_pending_proofs' });
  }
  if (isContractAd(task) && contractReserved(task) > 0) {
    return res.status(400).json({ error: 'has_active_takers' });
  }

  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });

  const left = Math.max(0, task.budgetLeft ?? 0);
  // diff > 0 → price lowered → refund; diff < 0 → price raised → charge the extra.
  const diff = isTon ? +((oldReward - newReward) * left).toFixed(2) : (oldReward - newReward) * left;
  if (diff < 0) {
    const need = -diff;
    if (isTon) {   // CROWN-native ad-taxi (Олег 2026-09-24): charge/refund real CROWN
      if (gooberSpendable(player) < need) return res.status(400).json({ error: 'not_enough_crown', need, have: +(player.crown || 0).toFixed(2) });
      player = db.updatePlayer(player.id, { crown: +((player.crown || 0) - need).toFixed(2) });
    } else {
      const F = adEggField(task);   // PROMO-EGGS
      if ((player[F] || 0) < need) return res.status(400).json({ error: 'not_enough_eggs', need, have: player[F] || 0 });
      player = db.updatePlayer(player.id, { [F]: (player[F] || 0) - need });
    }
  } else if (diff > 0) {
    player = isTon
      ? db.updatePlayer(player.id, { crown: +((player.crown || 0) + diff).toFixed(2) })
      : db.updatePlayer(player.id, { [adEggField(task)]: (player[adEggField(task)] || 0) + diff });   // PROMO-EGGS
  }

  // Keep the recorded escrow in step with the money that actually moved.
  const newEscrow = isTon
    ? Math.max(0, +(((task.escrowTons || 0) - diff)).toFixed(2))
    : Math.max(0, (task.escrowEggs || 0) - diff);
  const rec = db.upsertTask(task.id, {
    ...task,
    ...(isTon ? { rewardTons: newReward, escrowTons: newEscrow } : { rewardEggs: newReward, escrowEggs: newEscrow }),
  });
  res.json({ ok: true, ad: publicAd(rec), reward: newReward, currency: isTon ? 'tons' : 'eggs', delta: diff, player: publicPlayer(player) });
});

// Top-up / EXTEND one of the caller's OWN ads (Oleg 2026-08-27: «хочется не закрывать
// объявление, а докинуть туда людей»). Instead of CANCELLING a finished ad and posting a
// NEW one — which the SAME people who already did it would see and re-send the same
// screenshots — the advertiser ADDS more completions (and may raise the per-completion
// reward) to the EXISTING ad. Players who already completed it stay in `tasksDone`, so
// they're never asked to repeat what they already did. A finished ad (adStatus 'done') is
// re-opened. Charges the advertiser's OWN pre-escrowed game balance for the added slots
// (+ any price bump applied to the still-unclaimed slots). Never touches a payout/deposit
// wallet — same money model as /place, /cancel and /reprice.
router.post('/topup', (req, res) => {
  const id = String(req.body?.adId || req.body?.id || '');
  const task = db.data.partnerTasks[id];
  if (!task || !task.adStatus) return res.status(404).json({ error: 'ad_not_found' });
  if (String(task.createdBy || '') !== String(req.telegramId)) return res.status(403).json({ error: 'not_your_ad' });
  // Only a live (pending/approved) or already-finished (done) ad can be extended;
  // cancelled/rejected/under_review ads are final.
  if (!['pending', 'approved', 'done'].includes(task.adStatus)) {
    return res.status(400).json({ error: 'not_topupable', status: task.adStatus });
  }
  if (isScalesAd(task)) return topupScales(req, res, task);   // ADS-SCALES
  // PKG-1212: объявление за зелёные после 12.12 дорабатывает внесённый бюджет — пополнять и переоценивать нельзя
  if (task.rewardCurrency !== 'tons' && !isScalesAd(task) && swOn()) return res.status(400).json({ error: 'green_ads_closed', since: swAt() });

  const add = Math.floor(Number(req.body?.addCompletions ?? req.body?.add) || 0);
  if (add < 1) return res.status(400).json({ error: 'bad_add', min: 1 });

  const isTon = task.rewardCurrency === 'tons';
  const oldReward = isTon ? (task.rewardTons || 0) : (task.rewardEggs || 0);
  // Reward is OPTIONAL — omit it (or send the same value) to just add people at the current
  // price. When sent, it applies to the added slots AND the still-unclaimed old slots.
  const rawReward = isTon ? (req.body?.rewardTons ?? req.body?.reward) : (req.body?.rewardEggs ?? req.body?.reward);
  const newReward = (rawReward === undefined || rawReward === null || rawReward === '')
    ? oldReward
    : (isTon ? +Number(rawReward).toFixed(6) : Math.floor(Number(rawReward) || 0));

  // Same floor/ceiling as placement/reprice, so a top-up can't dodge the min price.
  if (isTon) {
    if (!(newReward >= AD_MIN_TON && newReward <= AD_MAX_TON)) return res.status(400).json({ error: 'bad_reward_ton', min: AD_MIN_TON, max: AD_MAX_TON });
  } else if (isContractAd(task)) {
    const min = contractMinEggs(!!task.proofRequired, !!task.newRefsOnly);
    if (newReward < min) return res.status(400).json({ error: 'bad_reward_contract', min });
  } else {
    if (newReward < AD_MIN_REWARD) return res.status(400).json({ error: 'bad_reward', min: AD_MIN_REWARD });
  }
  const paid = paidEntryShortfall(task, isTon ? 'tons' : 'eggs', newReward);
  if (paid) return res.status(400).json({ error: 'reward_below_entry_cost', ...paid, currency: isTon ? 'crown' : 'eggs' });

  // A price CHANGE while a doer already started at the old price is unsafe (their reward is
  // read at approval time) — block it, as /reprice does. Just ADDING people is always safe.
  if (newReward !== oldReward) {
    if (isManualAd(task) && (task.proofs || []).some(p => p.status === 'pending')) {
      return res.status(400).json({ error: 'has_pending_proofs' });
    }
    if (isContractAd(task) && contractReserved(task) > 0) {
      return res.status(400).json({ error: 'has_active_takers' });
    }
  }

  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });

  const left = Math.max(0, task.budgetLeft ?? 0);
  // Escrow needed for ALL future unclaimed slots at the new price, minus what's already held
  // for the old unclaimed slots. charge > 0 → debit; charge < 0 → refund (price lowered a lot).
  const charge = isTon
    ? +((newReward * (left + add)) - (oldReward * left)).toFixed(2)
    : (newReward * (left + add)) - (oldReward * left);
  if (charge > 0) {
    if (isTon) {   // CROWN-native ad-taxi (Олег 2026-09-24): charge/refund real CROWN
      if (gooberSpendable(player) < charge) return res.status(400).json({ error: 'not_enough_crown', need: charge, have: +(player.crown || 0).toFixed(2) });
      player = db.updatePlayer(player.id, { crown: +((player.crown || 0) - charge).toFixed(2) });
    } else {
      const F = adEggField(task);   // PROMO-EGGS
      if ((player[F] || 0) < charge) return res.status(400).json({ error: 'not_enough_eggs', need: charge, have: player[F] || 0 });
      player = db.updatePlayer(player.id, { [F]: (player[F] || 0) - charge });
    }
  } else if (charge < 0) {
    const refund = -charge;
    player = isTon
      ? db.updatePlayer(player.id, { crown: +((player.crown || 0) + refund).toFixed(2) })
      : db.updatePlayer(player.id, { [adEggField(task)]: (player[adEggField(task)] || 0) + refund });   // PROMO-EGGS
  }

  const newLeft = left + add;
  const newTotal = (task.budgetTotal || 0) + add;
  const newEscrow = isTon
    ? Math.max(0, +(((task.escrowTons || 0) + charge)).toFixed(2))
    : Math.max(0, (task.escrowEggs || 0) + charge);
  // Re-open a finished ad; pending stays pending, otherwise it's live (approved).
  const nextStatus = task.adStatus === 'pending' ? 'pending' : 'approved';
  const rec = db.upsertTask(task.id, {
    ...task,
    ...(isTon ? { rewardTons: newReward, escrowTons: newEscrow } : { rewardEggs: newReward, escrowEggs: newEscrow }),
    budgetTotal: newTotal,
    budgetLeft: newLeft,
    active: newLeft > 0,
    adStatus: newLeft > 0 ? nextStatus : task.adStatus,
  });
  res.json({
    ok: true, ad: publicAd(rec), added: add, charge,
    reward: newReward, currency: isTon ? 'tons' : 'eggs',
    budgetLeft: newLeft, budgetTotal: newTotal, player: publicPlayer(player),
  });
});

// The caller's own placed ads + their moderation/budget status.
router.get('/my-ads', (req, res) => {
  const id = String(req.telegramId);
  const ads = db.listTasks()
    .filter(t => t.adStatus && String(t.createdBy || '') === id && !t.hiddenFromHistory)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map(t => ({ ...publicAd(t), report: adReport(t, adxIndex()) }));
  if (req.ownerPromo) { ensurePromoGrant(); const me = db.getPlayer(id) || {}; return res.json({ ads, sw1212: swState(), promoEggs: me.promoEggs || 0, eggs: me.eggs || 0, crown: me.crown || 0, goldScales: Math.floor(me.goldScales || 0) }); }   // PROMO-EGGS; PKG-1212: sw1212
  res.json({ ads, sw1212: swState() });   // PKG-1212
});

// Delete OLD ads from the advertiser's own history (Oleg 2026-09-16: галочки + удаление
// в истории заданий). This is a SOFT hide — we never destroy the task record (it carries
// escrow/ledger/proof references and may back the public task catalog). We only set
// `hiddenFromHistory` so the finished ad stops showing in the caller's «История».
// Guardrails: only the author, and only FINAL ads (done | rejected | cancelled).
// Live ads (pending/approved) must be cancelled first — you can't «delete» a running lot.
router.post('/my-ads/delete', (req, res) => {
  const me = String(req.telegramId);
  const raw = Array.isArray(req.body?.adIds) ? req.body.adIds
    : (req.body?.adId != null ? [req.body.adId] : []);
  const ids = [...new Set(raw.map(x => String(x || '')).filter(Boolean))];
  if (!ids.length) return res.status(400).json({ error: 'no_ids' });

  const FINAL = ['done', 'rejected', 'cancelled'];
  let deleted = 0;
  const skipped = [];
  for (const id of ids) {
    const task = db.data.partnerTasks[id];
    if (!task || !task.adStatus) { skipped.push({ id, reason: 'not_found' }); continue; }
    if (String(task.createdBy || '') !== me) { skipped.push({ id, reason: 'not_your_ad' }); continue; }
    if (!FINAL.includes(task.adStatus)) { skipped.push({ id, reason: 'not_final', status: task.adStatus }); continue; }
    if (task.hiddenFromHistory) { deleted++; continue; }
    db.upsertTask(task.id, { ...task, hiddenFromHistory: true });
    deleted++;
  }
  res.json({ ok: true, deleted, skipped });
});

// ── ESCROW-FIX (01.12.2026): выплата исполнителю только из эскроу ───────────────────────
// Эскроу яичного/CROWN-объявления = budgetLeft × награда, пока объявление открыто (pending/approved;
// under_review — эскроу тоже ещё на объявлении). Было: отмена возвращала рекламодателю и слоты, занятые
// пруфами на проверке и взятыми договорными, а их потом подтверждали (вручную или автоматом через 24 ч) —
// исполнителю платилось без эскроу. Теперь при отмене занятые слоты держатся в heldSlots до решения;
// подтверждение на закрытом объявлении платит только из heldSlots, без них — не платит. Решённые без
// оплаты слоты (отказ, просрочка, отказ исполнителя) возвращает рекламодателю efReleaseSweep раз в минуту.
// Объявления за золотые чешуйки ведут свой эскроу сами (патч «реклама за чешуйки») — здесь пропускаются.
const EF_OPEN = ['pending', 'approved'];
function efSkip(task) { return !task || !task.adStatus || task.rewardCurrency === 'scales'; }
function efReserved(task) {
  return (isManualAd(task) ? (task.proofs || []).filter(p => p.status === 'pending').length : 0)
    + (isContractAd(task) ? (task.submissions || []).filter(s => ['taken', 'submitted', 'rework', 'disputed'].includes(s.status)).length : 0);
}
function efCanPay(task) {
  if (efSkip(task)) return true;
  if (EF_OPEN.includes(task.adStatus) || task.adStatus === 'under_review') return (task.budgetLeft ?? 0) > 0;
  return (task.heldSlots || 0) > 0;
}
// После оплаты на закрытом объявлении: статус не меняем (раньше отменённое становилось done), удержанный слот −1.
function efAfterPay(orig, alreadyDone) {
  if (alreadyDone || efSkip(orig) || EF_OPEN.includes(orig.adStatus)) return;
  const fresh = db.data.partnerTasks[orig.id];
  if (!fresh) return;
  if (orig.adStatus === 'under_review') {
    db.upsertTask(orig.id, { ...fresh, adStatus: 'under_review', active: false, budgetLeft: Math.max(0, (orig.budgetLeft ?? 0) - 1) });
  } else {
    db.upsertTask(orig.id, { ...fresh, adStatus: orig.adStatus, active: false, budgetLeft: 0, heldSlots: Math.max(0, (orig.heldSlots || 0) - 1) });
  }
}
function efRefundAmount(task, slots) {
  const isTon = task.rewardCurrency === 'tons';
  const per = isTon ? (task.rewardTons || 0) : (task.rewardEggs || 0);
  return isTon ? +(per * slots).toFixed(2) : per * slots;
}
function efReleaseSweep() {
  for (const task of db.listTasks()) {
    if (efSkip(task) || !((task.heldSlots || 0) > 0)) continue;
    if (EF_OPEN.includes(task.adStatus) || task.adStatus === 'under_review') continue;
    const keep = Math.min(task.heldSlots, efReserved(task));
    const free = task.heldSlots - keep;
    if (free <= 0) continue;
    const amt = efRefundAmount(task, free);
    const adv = task.createdBy ? db.getPlayer(task.createdBy) : null;
    if (adv && amt > 0) {
      db.updatePlayer(adv.id, task.rewardCurrency === 'tons'
        ? { crown: +((adv.crown || 0) + amt).toFixed(2) }
        : { [adEggField(task)]: (adv[adEggField(task)] || 0) + amt });
    }
    db.upsertTask(task.id, { ...task, heldSlots: keep });
    const cur = task.rewardCurrency === 'tons' ? 'CROWN' : '🥚';
    console.log(`[escrow-fix] release ${task.id}: ${free} slot(s) = ${amt} ${cur} -> ${task.createdBy}`);
    if (adv && amt > 0) notifyPlayer(adv.id, `↩️ По закрытому объявлению «${task.title}» возвращён остаток: ${amt} ${cur}.`);
  }
}

// ── Deadline sweep (called from the poller) ────────────────────────────────────
// Two timers per contract submission (Oleg 2026-08-24):
//   • doer overdue  (taken/rework past deadlineAt)        → `expired`, slot re-opens,
//     screenshots dropped, doer told «не успели — не засчитано».
//   • advertiser overdue (submitted past reviewDeadlineAt) → AUTO-APPROVE (pay the doer),
//     «не успел проверить — засчитываем выполнение автоматом».
// Moves only the advertiser's own pre-escrowed internal balance (no wallet TON).
// Oleg 2026-10-04: «минимальные выполнения задания в CROWN за 5, всё что ниже — отмени».
// Any still-open CROWN ad priced below AD_MIN_TON is cancelled; the UNCLAIMED escrow
// (budgetLeft × reward) goes back to the advertiser's in-game CROWN balance, same money
// model as /cancel (no wallet movement). Ads with a report awaiting review are left for
// the normal approve/auto-approve flow and get cancelled on a later tick.
function cancelSubMinCrownAds(now) {
  for (const task of db.listTasks()) {
    if (task.rewardCurrency !== 'tons' || !task.createdBy) continue;
    if (task.adStatus !== 'pending' && task.adStatus !== 'approved') continue;
    const perUnit = Number(task.rewardTons) || 0;
    if (perUnit >= AD_MIN_TON) continue;
    const subs = Array.isArray(task.submissions) ? task.submissions.map(s => ({ ...s })) : null;
    if (subs && subs.some(s => s.status === 'submitted')) continue;
    if (isManualAd(task) && (task.proofs || []).some(p => p.status === 'pending')) continue;
    const heldSlots = Math.min(Math.max(0, task.budgetLeft ?? 0), (subs || []).filter(s => s.status === 'disputed').length);   // ESCROW-FIX
    const left = Math.max(0, (task.budgetLeft ?? 0) - heldSlots);
    const refundAmt = +(perUnit * left).toFixed(2);
    const adv = db.getPlayer(task.createdBy);
    if (adv && refundAmt > 0) db.updatePlayer(adv.id, { crown: +((adv.crown || 0) + refundAmt).toFixed(2) });
    for (const s of subs || []) {
      if (s.status !== 'taken' && s.status !== 'rework') continue;
      s.status = 'expired'; s.expiredAt = now;
      deleteSubmissionImages(s);
      notifyPlayer(s.playerId, `⛔ Задание «${task.title}» отменено: награда ниже минимума ${AD_MIN_TON} CROWN за выполнение.`);
    }
    db.upsertTask(task.id, { ...task, ...(subs ? { submissions: subs } : {}), active: false, adStatus: 'cancelled', budgetLeft: 0, heldSlots });   // ESCROW-FIX
    console.log(`[ad-min-crown] cancelled ${task.id} reward=${perUnit} left=${left} refund=${refundAmt} CROWN -> ${task.createdBy}`);
    notifyPlayer(task.createdBy, `⛔ Ваше объявление «${task.title}» отменено: минимальная награда теперь ${AD_MIN_TON} CROWN за выполнение.${refundAmt > 0 ? ` Остаток бюджета ${refundAmt} CROWN возвращён на баланс.` : ''}`);
  }
}

// ── ADS-SCALES (Олег 01.12.2026): объявления за золотые чешуйки ───────────────────
// Занятые слоты: ручной пруф на проверке + договорное в работе (их эскроу держим до решения).
function scalesReserved(task) {
  return (isManualAd(task) ? (task.proofs || []).filter(p => p.status === 'pending').length : 0)
    + (isContractAd(task) ? (task.submissions || []).filter(s => ['taken', 'submitted', 'rework', 'disputed'].includes(s.status)).length : 0);
}

// Пересчитать эскроу (бюджет + сбор) под новую цену и число слотов. Сколько держим сейчас —
// берём из фактических scalesLeft/feeLeft (а не из budgetLeft × цена), поэтому сходится до чешуйки.
function scalesResettle(task, newReward, slots) {
  const fu = feeUnitOf(newReward);
  const target = newReward * slots, targetFee = fu * slots;
  const held = Math.floor(task.scalesLeft || 0) + Math.floor(task.feeLeft || 0);
  return { fu, target, targetFee, charge: target + targetFee - held };   // charge > 0 — доплатить, < 0 — вернуть
}
// новая цена из запроса: rewardTons — CROWN, rewardScales — монетки (служебный вход)
const reqCoins = (b) => (b?.rewardScales != null && b.rewardScales !== '' ? Number(b.rewardScales) : (b?.rewardTons ?? b?.reward) == null || (b?.rewardTons ?? b?.reward) === '' ? null : toCoins(b.rewardTons ?? b.reward));   // COINS-2212
function scalesMove(player, charge, fund) {   // списать (charge > 0) или вернуть (charge < 0) монетки рекламодателю
  const have = adHave(player, fund);
  if (charge > 0 && have < charge) return { error: { error: 'not_enough_crown', need: toCrown(charge), have: toCrown(have) } };
  return { player: charge ? db.updatePlayer(player.id, adPatch(player, -charge, fund)) : player };
}

function repriceScales(req, res, task) {
  const oldReward = Math.floor(task.rewardScales || 0);
  const newReward = reqCoins(req.body) ?? 0;
  if (scalesRewardBad(newReward)) return res.status(400).json({ error: 'bad_reward_ton', min: AD_MIN_TON, max: AD_MAX_TON });
  if (newReward === oldReward) return res.status(400).json({ error: 'same_price' });
  const paid = paidEntryShortfall(task, 'scales', newReward);
  if (paid) return res.status(400).json({ error: 'reward_below_entry_cost', ...paid, currency: 'crown' });
  if (isManualAd(task) && (task.proofs || []).some(p => p.status === 'pending')) return res.status(400).json({ error: 'has_pending_proofs' });
  if (isContractAd(task) && contractReserved(task) > 0) return res.status(400).json({ error: 'has_active_takers' });
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const left = Math.max(0, task.budgetLeft ?? 0);
  const r = scalesResettle(task, newReward, left);
  const mv = scalesMove(player, r.charge, isFundAd(task));
  if (mv.error) return res.status(400).json(mv.error);
  const rec = db.upsertTask(task.id, {
    ...task, rewardScales: newReward, feeUnit: r.fu,
    escrowScales: Math.floor(task.escrowScales || 0) + r.target - Math.floor(task.scalesLeft || 0),
    feeScales: Math.floor(task.feeScales || 0) + r.targetFee - Math.floor(task.feeLeft || 0),
    scalesLeft: r.target, feeLeft: r.targetFee,
  });
  // delta > 0 — вернули рекламодателю, < 0 — доплатил (как у других валют)
  res.json({ ok: true, ad: publicAd(rec), reward: toCrown(newReward), currency: 'tons', delta: toCrown(-r.charge), player: publicPlayer(mv.player) });
}

function topupScales(req, res, task) {
  const add = Math.floor(Number(req.body?.addCompletions ?? req.body?.add) || 0);
  if (add < 1) return res.status(400).json({ error: 'bad_add', min: 1 });
  const oldReward = Math.floor(task.rewardScales || 0);
  const newReward = reqCoins(req.body) ?? oldReward;
  if (scalesRewardBad(newReward)) return res.status(400).json({ error: 'bad_reward_ton', min: AD_MIN_TON, max: AD_MAX_TON });
  const paid = paidEntryShortfall(task, 'scales', newReward);
  if (paid) return res.status(400).json({ error: 'reward_below_entry_cost', ...paid, currency: 'crown' });
  if (newReward !== oldReward) {
    if (isManualAd(task) && (task.proofs || []).some(p => p.status === 'pending')) return res.status(400).json({ error: 'has_pending_proofs' });
    if (isContractAd(task) && contractReserved(task) > 0) return res.status(400).json({ error: 'has_active_takers' });
  }
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const left = Math.max(0, task.budgetLeft ?? 0);
  const r = scalesResettle(task, newReward, left + add);
  const mv = scalesMove(player, r.charge, isFundAd(task));
  if (mv.error) return res.status(400).json(mv.error);
  const newLeft = left + add, newTotal = (task.budgetTotal || 0) + add;
  const nextStatus = task.adStatus === 'pending' ? 'pending' : 'approved';
  const rec = db.upsertTask(task.id, {
    ...task, rewardScales: newReward, feeUnit: r.fu,
    escrowScales: Math.floor(task.escrowScales || 0) + r.target - Math.floor(task.scalesLeft || 0),
    feeScales: Math.floor(task.feeScales || 0) + r.targetFee - Math.floor(task.feeLeft || 0),
    scalesLeft: r.target, feeLeft: r.targetFee,
    budgetTotal: newTotal, budgetLeft: newLeft, active: newLeft > 0, adStatus: newLeft > 0 ? nextStatus : task.adStatus,
  });
  res.json({ ok: true, ad: publicAd(rec), added: add, charge: toCrown(r.charge), reward: toCrown(newReward), currency: 'tons',
    budgetLeft: newLeft, budgetTotal: newTotal, player: publicPlayer(mv.player) });
}

// Закрытое объявление (отменено/выполнено/отклонено), у которого остался эскроу от занятых слотов:
// когда слоты решены (пруф отклонён, договорное истекло) — возвращаем остаток рекламодателю.
function scalesReleaseSweep() {
  for (const task of db.listTasks()) {
    if (!isScalesAd(task) || task.adStatus === 'pending' || task.adStatus === 'approved') continue;
    if (!((task.scalesLeft || 0) > 0 || (task.feeLeft || 0) > 0)) continue;
    const r = scalesRefund(task, scalesReserved(task));
    if (r.budget + r.fee <= 0) continue;
    db.upsertTask(task.id, { ...task, ...r.patch });
    console.log(`[ads-scales] release ${task.id}: +${r.refunded} coins (0.01 CROWN) -> ${task.createdBy}`);
    if (r.refunded > 0) notifyPlayer(task.createdBy, `↩️ По закрытому объявлению «${task.title}» возвращён остаток: ${curLabel(task, r.refunded)}.`);
  }
}

// ── PKG-1212: ВАРИАНТ «авто-отмена объявлений за зелёные с возвратом остатка» ─────────────────────────────
// По умолчанию ВЫКЛ (settings.sw1212.eggAdsAutoCancel !== true): старые объявления за зелёные дорабатывают бюджет.
// Включённый флаг после даты раз в минуту (contractSweep) отменяет каждое живое объявление за зелёные ровно как
// кнопка «Отменить» (ESCROW-FIX): свободные слоты × награда возвращаются рекламодателю (рекламные — в promoEggs),
// слоты с пруфом на проверке / взятым договорным держат эскроу до решения (heldSlots, потом efReleaseSweep вернёт).
function sw1212EggAdsAutoCancel() {
  if (!eggAdsAutoCancelOn()) return 0;
  let n = 0;
  for (const task of db.listTasks()) {
    if (!task || (task.adStatus !== 'pending' && task.adStatus !== 'approved')) continue;
    if (task.rewardCurrency === 'tons' || isScalesAd(task)) continue;
    const heldSlots = Math.min(Math.max(0, task.budgetLeft ?? 0), efReserved(task));
    const left = Math.max(0, (task.budgetLeft ?? 0) - heldSlots);
    const refund = Math.floor(task.rewardEggs || 0) * left;
    const F = adEggField(task);
    const adv = task.createdBy ? db.getPlayer(task.createdBy) : null;
    if (adv && refund > 0) db.updatePlayer(adv.id, { [F]: (adv[F] || 0) + refund });
    db.upsertTask(task.id, { ...task, active: false, adStatus: 'cancelled', budgetLeft: 0, heldSlots, cancelledBy: 'sw1212' });
    if (adv) notifyPlayer(adv.id, `↩️ С 12.12 реклама за зелёные яйца закрыта. Объявление «${task.title}» остановлено, остаток бюджета возвращён: ${refund} 🥚${heldSlots ? ` (ещё ${heldSlots} выполн. на проверке — их доля вернётся после решения)` : ''}.\n↩️ Green-egg ads closed on Dec 12. Your ad «${task.title}» was stopped, ${refund} 🥚 returned.`);
    console.log(`[sw1212] auto-cancel ${task.id} by ${task.createdBy}: +${refund} ${F}, held ${heldSlots}`);
    n++;
  }
  return n;
}

export function contractSweep() {
  const now = Math.floor(Date.now() / 1000);
  try { cancelSubMinCrownAds(now); } catch (e) { console.warn('[ad-min-crown]', e?.message); }
  try { scalesReleaseSweep(); } catch (e) { console.warn('[ads-scales] release', e?.message); }   // ADS-SCALES
  try { sw1212EggAdsAutoCancel(); } catch (e) { console.warn('[sw1212] auto-cancel', e?.message); }   // PKG-1212
  try { efReleaseSweep(); } catch (e) { console.warn('[escrow-fix] release', e?.message); }   // ESCROW-FIX
  for (const task of db.listTasks()) {
    if (!isContractAd(task)) continue;
    // Страховка: закрытое объявление, ошибочно оставшееся active, убираем из ленты.
    if (task.active && ['cancelled', 'rejected', 'blocked', 'done'].includes(task.adStatus)) {
      db.upsertTask(task.id, { ...task, active: false, budgetLeft: 0 });
      continue;
    }
    const raw = task.submissions;
    if (!Array.isArray(raw) || !raw.length) continue;
    const subs = raw.map(s => ({ ...s }));
    let changed = false;
    let closed = false;
    for (let i = 0; i < subs.length; i++) {
      const s = subs[i];
      if ((s.status === 'taken' || s.status === 'rework') && s.deadlineAt && now > s.deadlineAt) {
        s.status = 'expired'; s.expiredAt = now;
        deleteSubmissionImages(s);
        changed = true;
        notifyPlayer(s.playerId, `⌛ Время на выполнение договорного задания «${task.title}» истекло — задание не засчитано.`);
      } else if (s.status === 'submitted' && s.reviewDeadlineAt && now > s.reviewDeadlineAt && !closed) {
        // Auto-approve the FIRST overdue report this pass; persist immediately (it may
        // close the ad). Remaining overdue reports get picked up on the next tick.
        const r = applyContractApproval(task, subs, i, { auto: true });
        changed = false;   // applyContractApproval already persisted the task
        closed = true;
        if (r.ok) notifyPlayer(task.createdBy, `⏱ Вы не проверили отчёт по «${task.title}» за 24 часа — выполнение засчитано исполнителю автоматически.`);
        break;
      }
    }
    if (changed && !closed) db.upsertTask(task.id, { ...task, submissions: subs });
  }
}

export default router;
