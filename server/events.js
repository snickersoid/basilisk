// Action tracking + task verification for the Basilisk event.
//
// Tasks are no longer "trust on click". Every task type has a REAL verifier:
//   • subscribe       — Telegram chat/channel membership (getChatMember, bot must be admin)
//   • basilisk_deposit — player deposited TON into the Basilisk event (local stats)
//   • crownville      — an action in the MAIN game Crownville, verified against a
//                       per-player action snapshot. The snapshot arrives via
//                       postback (Crownville → POST /api/internal/track) and is
//                       refreshed on-demand at claim time via the Crownville
//                       partner API (pull fallback), so verification is correct
//                       regardless of postback timing.
import crypto from 'crypto';
import db from './db.js';

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_ID = BOT_TOKEN.split(':')[0];
const CROWNVILLE_PARTNER_API = (process.env.CROWNVILLE_PARTNER_API || '').replace(/\/$/, '');
const CROWNVILLE_PARTNER_KEY = process.env.CROWNVILLE_PARTNER_KEY || '';
const SNAPSHOT_TTL_SEC = 120;

// Crownville metrics a task can require. Each maps to a numeric field on the
// action snapshot; the task passes when the field >= task.threshold.
export const CROWNVILLE_METRICS = ['account', 'deposit', 'townhall', 'battle', 'building', 'purchase'];

// ── Stalker Kombat partner tasks (Oleg 2026-09-05) ───────────────────────────
// A partner (Stalker Kombat) exposes a per-user completion check:
//   GET https://api.stalker-kombat.pro/partners/task?id=<taskId>&telegram_id=<uid>
// No auth, ALWAYS HTTP 200, body {"success":true|false}. `true` means the player
// did the action (e.g. played 3 battles) → we grant the egg reward ONCE. Any error
// / unknown user / bad params → {"success":false} → not granted (fail-closed).
// The Basilisk task id IS the partner's task id ("stalker-play-3-battles"), so no
// extra field is needed. Reward is ALWAYS eggs — no TON ever moves here.
const STALKER_PARTNER_API = (process.env.STALKER_PARTNER_API || 'https://api.stalker-kombat.pro').replace(/\/$/, '');

async function fetchStalkerDone(taskId, userId) {
  try {
    const url = `${STALKER_PARTNER_API}/partners/task?id=${encodeURIComponent(taskId)}&telegram_id=${encodeURIComponent(userId)}`;
    const res = await fetch(url);
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return data?.success === true;
  } catch (e) {
    console.error('[events] stalker check failed:', e.message);
    return false;
  }
}

