// Event ranking (Э5) + TON prize distribution.
//
// Ranking metric (default): highest basilisk stage ever reached
// (stats.maxStageReached, with a fallback to the current held max). Tie-breaks,
// in order: reached Platinum earlier -> more Platinums held -> more eggs mined.
//
// Prize model: top-N by rank receive a TON payout, credited to the player's
// in-event balance (player.tons), which they withdraw via the normal safe
// queue. The prize table lives in settings.eventPrizeConfig (admin-editable),
// so amounts/places are owner-set with no redeploy.
//
// Idempotency: the final snapshot (settings.eventRanking) is taken once at the
// finale; prize payout (settings.eventPrizesPaid) is guarded so it can never
// double-pay.
import db from './db.js';
import { stageToTier, stageLabel, eggsPerHour, commonEggCost, TOP_STAGE } from './config.js';
import { productionPerHour } from './economy.js';
import { FRIENDS_CONTEST } from './referral.js';

// "Доход по добытым яйцам" (owner+Дрон 2026-07-14): convert a player's ALL-TIME mined eggs into
// basilisks built to the apex (Legend III / TOP_STAGE) and report the eggs/HOUR those would produce.
// Highest stage = most production per egg (income-positive 2→1 merges, growth 2.2 > ratio 2), so this
// is the optimal build. It reflects total farm, doesn't drop when eggs are spent on merges/Hydra, and
// is expressed as a доход/час figure. Monotonic in eggsMined → same fair order. cc (craft cost) is
// global, so it's identical for everyone at a given moment.
function farmIncomeFactor() {
  const cc = commonEggCost(db.counterC()) || 1;
  return eggsPerHour(TOP_STAGE) / (Math.pow(2, TOP_STAGE - 1) * cc); // production per mined egg at apex
}

const RANKING_KEY = 'eventRanking';
const PRIZE_CONFIG_KEY = 'eventPrizeConfig';
const PRIZES_PAID_KEY = 'eventPrizesPaid';
// Contest 2: referral leaderboard (who invited the most players).
const REF_RANKING_KEY = 'eventReferralRanking';
const REF_PRIZE_CONFIG_KEY = 'eventReferralPrizeConfig';
const REF_PRIZES_PAID_KEY = 'eventReferralPrizesPaid';

function isRealPlayer(p) {
  const id = String(p?.id || '');
  return !!id && !p.isBot && !id.startsWith('npc_') && !id.startsWith('bot_') && id !== 'SYSTEM';
}

// Владелец <ADMIN_TG_ID> (Zarya) скрыт из обоих рейтингов (не должен занимать место).
// Олег <ADMIN_TG_ID> РАНЬШЕ был здесь же, но по его просьбе (2026-08-06, «верни в
// рейтинг, буду идти за Паладином») возвращён в общий зачёт — призов больше нет,
// так что участие партнёра ничего не «отбирает».
const PARTNER_IDS = new Set(['<ADMIN_TG_ID>']);
function isPartnerId(id) {
  return PARTNER_IDS.has(String(id));
}

function playerMaxStage(p) {
  const held = (p.basilisks || []).reduce((m, b) => Math.max(m, b.stage || 0), 0);
  return Math.max(Number(p.stats?.maxStageReached || 0), held);
}

function platinumsHeld(p) {
  return (p.basilisks || []).filter(b => stageToTier(b.stage) === 3).length;
}

// Total live production (eggs/hour) across the player's HELD basilisks. Basilisks listed
// on the P2P market are removed from player.basilisks (see basilisk-market.js), so they are
// automatically excluded — a for-sale basilisk does not count, by design.
function playerProduction(p) {
  // Rank strictly by the SAME number shown in each player's cabinet
  // (economy.productionPerHour), so the leaderboard always matches "добыча"
  // (owner/Oleg 2026-08-04). This automatically folds in: completed Hydra = flat
  // 500/h with a silent bag, in-progress Hydra output, and the non-Hydra -50%
  // halving. Feeding legendaries into the Hydra still raises rank (income-neutral).
  return productionPerHour(p);
}