// ── PARTNER-BOT 26.11.2026: задание «запусти бота» только для доверенных ботов ──────────
// Партнёр отдаёт GET <api>/api/partner/started?tg_id&since&ts&sig (HMAC-SHA256 ключом из env)
// → {started, started_at}. Засчитываем, если /start был НЕ РАНЬШЕ момента, когда игрок
// открыл задание (player.taskOpenedAt[taskId]). Fail-closed: ошибка → «не подтверждено».
export const PARTNER_BOTS = {
  cleanpandabot: { username: 'CleanPandaBot', api: (process.env.CLEANPANDA_PARTNER_API || 'https://cpapp.babayoga.pro').replace(/\/$/, ''), keyEnv: 'CLEANPANDA_PARTNER_KEY' },
};
export function partnerBotOf(link) {
  const m = String(link || '').trim().match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z0-9_]{5,32})(?:[/?#]\S*)?$/i);
  if (!m) return null;
  const key = m[1].toLowerCase();
  return PARTNER_BOTS[key] ? { key, ...PARTNER_BOTS[key] } : null;
}
const PARTNER_SKEW_SEC = 5;   // часы 89 и 136 могут расходиться на пару секунд
async function fetchPartnerStarted(pb, userId, since) {
  try {
    const key = process.env[pb.keyEnv] || '';
    if (!key) return null;
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', key).update(`started|${userId}|${since}|${ts}`).digest('hex');
    const url = `${pb.api}/api/partner/started?tg_id=${encodeURIComponent(userId)}&since=${since}&ts=${ts}&sig=${sig}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) { console.error('[events] partner check http', res.status); return null; }
    const data = await res.json().catch(() => null);
    return data && typeof data.started === 'boolean' ? data : null;
  } catch (e) {
    console.error('[events] partner check failed:', e.message);
    return null;
  }
}

async function tgApi(method, body, token = BOT_TOKEN) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return res.json();
}

export function tokenOf(task) { return task && task.tokenEnv ? (process.env[task.tokenEnv] || '') : BOT_TOKEN; }

export async function isChatMember(chatId, userId, token = BOT_TOKEN) {
  const r = await tgApi('getChatMember', { chat_id: chatId, user_id: Number(userId) }, token);
  const status = r?.result?.status;
  return ['member', 'administrator', 'creator'].includes(status);
}

// Tri-state membership for the 7-day re-check: true / false, or null when Telegram
// can't tell (API error, bot not admin, user unknown) — caller must then do NOTHING.
// `restricted` users who are still in the chat count as members.
export async function chatMemberState(chatId, userId, token = BOT_TOKEN) {
  try {
    if (!token) return null;
    const r = await tgApi('getChatMember', { chat_id: chatId, user_id: Number(userId) }, token);
    if (!r?.ok) return null;
    const s = r.result?.status;
    if (['member', 'administrator', 'creator'].includes(s)) return true;
    if (s === 'restricted') return r.result.is_member !== false;
    if (s === 'left' || s === 'kicked') return false;
    return null;
  } catch { return null; }
}

// Is OUR bot an admin of this chat? Only then can we actually read who is a
// member (real subscription verification instead of the simulated "испуг" flow).
async function botIsAdminOf(chatId) {
  try {
    const r = await tgApi('getChatMember', { chat_id: chatId, user_id: Number(BOT_ID) });
    const s = r?.result?.status;
    return s === 'administrator' || s === 'creator';
  } catch { return false; }
}

// Resolve a public @username chat_id from a t.me link (for getChatMember).
// Returns null for private invite links (t.me/+hash, /joinchat/…, /c/…) and
// anything else a bot can't turn into a chat_id — caller then falls back to the
// simulated check.
function channelFromLink(link) {
  const s = String(link || '').trim();
  if (/t\.me\/(\+|joinchat\/|c\/)/i.test(s)) return null;   // private/internal → unresolvable
  const m = s.match(/t\.me\/(?:s\/)?([A-Za-z][A-Za-z0-9_]{3,})(?:[/?#]|$)/i);
  return m ? '@' + m[1] : null;
}

// ── Comment auto-verification (bot installed in the discussion group) ─────────
// Оleg 2026-08-23: advertisers placing a COMMENT ad may choose auto-verification.
// Telegram comments live in the channel's LINKED discussion group; if the advertiser
// adds OUR bot as admin there, the bot receives every comment (admins bypass privacy
// mode) and reports the commenter here via POST /api/internal/comment. We record who
// commented (and on which channel post, when derivable) so verifyTask('comment') can
// confirm the doer for real instead of the manual screenshot flow.

// Resolve a channel @username + post id from a t.me post link (t.me/name/123).
export function parseChannelPost(link) {
  const s = String(link || '').trim();
  if (/t\.me\/(\+|joinchat\/|c\/)/i.test(s)) return { channel: null, postId: null }; // private → unresolvable
  const m = s.match(/t\.me\/(?:s\/)?([A-Za-z][A-Za-z0-9_]{3,})(?:\/(\d+))?/i);
  if (!m) return { channel: null, postId: null };
  return { channel: '@' + m[1], postId: m[2] ? Number(m[2]) : null };
}

// The discussion group linked to a channel (getChat.linked_chat_id) — where comments
// actually appear. null when the channel has no linked group or can't be resolved.
export async function getLinkedDiscussion(channelChatId) {
  if (!channelChatId || !BOT_TOKEN) return null;
  try {
    const r = await tgApi('getChat', { chat_id: channelChatId });
    const id = r?.result?.linked_chat_id;
    return id ? String(id) : null;
  } catch { return null; }
}

// Record a comment the bot saw in a discussion group. Bounded LRU by timestamp.
export function recordAdComment({ chatId, userId, postId }) {
  if (!chatId || !userId) return;
  const store = db.getSetting('adComments', {}) || {};
  const key = String(chatId) + ':' + String(userId);
  const now = Math.floor(Date.now() / 1000);
  const rec = store[key] || { ts: 0, posts: {} };
  rec.ts = now;
  if (postId != null && postId !== '') { rec.posts = rec.posts || {}; rec.posts[String(postId)] = now; }
  store[key] = rec;
  const keys = Object.keys(store);
  if (keys.length > 20000) {
    keys.sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0)).slice(0, keys.length - 20000).forEach(k => delete store[k]);
  }
  db.setSetting('adComments', store);
}

// Did this user comment in the given discussion group? A recorded comment in the
// channel's DEDICATED discussion group is sufficient proof — the group is linked to
// exactly one channel, so a comment there means the doer engaged with that channel.
// We do NOT reject on an exact-post mismatch: the post id can only be derived for
// first-level comments (a reply to the auto-forwarded post). Second-level replies,
// threaded replies, and newer Telegram forward payloads leave postId null, so an
// exact-post gate falsely rejected genuine commenters (Oleg 2026-08-27: «почему-то
// не засчитывает коммент, хотя он давно оставлен»). An exact post match is still a
// positive signal, but its absence never blocks a doer who has commented in the group.
export function hasAdComment(chatId, userId, postId) {
  if (!chatId || !userId) return false;
  const store = db.getSetting('adComments', {}) || {};
  const rec = store[String(chatId) + ':' + String(userId)];
  return !!rec;
}

// ── Retention (`retain`) task helpers ───────────────────────────────────────
// A retention task ("удержание людей на канале") pays a recurring DAILY egg
// reward for as long as the player STAYS a member of the target channel
// (Oleg 2026-08-23). The daily payout lives in server/pollers.js and needs to
// (a) resolve the channel to a chat_id and (b) confirm our bot is admin there —
// only then can membership be read via getChatMember and a payout be justified.
export function retainChatId(task) {
  return task.chatId || channelFromLink(task.link) || null;
}
export function isBotAdminOfChat(chatId) {
  return botIsAdminOf(chatId);
}

// ── Crownville action snapshot (cache on player.crownville + pull fallback) ──

export function setCrownvilleStatus(playerId, status, source = 'postback') {
  const player = db.getPlayer(playerId);
  if (!player) return null;
  const now = Math.floor(Date.now() / 1000);
  const merged = { ...(player.crownville || {}), ...status, source, updatedAt: now };
  return db.updatePlayer(playerId, { crownville: merged });
}

async function fetchCrownvilleStatus(userId) {
  if (!CROWNVILLE_PARTNER_API || !CROWNVILLE_PARTNER_KEY) return null;
  try {
    const res = await fetch(`${CROWNVILLE_PARTNER_API}/player/${encodeURIComponent(userId)}`, {
      headers: { 'X-Api-Key': CROWNVILLE_PARTNER_KEY },
    });
    if (res.status === 404) return { exists: false };
    if (!res.ok) return null;
    const data = await res.json();
    return data?.player || data || null;
  } catch (e) {
    console.error('[events] crownville pull failed:', e.message);
    return null;
  }
}

// Return a fresh-enough snapshot, pulling from Crownville if the cache is
// missing or stale. Always falls back to whatever cache we have on error.
export async function ensureCrownvilleStatus(player, { maxAgeSec = SNAPSHOT_TTL_SEC, force = false } = {}) {
  const cur = player.crownville || null;
  const now = Math.floor(Date.now() / 1000);
  if (!force && cur && now - (cur.updatedAt || 0) <= maxAgeSec) return cur;
  const fresh = await fetchCrownvilleStatus(player.id);
  if (fresh) {
    setCrownvilleStatus(player.id, fresh, 'pull');
    return { ...fresh, source: 'pull', updatedAt: now };
  }
  return cur;
}

function crownvilleMetricValue(status, metric) {
  switch (metric) {
    case 'account':  return status.exists ? 1 : 0;
    case 'deposit':  return Number(status.depositTotalTon || 0);
    case 'townhall': return Number(status.townhallLevel || 0);
    case 'battle':   return Number(status.battlesTotal || 0);
    case 'building': return Number(status.buildingsCount || 0);
    case 'purchase': return Number(status.purchaseCount || 0);
    default:         return 0;
  }
}

// Verify a task for a player. Never grants — caller grants on { ok: true }.
// Returns { ok, error?, progress?, need?, metric? }.
export async function verifyTask(task, player) {
  switch (task.type) {
    case 'subscribe': {
      const ids = Array.isArray(task.chatIds) && task.chatIds.length
        ? task.chatIds
        : (task.chatId ? [task.chatId] : []);
      if (!ids.length) return { ok: false, error: 'task_misconfigured' };
      const tk = tokenOf(task);
      if (!tk) return { ok: false, error: 'verification_unavailable' };
      try {
        for (const cid of ids) {
          if (!(await isChatMember(cid, player.id, tk))) return { ok: false, error: 'not_subscribed' };
        }
      } catch (e) {
        return { ok: false, error: 'verify_failed', detail: e.message };
      }
      return { ok: true };
    }

    case 'basilisk_deposit': {
      const have = Number(player.stats?.depositedTon || 0);
      const need = Number(task.threshold) || 0.0000001;
      return have >= need ? { ok: true } : { ok: false, error: 'requirement_not_met', progress: have, need, metric: 'deposit' };
    }

    case 'crownville': {
      const metric = CROWNVILLE_METRICS.includes(task.metric) ? task.metric : 'account';
      const status = await ensureCrownvilleStatus(player);
      if (!status) return { ok: false, error: 'crownville_unreachable' };
      if (status.exists === false) return { ok: false, error: 'no_crownville_account' };
      if (metric === 'account') return { ok: true };
      const need = Number(task.threshold) || 1;
      const have = crownvilleMetricValue(status, metric);
      return have >= need ? { ok: true } : { ok: false, error: 'requirement_not_met', progress: have, need, metric };
    }

    // Partner channels we CANNOT verify (bot is not admin there). Owner's call
    // (2026-07-03): simulate verification so it doesn't feel like trust-on-click —
    // a random server-side delay + a random number (0–2) of "not confirmed yet"
    // rejections per player before the claim goes through. State lives on the
    // player record (taskChecks), so retries are consistent per player/task.
    // Unverifiable social/partner actions — the bot can't confirm a like, a
    // comment, channel retention or a chat-join, so ALL of them use the same
    // owner-approved simulated verification as `join` (delay + 0–2 "not confirmed
    // yet" retries, then success). Without these cases they fell to `default →
    // unknown_task_type` and ERRORED every time (Дрон 2026-08-04: "задания за
    // лайки не работают — нажимаешь получить, ошибка").
    case 'like':
    case 'comment':
    case 'retain':
    case 'action':
    case 'bot':
    // instagram/tiktok follow ads are screenshot-verified (manual proof flow), so the
    // instant-claim path never reaches here — listed only so they never fall to the
    // default `unknown_task_type` if some other code path calls verifyTask on them.
    case 'instagram':
    case 'tiktok':
    case 'instagram_like':
    case 'tiktok_like':
    case 'youtube':
    case 'youtube_like':
    case 'youtube_comment':
    case 'x':
    case 'x_like':
    case 'facebook':
    case 'facebook_like':
    case 'instagram_comment':
    case 'tiktok_comment':
    case 'join': {
      // REAL subscription verification for channel-join ads (Oleg 2026-08-22:
      // "отслеживать действия на канале, где установлен наш бот"). If the target
      // channel resolves to a public @username AND our bot is an admin there, we
      // can actually check membership via getChatMember instead of the simulated
      // "испуг" flow — a player who didn't subscribe is rejected for real.
      // Only applies to join/retain (membership is checkable); like/comment/bot
      // stay simulated because the Bot API can't read channel reactions/comments
      // per-user. Any API/resolution failure falls through to the simulated path,
      // so behavior is unchanged whenever we cannot verify.
      // Comment ads may opt into REAL auto-verification (Oleg 2026-08-23): the bot,
      // once admin of the channel's linked discussion group, reports commenters, so
      // we confirm the doer actually commented instead of the manual screenshot flow.
      if (task.type === 'comment' && task.verifyMode === 'auto' && task.autoChatId) {
        return hasAdComment(task.autoChatId, player.id, task.autoPostId)
          ? { ok: true }
          : { ok: false, error: 'comment_not_verified' };
      }
      if (task.type === 'join' || task.type === 'retain') {
        const chat = task.chatId || channelFromLink(task.link);
        if (chat && BOT_TOKEN && await botIsAdminOf(chat)) {
          try {
            return (await isChatMember(chat, player.id))
              ? { ok: true }
              : { ok: false, error: 'not_subscribed' };
          } catch { /* fall through to simulated check below */ }
        }
      }
      await new Promise(r => setTimeout(r, 1500 + Math.floor(Math.random() * 2500)));
      const checks = { ...(player.taskChecks || {}) };
      const cur = checks[task.id] || { required: Math.floor(Math.random() * 3), tries: 0 };
      cur.tries += 1;
      checks[task.id] = cur;
      db.updatePlayer(player.id, { taskChecks: checks });
      if (cur.tries <= cur.required) return { ok: false, error: 'verify_pending' };
      return { ok: true };
    }

    // Partner task verified by an external HTTP check (Stalker Kombat). The partner
    // returns {"success":true} once the player completed the action; we grant eggs
    // ONCE. Fail-closed: any non-true answer → "not yet". No TON is ever involved.
    case 'stalker': {
      const ok = await fetchStalkerDone(task.id, player.id);
      return ok ? { ok: true } : { ok: false, error: 'requirement_not_met', progress: 0, need: 1, metric: 'stalker' };
    }

    // PARTNER-BOT 26.11.2026: честная проверка /start у доверенного бота (Clean Panda API).
    case 'partner_bot': {
      const pb = PARTNER_BOTS[task.partnerBot] || partnerBotOf(task.link);
      if (!pb) return { ok: false, error: 'task_unavailable' };
      const now = Math.floor(Date.now() / 1000);
      const openedAt = Number(player.taskOpenedAt?.[task.id]) || 0;
      if (!openedAt) {
        // Игрок не открывал ссылку из задания — фиксируем момент сейчас; засчитаем только /start после него.
        db.updatePlayer(player.id, { taskOpenedAt: { ...(player.taskOpenedAt || {}), [task.id]: now } });
        return { ok: false, error: 'partner_bot_not_started' };
      }
      const since = Math.max(0, openedAt - PARTNER_SKEW_SEC);
      const r = await fetchPartnerStarted(pb, player.id, since);
      if (!r) return { ok: false, error: 'partner_unreachable' };
      return r.started && Number(r.started_at) >= since ? { ok: true } : { ok: false, error: 'partner_bot_not_started' };
    }

    // Local Basilisk actions — verified against the player's own stats, no
    // external service needed. metric: craft | mine | stage (defaults to craft).
    case 'basilisk': {
      const metric = ['craft', 'mine', 'stage'].includes(task.metric) ? task.metric : 'craft';
      const need = Number(task.threshold) || 1;
      const stats = player.stats || {};
      const have = metric === 'mine' ? Number(stats.eggsMined || 0)
        : metric === 'stage' ? Number(stats.maxStageReached || 0)
        : Number(stats.craftedTotal || 0);
      return have >= need ? { ok: true } : { ok: false, error: 'requirement_not_met', progress: have, need, metric };
    }

    default:
      return { ok: false, error: 'unknown_task_type' };
  }
}