// Build the sorted ranking of all eligible players (not persisted).
// Ranking metric (owner-set 2026-07-08): TOTAL PRODUCTION (sum of eggs/h over all held,
// not-listed basilisks) — the more/higher basilisks you actually run, the higher you rank.
// Tie-breaks: more eggs mined (effort), then earlier account.
export function computeRanking() {
  const incFactor = farmIncomeFactor();
  const rows = db.listPlayers()
    .filter(isRealPlayer)
    .filter(p => !p.banned)
    .filter(p => !isPartnerId(p.id))
    .map(p => {
      const eggsMined = Math.floor(p.stats?.eggsMined || 0);
      return {
        telegramId: p.id,
        username: p.username || '',
        production: Math.round(playerProduction(p) * 10) / 10,
        income: Math.round(eggsMined * incFactor * 10) / 10, // доход/час = mined eggs built to apex
        maxStage: playerMaxStage(p),
        platinums: platinumsHeld(p),
        basiliskCount: (p.basilisks || []).length,
        // A claimed Hydra frees its slot (p.hydra reset to null, archived instead), but the
        // player still earned the Гидра badge — fall back to the archive (Oleg 2026-09-05).
        hydra: (p.hydra && p.hydra.level) ? { level: p.hydra.level, complete: !!p.hydra.complete }
             : ((p.hydraArchive && p.hydraArchive.length) ? { level: 10, complete: true } : null),
        eggsMined,
        createdAt: p.createdAt || 0,
      };
    })
    .filter(r => r.eggsMined > 0 || r.production > 0 || r.maxStage > 0);

  // Rank by CURRENT PRODUCTION = eggs/hour (owner+Дрон 2026-07-15): this is exactly the "доход яиц в
  // час" shown in each player's cabinet (economy.productionPerHour = held basilisks + Hydra). Ranking by
  // all-time eggsMined buried new paying players (they have little cumulative farm), so we switch back to
  // the live hourly income everyone sees in their cabinet. Hydra output is included in `production`
  // (income-neutral feeding), so building up ranks you. Tie-break: more all-time mined, then earlier account.
  rows.sort((a, b) => {
    if (b.production !== a.production) return b.production - a.production;
    if (b.eggsMined !== a.eggsMined) return b.eggsMined - a.eggsMined;
    return (a.createdAt || Infinity) - (b.createdAt || Infinity);
  });

  return rows.map((r, i) => ({
    rank: i + 1,
    ...r,
    // Hydra owners hold a leveling legendary (≥ Legend III) that has LEFT p.basilisks, so their raw
    // maxStage can read low (e.g. a market-bought Legend III never bumped maxStageReached). Show the
    // Hydra so the badge matches the (hydra-driven) income — fixes "Legend I richer than Legend III".
    maxLabel: r.hydra ? (r.hydra.complete ? 'Гидра' : 'Гидра ур.' + r.hydra.level)
                      : (r.maxStage > 0 ? stageLabel(r.maxStage) : '-'),
  }));
}

export function getRankingSnapshot() {
  return db.getSetting(RANKING_KEY, null);
}

export function recomputeRanking() {
  const entries = computeRanking();
  const snapshot = { computedAt: Math.floor(Date.now() / 1000), total: entries.length, entries };
  db.setSetting(RANKING_KEY, snapshot);
  const ev = db.getSetting('event', null) || {};
  db.setSetting('event', { ...ev, rewardsComputedAt: snapshot.computedAt });
  return snapshot;
}

// Idempotent: take the final snapshot once (called from the freeze poller).
export function snapshotRankingOnce() {
  if (getRankingSnapshot()) return getRankingSnapshot();
  console.log('[ranking] taking final snapshot at freeze');
  return recomputeRanking();
}

// --- Prize config ---
// Shape: { currency: 'TON', pool: [{ place, ton } | { fromPlace, toPlace, ton }] }
export function getPrizeConfig() {
  return db.getSetting(PRIZE_CONFIG_KEY, { currency: 'TON', pool: [] });
}

export function setPrizeConfig(cfg) {
  const pool = Array.isArray(cfg?.pool) ? cfg.pool.map(p => ({
    place: p.place != null ? Math.floor(Number(p.place)) : undefined,
    fromPlace: p.fromPlace != null ? Math.floor(Number(p.fromPlace)) : undefined,
    toPlace: p.toPlace != null ? Math.floor(Number(p.toPlace)) : undefined,
    ton: +Number(p.ton || 0).toFixed(6),
  })) : [];
  const next = { currency: 'TON', pool };
  db.setSetting(PRIZE_CONFIG_KEY, next);
  return next;
}

// --- Referral ranking (contest 2) ---
// Rank by number of PAYING DIRECT referrals: players whose refBy == this player's
// id AND who actually deposited real TON (stats.depositedTon > 0). Bot/free
// signups do NOT count — this kills the "farm bots for the prize" abuse.
// Partners/owner are excluded from the leaderboard entirely.
export function computeReferralRanking() {
  const players = db.listPlayers().filter(isRealPlayer).filter(p => !p.banned);
  const refCount = new Map();
  for (const p of players) {
    const rb = p.refBy ? String(p.refBy) : null;
    if (!rb) continue;
    // Считаем реферала ТОЛЬКО если он сам сделал депозит (живой платящий игрок).
    if ((p.stats?.depositedTon || 0) <= 0) continue;
    refCount.set(rb, (refCount.get(rb) || 0) + 1);
  }
  const byId = new Map(players.map(p => [String(p.id), p]));
  const rows = [...refCount.entries()].map(([id, refs]) => {
    const p = byId.get(id);
    return {
      telegramId: id,
      username: p ? (p.username || '') : '',
      refs,
      eggsMined: p ? Math.floor(p.stats?.eggsMined || 0) : 0,
      createdAt: p ? (p.createdAt || 0) : 0,
    };
  }).filter(r => r.refs > 0).filter(r => !isPartnerId(r.telegramId));
  rows.sort((a, b) => {
    if (b.refs !== a.refs) return b.refs - a.refs;
    if (b.eggsMined !== a.eggsMined) return b.eggsMined - a.eggsMined;
    return (a.createdAt || Infinity) - (b.createdAt || Infinity);
  });
  return rows.map((r, i) => ({ rank: i + 1, ...r }));
}

// --- Конкурс «Приведи друга» (Олег 19.11.2026; рейтинг в «Слава → Рефералы» — Олег 02.12.2026) ---
// Активный друг = реферал (refBy == игрок), выполнивший от FRIENDS_CONTEST.minTasks заданий
// в Гильдии Гонцов за время конкурса (tasksDoneAt в окне from..to). Только чтение, призы — вручную.
export function computeFriendsContestRanking() {
  const from = Math.floor(Date.parse(FRIENDS_CONTEST.from) / 1000);
  const to = Math.floor(Date.parse(FRIENDS_CONTEST.to) / 1000);
  const minTasks = FRIENDS_CONTEST.minTasks || 10;
  const players = db.listPlayers().filter(isRealPlayer).filter(p => !p.banned);
  const cnt = new Map();
  for (const p of players) {
    const rb = p.refBy ? String(p.refBy) : null;
    if (!rb || rb === String(p.id)) continue;
    let n = 0;
    for (const ts of Object.values(p.tasksDoneAt || {})) { const v = Number(ts) || 0; if (v >= from && v <= to) n++; }
    if (n >= minTasks) cnt.set(rb, (cnt.get(rb) || 0) + 1);
  }
  const byId = new Map(players.map(p => [String(p.id), p]));
  const rows = [...cnt.entries()]
    .filter(([id]) => byId.has(id) && !isPartnerId(id))
    .map(([id, refs]) => { const p = byId.get(id); return { telegramId: id, username: p.username || '', refs, createdAt: p.createdAt || 0 }; });
  rows.sort((a, b) => (b.refs - a.refs) || ((a.createdAt || Infinity) - (b.createdAt || Infinity)));
  return { from, to, minTasks, entries: rows.map((r, i) => ({ rank: i + 1, ...r })) };
}

export function getReferralPrizeConfig() {
  return db.getSetting(REF_PRIZE_CONFIG_KEY, { currency: 'TON', pool: [] });
}
export function setReferralPrizeConfig(cfg) {
  const pool = Array.isArray(cfg?.pool) ? cfg.pool.map(p => ({
    place: p.place != null ? Math.floor(Number(p.place)) : undefined,
    fromPlace: p.fromPlace != null ? Math.floor(Number(p.fromPlace)) : undefined,
    toPlace: p.toPlace != null ? Math.floor(Number(p.toPlace)) : undefined,
    ton: +Number(p.ton || 0).toFixed(6),
  })) : [];
  const next = { currency: 'TON', pool };
  db.setSetting(REF_PRIZE_CONFIG_KEY, next);
  return next;
}

// Resolve the TON prize for a given 1-based rank from the prize table.
function prizeForRank(rank, pool) {
  for (const p of pool) {
    if (p.place != null && p.place === rank) return p.ton;
    if (p.fromPlace != null && p.toPlace != null && rank >= p.fromPlace && rank <= p.toPlace) return p.ton;
  }
  return 0;
}

// Pay out prizes to the ranked players. Idempotent: refuses to run twice unless
// `force` is set (and even then skips already-paid telegramIds).
export function distributePrizes({ force = false } = {}) {
  const snapshot = getRankingSnapshot();
  if (!snapshot || !Array.isArray(snapshot.entries)) return { error: 'no_snapshot' };

  const cfg = getPrizeConfig();
  if (!cfg.pool.length) return { error: 'no_prize_config' };

  const prior = db.getSetting(PRIZES_PAID_KEY, null);
  if (prior && !force) return { error: 'already_paid', paidAt: prior.paidAt, entries: prior.entries };

  const paidSet = new Set((prior?.entries || []).map(e => String(e.telegramId)));
  const entries = prior?.entries ? [...prior.entries] : [];
  let paidCount = 0;
  let paidTon = 0;

  for (const r of snapshot.entries) {
    const ton = prizeForRank(r.rank, cfg.pool);
    if (ton <= 0) continue;
    if (paidSet.has(String(r.telegramId))) continue; // anti-double
    const p = db.getPlayer(r.telegramId);
    if (!p) continue;
    db.updatePlayer(p.id, { tons: +((p.tons || 0) + ton).toFixed(6) });
    paidSet.add(String(r.telegramId));
    entries.push({ telegramId: r.telegramId, place: r.rank, ton, at: Math.floor(Date.now() / 1000) });
    paidCount++;
    paidTon = +(paidTon + ton).toFixed(6);
  }

  const rec = { paidAt: Math.floor(Date.now() / 1000), entries };
  db.setSetting(PRIZES_PAID_KEY, rec);
  const ev = db.getSetting('event', null) || {};
  db.setSetting('event', { ...ev, prizesPaidAt: rec.paidAt });

  return { ok: true, paidCount, paidTon, totalEntries: entries.length };
}

// Public leaderboard view for the client (top N + optional caller's rank).
// Public leaderboards must not expose full usernames (founder 2026-07-04:
// players shouldn't be identifiable/poachable from the rating) — keep the
// first two characters, mask the rest.
function maskName(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  return s.slice(0, 2) + '***';
}

export function leaderboardView(callerId, topN = 50, mode = 'production') {
  const ev = db.getSetting('event', null) || {};
  const endAt = Number(ev.endAt || 0) || 0;
  const seasonEndAt = Number(ev.seasonEndAt || 0) || 0;

  // Конкурс «Приведи друга»: живой рейтинг активных друзей, призы яйцами из казны (FRIENDS_CONTEST).
  if (mode === 'friends') {
    const fc = computeFriendsContestRanking();
    const nowSec = Math.floor(Date.now() / 1000);
    const top = fc.entries.slice(0, topN).map(e => ({ rank: e.rank, username: maskName(e.username), refs: e.refs, prizeEggs: FRIENDS_CONTEST.prizes[e.rank - 1] || 0 }));
    let me = null;
    if (callerId) {
      const f = fc.entries.find(e => String(e.telegramId) === String(callerId));
      if (f) me = { rank: f.rank, refs: f.refs, prizeEggs: FRIENDS_CONTEST.prizes[f.rank - 1] || 0 };
    }
    // FRIENDS-CONTEST-PAY: paid=true — призы выданы, клиент показывает итог вместо объявления о конкурсе.
    const paid = !!db.getSetting('friendsContestPaid', null);
    return { mode: 'friends', frozen: nowSec > fc.to, endAt: fc.to, seasonEndAt: 0, total: fc.entries.length, top, me,
      contest: { from: fc.from, to: fc.to, minTasks: fc.minTasks, total: FRIENDS_CONTEST.total, prizes: FRIENDS_CONTEST.prizes, paid } };
  }

  // Contest 2: referral leaderboard (always computed fresh; live counts).
  if (mode === 'referrals') {
    const entries = computeReferralRanking();
    const top = entries.slice(0, topN).map(e => ({ rank: e.rank, username: maskName(e.username), refs: e.refs }));
    let me = null;
    if (callerId) {
      const f = entries.find(e => String(e.telegramId) === String(callerId));
      if (f) me = { rank: f.rank, refs: f.refs };
    }
    return { mode: 'referrals', frozen: false, endAt, seasonEndAt, total: entries.length, top, me, prizeConfig: getReferralPrizeConfig() };
  }

  // Contest 1: production leaderboard. ALWAYS LIVE = ranked by CURRENT production (= the Farm's
  // productionPerHour), so every player's rank + shown number matches their own cabinet. The finale
  // snapshot (settings.eventRanking) is used ONLY for prize distribution (distributePrizes), never
  // for the displayed board — otherwise players saw a frozen number that no longer matched their Farm.
  const nowSec = Math.floor(Date.now() / 1000);
  const finale = !!ev.finale || ['frozen', 'rewards', 'closed'].includes(ev.phase);
  const contestActive = endAt > 0 && nowSec < endAt && !finale; // prizes/TON only while a contest runs
  const entries = computeRanking();
  const top = entries.slice(0, topN).map(e => ({
    rank: e.rank, username: maskName(e.username), production: e.production ?? 0, eggsMined: e.eggsMined ?? 0, income: e.income ?? 0,
    maxStage: e.maxStage, maxLabel: e.maxLabel, platinums: e.platinums, basiliskCount: e.basiliskCount ?? 0,
  }));
  let me = null;
  if (callerId) {
    const found = entries.find(e => String(e.telegramId) === String(callerId));
    if (found) me = { rank: found.rank, production: found.production ?? 0, eggsMined: found.eggsMined ?? 0, income: found.income ?? 0, maxStage: found.maxStage, maxLabel: found.maxLabel, platinums: found.platinums, basiliskCount: found.basiliskCount ?? 0 };
  }
  return {
    mode: 'production',
    frozen: false,
    contestActive,
    endAt,
    seasonEndAt,
    total: entries.length,
    top,
    me,
    prizeConfig: getPrizeConfig(),
  };
}
