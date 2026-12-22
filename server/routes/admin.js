import express from 'express';
import { scalesRefund, curLabel } from '../ad-scales.js';   // ADS-SCALES
import { coinsPatch, adPatch, isFundAd, toCrown } from '../coins.js';   // COINS-2212
import crypto from 'crypto';
import db from '../db.js';
import { approveWithdrawal, rejectWithdrawal } from '../auto-payout.js';
import { economySnapshot } from '../economy.js';
import { getPayoutAddress, getDepositAddress, getAddressBalance } from '../wallet.js';
import { getEventState } from '../lifecycle.js';
import { ONBOARDING } from '../config.js';
import { computeRanking, getRankingSnapshot, recomputeRanking, distributePrizes, getPrizeConfig, setPrizeConfig } from '../ranking.js';
import { grantStarter } from '../middleware/telegram.js';
import { refClicksFor } from '../referral.js';
import { broadcastAll, notifyPlayer, taskOpenMarkup } from '../notify.js';
import { gooberUsage, isGoober, isCrownx, gooberGuard, gooberAfterGrant } from '../goober.js';
import path from 'path';
import { fileURLToPath } from 'url';

const router = express.Router();

// Рассылка о крупном объявлении (Олег 2026-08-09): рекламодателю с бюджетом
// от 10000🥚 или 10 TON (плата за действие 50🥚 / 0.01 TON) доступна авто-рассылка
// в боте всем ~4000 участникам о новом объявлении. Триггерится когда объявление
// становится ЖИВЫМ (одобрено модерацией) — до этого его ещё нельзя выполнить.
const BROADCAST_MIN_EGGS = 100000; // бюджет объявления в яйцах (Олег 20.11.2026: было 10000)
const BROADCAST_MIN_REWARD_EGGS = 500; // плата за действие в яйцах (Олег 20.11.2026: было 50)
const BROADCAST_MIN_TONS = 10;    // бюджет объявления в TON (GRAM)
function adQualifiesForBroadcast(t) {
  // Oleg 2026-09-28: любое CROWN-объявление (rewardCurrency==='tons') рассылается всегда,
  // без порога. Порог остаётся только для яичных объявлений.
  if (t.rewardCurrency === 'tons' || t.rewardCurrency === 'scales') return true;   // ADS-SCALES
  return (t.escrowEggs || 0) >= BROADCAST_MIN_EGGS && (t.rewardEggs || 0) >= BROADCAST_MIN_REWARD_EGGS;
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
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const tokens = new Map();

function auth(req, res, next) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '');
  const exp = tokens.get(t);
  if (!exp || Date.now() > exp) return res.status(403).json({ error: 'unauthorized' });
  next();
}

router.post('/login', (req, res) => {
  if (!ADMIN_PASS || req.body?.password !== ADMIN_PASS) return res.status(403).json({ error: 'bad_password' });
  const token = crypto.randomBytes(32).toString('hex');
  tokens.set(token, Date.now() + TOKEN_TTL_MS);
  res.json({ ok: true, token });
});

router.get('/overview', auth, async (req, res) => {
  const players = db.listPlayers();
  const [payoutBal] = await Promise.all([ getPayoutAddress() ? getAddressBalance(getPayoutAddress()) : 0 ]);
  res.json({
    players: players.length,
    economy: economySnapshot(),
    treasuryTon: Number(db.getSetting('treasuryTon', 0)),
    wallets: { deposit: getDepositAddress(), payout: getPayoutAddress(), payoutBalance: payoutBal },
    pendingWithdrawals: db.data.pendingWithdrawals.filter(w => w.status === 'pending').length,
  });
});

// Internal egg-buyback counter (Oleg 2026-08-12) — cumulative, for on-request reporting.
router.get('/buyback', auth, (req, res) => {
  const s = db.getSetting('eggBuyback', {}) || {};
  res.json({
    eggs: Number(s.eggs || 0),
    ton: Number(s.ton || 0),
    trades: Number(s.trades || 0),
    lastAt: s.lastAt || null,
    rate: 0.000002,
  });
});

router.get('/withdrawals', auth, (req, res) => {
  // WD-OPEN (Олег 19.11.2026): по умолчанию — только открытые; 'all' — все.
  const status = req.query.status || 'open';
  const OPEN = ['pending', 'unconfirmed', 'queued', 'processing'];
  const list = db.data.pendingWithdrawals
    .filter(w => status === 'all' || (status === 'open' ? OPEN.includes(w.status) : w.status === status))
    .sort((a, b) => b.id - a.id)
    .slice(0, 200);
  res.json({ withdrawals: list });
});

router.post('/withdraw/approve', auth, (req, res) => {
  res.json(approveWithdrawal(parseInt(req.body?.id, 10)));
});

router.post('/withdraw/reject', auth, (req, res) => {
  res.json(rejectWithdrawal(parseInt(req.body?.id, 10)));
});

// Task types & their verifiers (see server/events.js):
//   subscribe        — { chatId } or { chatIds:[...] } (chat + channel, bot must be admin)
//   basilisk_deposit — { threshold } TON deposited into the event
//   crownville       — { metric: account|deposit|townhall|battle|building|purchase, threshold }
router.post('/task/upsert', auth, (req, res) => {
  const { id, type, title, rewardEggs, link, chatId, chatIds, metric, threshold, active } = req.body || {};
  if (!id) return res.status(400).json({ error: 'id_required' });
  const rec = db.upsertTask(String(id), {
    type,
    title,
    rewardEggs: Number(rewardEggs) || 0,
    link: link || '',
    chatId: chatId || null,
    chatIds: Array.isArray(chatIds) ? chatIds : undefined,
    metric: metric || null,
    threshold: threshold != null ? Number(threshold) : null,
    active: active !== false,
    ...(req.body.campaign ? { campaign: String(req.body.campaign), rewardCurrency: req.body.rewardCurrency || 'tons', rewardTons: Number(req.body.rewardTons) || 0, seats: Number(req.body.seats) || 0, tokenEnv: req.body.tokenEnv || undefined, manualProof: !!req.body.manualProof } : {}),
  });
  res.json({ ok: true, task: rec });
});

// --- Steal a Goober campaign (02.11.2026) ---
router.get('/goober/status', auth, (req, res) => {
  const u = gooberUsage();
  const ux = gooberUsage('crownx');
  const tasks = db.listTasks().filter(isGoober).map(t => ({ id: t.id, title: t.title, reward: t.rewardTons, seats: t.seats, used: u.used[t.id] || 0, active: t.active !== false, pending: (t.proofs || []).filter(p => p.status === 'pending').length }));
  res.json({ cap: u.cap, spent: u.spent, crownx: { cap: ux.cap, spent: ux.spent }, tasks });
});
router.get('/goober/review', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'goober-review.html'));
});
router.get('/goober/proofs', auth, (req, res) => {
  const u = gooberUsage(); const now = Math.floor(Date.now() / 1000);
  const pending = [], approved = [];
  for (const t of db.listTasks().filter(isGoober)) for (const p of (t.proofs || [])) {
    const pl = db.getPlayer(p.playerId);
    const row = { taskId: t.id, taskTitle: t.title, type: t.type, reward: t.rewardTons, proofId: p.id, playerId: p.playerId, username: p.username, url: p.url, createdAt: p.createdAt,
      tgName: pl?.username || '', ageDays: pl ? Math.floor((now - (pl.createdAt || now)) / 86400) : 0 };
    if (p.status === 'pending') pending.push(row); else if (p.status === 'approved') approved.push(row);
  }
  pending.sort((a, b) => a.createdAt - b.createdAt);
  res.json({ cap: u.cap, spent: u.spent, pending, approved });
});
router.post('/goober/decide', auth, (req, res) => {
  const { taskId, proofId, action } = req.body || {};
  const reason = String(req.body?.reason || '').slice(0, 300);
  const task = db.data.partnerTasks[String(taskId)];
  if (!task || !isGoober(task)) return res.status(404).json({ error: 'task_not_found' });
  const proofs = [...(task.proofs || [])];
  const i = proofs.findIndex(p => p.id === proofId);
  if (i < 0) return res.status(404).json({ error: 'proof_not_found' });
  const proof = { ...proofs[i] }; const now = Math.floor(Date.now() / 1000);
  const save = (extra = {}) => { proofs[i] = proof; db.upsertTask(task.id, { ...db.data.partnerTasks[task.id], ...extra, proofs }); };
  const doer = db.getPlayer(proof.playerId);
  if (action === 'approve') {
    if (proof.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
    if (!doer) return res.status(400).json({ error: 'player_not_found' });
    const g = gooberGuard(doer, task, { skipCapacity: true });
    if (!g.ok) { proof.status = 'rejected'; proof.decidedAt = now; proof.rejectReason = g.error; save(); notifyPlayer(doer.id, `❌ «${task.title}»: ${g.error}`); return res.json({ ok: false, error: 'guard: ' + g.error }); }
    const amt = Number(task.rewardTons) || 0;
    proof.status = 'approved'; proof.decidedAt = now;
    if (!(doer.tasksDone || []).includes(task.id)) {
      const fresh = db.updatePlayer(doer.id, { crown: +((doer.crown || 0) + amt).toFixed(2), tasksDone: [...(doer.tasksDone || []), task.id], tasksDoneAt: { ...(doer.tasksDoneAt || {}), [task.id]: now } });
      save(); gooberAfterGrant(fresh, task);
    } else save();
    notifyPlayer(doer.id, isCrownx(task) ? `✅ Задание «${task.title}» подтверждено: +${amt} CROWN. / Task approved: +${amt} CROWN.` : `✅ Задание «${task.title}» подтверждено: +${amt} CROWN. Награда заблокирована на вывод и траты на 7 дней, при отписке она списывается. / Task approved: +${amt} CROWN, locked for 7 days; taken back if you unfollow.`);
    return res.json({ ok: true });
  }
  if (action === 'reject') {
    if (proof.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
    proof.status = 'rejected'; proof.decidedAt = now; proof.rejectReason = reason || 'не подходит';
    save(task.full ? { active: true, full: false } : {});
    if (doer) notifyPlayer(doer.id, `❌ Задание «${task.title}» отклонено: ${proof.rejectReason}. Проверьте условия и пришлите корректный скрин. / Rejected: ${proof.rejectReason}`);
    return res.json({ ok: true });
  }
  if (action === 'revoke' && false) {
    if (proof.status !== 'approved' || !doer) return res.status(400).json({ error: 'not_approved' });
    const amt = Number(task.rewardTons) || 0;
    const take = +Math.min(amt, Math.max(0, doer.crown || 0)).toFixed(2);
    db.updatePlayer(doer.id, { crown: +((doer.crown || 0) - take).toFixed(2), gooberLocks: (doer.gooberLocks || []).filter(l => l.taskId !== task.id), subRevoked: { ...(doer.subRevoked || {}), [task.id]: { at: now, take } } });
    proof.status = 'revoked'; proof.decidedAt = now; save();
    notifyPlayer(doer.id, `⛔ Награда за «${task.title}» отозвана (−${take} CROWN): выполнение не подтвердилось.`);
    return res.json({ ok: true, take });
  }
  res.status(400).json({ error: 'bad_action' });
});
router.post('/goober/broadcast', auth, (req, res) => {
  const text = String(req.body?.text || '');
  if (!text || req.body?.confirm !== 'SEND') return res.status(400).json({ error: 'need_text_and_confirm' });
  broadcastAll(text).then(r => console.log('[goober-broadcast]', JSON.stringify(r))).catch(e => console.warn('[goober-broadcast]', e?.message));
  res.json({ ok: true, started: true });
});

// --- User-ad moderation ("Рекламное такси", built 2026-08-04) ---
// Pending user-placed ads awaiting approval.
router.get('/ads/pending', auth, (req, res) => {
  const ads = db.listTasks()
    .filter(t => t.adStatus === 'pending')
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  res.json({ ads });
});

// Approve or reject a pending ad. Body: { id, approve: bool }.
// Approve → task goes live (active:true). Reject → refund escrowed eggs to author.
router.post('/ads/moderate', auth, (req, res) => {
  const { id, approve } = req.body || {};
  const task = db.data.partnerTasks[String(id)];
  if (!task || !task.adStatus) return res.status(404).json({ error: 'ad_not_found' });
  if (task.adStatus !== 'pending') return res.status(400).json({ error: 'not_pending', status: task.adStatus });
  if (approve) {
    const rec = db.upsertTask(task.id, { ...task, active: true, adStatus: 'approved' });
    // Крупное объявление впервые вышло в лайв → рассылаем всем игрокам (один раз).
    const willBroadcast = !task.broadcasted && adQualifiesForBroadcast(rec);
    if (willBroadcast) {
      db.upsertTask(task.id, { ...rec, broadcasted: true });
      // fire-and-forget: не блокируем ответ модерации (рассылка идёт в фоне ~3 мин).
      // Раньше автор ИСКЛЮЧАЛСЯ из рассылки — из-за этого владелец, размещая своё
      // объявление, не видел рассылку в боте и думал, что её не было (Олег 2026-08-16).
      // Теперь автор ТОЖЕ получает рассылку, чтобы видеть, что она ушла, + отдельное
      // подтверждение с числом получателей.
      broadcastAll(adBroadcastText(rec), { replyMarkup: taskOpenMarkup(rec.id) })
        .then(r => {
          console.log(`[ad-broadcast] ${rec.id}: sent=${r.sent} failed=${r.failed} total=${r.total}`);
          notifyPlayer(rec.createdBy, `📢 Ваше объявление «${rec.title}» одобрено и разослано игрокам (${r.sent} чел.). Оно уже в разделе «Задания».`);
        })
        .catch(e => console.warn('[ad-broadcast]', e?.message));
    }
    return res.json({ ok: true, status: 'approved', task: rec, broadcast: willBroadcast });
  }
  const advertiser = db.getPlayer(task.createdBy);
  if (task.rewardCurrency === 'scales') {   // ADS-SCALES: отклонено модерацией — вернуть весь остаток бюджета и сбора
    const r = scalesRefund(task, 0);
    db.upsertTask(task.id, { ...task, ...r.patch, active: false, adStatus: 'rejected' });
    return res.json({ ok: true, status: 'rejected', refunded: r.refunded, currency: 'scales' });
  }
  const refundTon = task.rewardCurrency === 'tons';
  const refundAmt = refundTon ? (task.escrowTons || 0) : (task.escrowEggs || 0);
  if (advertiser && refundAmt > 0) {
    db.updatePlayer(advertiser.id, refundTon
      ? { tons: +((advertiser.tons || 0) + refundAmt).toFixed(6) }
      : (task.promoFunded ? { promoEggs: (advertiser.promoEggs || 0) + refundAmt } : { eggs: (advertiser.eggs || 0) + refundAmt }));   // PROMO-EGGS
  }
  db.upsertTask(task.id, { ...task, active: false, adStatus: 'rejected' });
  res.json({ ok: true, status: 'rejected', refunded: refundAmt, currency: refundTon ? 'tons' : 'eggs' });
});

// Delete all DISABLED (switched-off) campaign tasks from the catalog
// (Oleg 2026-08-11: «в разделе Таски удали все отключеные кампании»). Removes only
// tasks with active === false. NEVER touches live tasks (active) or ads still
// awaiting moderation (adStatus 'pending' — those are off but must survive). Deletion
// drops the display record only; no TON/eggs move. Body: { confirm:'DISABLED', dryRun?:bool }.
router.post('/tasks/prune-disabled', auth, (req, res) => {
  const dryRun = req.body?.dryRun === true;
  if (!dryRun && req.body?.confirm !== 'DISABLED') return res.status(400).json({ error: 'need_confirm', hint: "body.confirm must be 'DISABLED'" });
  const victims = db.listTasks().filter(t => t.active === false && t.adStatus !== 'pending');
  if (!dryRun) for (const t of victims) db.deleteTask(t.id);
  res.json({
    ok: true, dryRun,
    matched: victims.length,
    deleted: dryRun ? 0 : victims.length,
    remaining: db.listTasks().length,
    sample: victims.slice(0, 12).map(t => ({ id: t.id, type: t.type, active: t.active, adStatus: t.adStatus || null, title: (t.title || '').slice(0, 40) })),
  });
});

// --- Event lifecycle control ---
// GET current event config/state.
router.get('/event', auth, (req, res) => {
  res.json({ event: getEventState() });
});

// Set event window / phase. Body: { startAt?, endAt?, phase? }
// phase one of: prep | live | frozen | rewards | closed
router.post('/event', auth, (req, res) => {
  const cur = db.getSetting('event', null) || {};
  const { startAt, endAt, phase } = req.body || {};
  const VALID = ['prep', 'live', 'frozen', 'rewards', 'closed'];
  if (phase != null && !VALID.includes(phase)) return res.status(400).json({ error: 'bad_phase', valid: VALID });
  const next = { ...cur };
  if (startAt != null) next.startAt = Math.floor(Number(startAt)) || 0;
  if (endAt != null) next.endAt = Math.floor(Number(endAt)) || 0;
  if (phase != null) next.phase = phase;
  db.setSetting('event', next);
  res.json({ ok: true, event: getEventState() });
});

// Full progress reset for a clean event relaunch (Oleg/founder 2026-07-02). Runs
// on the LIVE server so the in-memory state is what gets reset (a standalone
// script would be overwritten by the running server). Requires explicit confirm.
//
// Flags:
//  - keepReferralGraph (default true): keep refBy/refCount/refList (who invited
//    whom) — the referral dependency the founder wants preserved.
//  - wipeBalances (default false): ALSO zero internal money — tons (deposits),
//    stars, referralEarnedTon/Stars, depositedTon/withdrawnTon stats, and the
//    treasury. Use for a total "clean slate" (founder returns deposits manually
//    off-chain). Does NOT touch the on-chain wallets, processedDeposits or
//    starsCharges ledgers (so old deposits/charges are never re-credited).
// Body: { confirm:'RESET', keepReferralGraph?:true, wipeBalances?:false }
router.post('/reset-progress', auth, (req, res) => {
  if (req.body?.confirm !== 'RESET') return res.status(400).json({ error: 'need_confirm', hint: "body.confirm must be 'RESET'" });
  const keepReferralGraph = req.body?.keepReferralGraph !== false;
  const wipeBalances = req.body?.wipeBalances === true;
  const now = Math.floor(Date.now() / 1000);
  const players = db.listPlayers();
  let count = 0;
  for (const p of players) {
    const basilisks = [];
    for (let i = 0; i < ONBOARDING.startBasilisks; i++) basilisks.push({ instanceId: i + 1, stage: 1, createdAt: now });
    const stats = { ...(p.stats || {}) };
    stats.eggsMined = 0; stats.craftedTotal = 0; stats.maxStageReached = 1;
    if (wipeBalances) { stats.depositedTon = 0; stats.withdrawnTon = 0; }
    const patch = {
      eggs: ONBOARDING.startEggs, eggsFraction: 0,
      basilisks, nextInstanceId: basilisks.length + 1,
      nests: ONBOARDING.startNests,
      craftQuota: 0, craftedCommons: 0,
      autoMergeUntil: 0, autoPilotPaused: false, autoPilotPausedAt: 0,
      lastCollectedAt: now, reachedPlatinumAt: 0,
      stats,
    };
    if (wipeBalances) {
      patch.tons = 0; patch.stars = 0;
      patch.referralEarnedTon = 0; patch.referralEarnedStars = 0;
    }
    // Task rewards are eggs, and eggs are wiped — so completion flags must be
    // wiped too, or old players see "done" tasks they never got paid for.
    patch.tasksDone = []; patch.taskChecks = {}; patch.tasksDoneAt = {};
    if (!keepReferralGraph) { patch.refBy = null; patch.refCount = 0; patch.refList = []; }
    db.updatePlayer(p.id, patch);
    count++;
  }
  db.setSetting('counterC', 0); // reset global mint-price curve so relaunch buyers are "early"
  if (wipeBalances) db.setSetting('treasuryTon', 0);
  res.json({ ok: true, reset: count, keepReferralGraph, wipeBalances, counterC: db.counterC(), treasuryTon: Number(db.getSetting('treasuryTon', 0)) });
});

// --- Ranking & prize distribution (Э5) ---
// Live preview of the ranking (top N), without persisting a snapshot.
router.get('/ranking', auth, (req, res) => {
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 100));
  res.json({
    snapshot: getRankingSnapshot(),
    prizeConfig: getPrizeConfig(),
    preview: computeRanking().slice(0, limit),
  });
});

// Force (re)compute and persist the ranking snapshot.
router.post('/ranking/compute', auth, (req, res) => {
  res.json({ ok: true, snapshot: recomputeRanking() });
});

// Set the prize table. Body: { pool: [{ place|fromPlace,toPlace, ton }], currency? }
router.post('/prizes/config', auth, (req, res) => {
  const cfg = setPrizeConfig(req.body || {});
  res.json({ ok: true, prizeConfig: cfg });
});

// Pay out prizes per the snapshot + prize table (idempotent, anti-double).
router.post('/prizes/pay', auth, (req, res) => {
  res.json(distributePrizes({ force: req.body?.force === true }));
});

// Referral-click trail for a referrer id (Oleg 2026-09-25): everyone who opened
// the app via this player's invite link, WITH whether they were actually counted
// as a referral. Surfaces "went through the link but not counted" cases
// (already had a referrer / joined earlier / self / referrer missing). Only
// covers clicks recorded from the 2026-09-25 deploy onward (no historical data).
router.get('/refclicks', auth, (req, res) => {
  const id = String(req.query.id || '');
  if (!id) return res.status(400).json({ error: 'id_required' });
  const clicks = refClicksFor(id);
  const counted = clicks.filter(c => c.counted).length;
  res.json({
    referrer: id,
    total: clicks.length,
    counted,
    uncounted: clicks.length - counted,
    clicks,
  });
});

// Inspect a player (admin).
router.get('/player', auth, (req, res) => {
  const p = db.getPlayer(String(req.query.id || ''));
  if (!p) return res.status(404).json({ error: 'not_found' });
  res.json({ player: p });
});

// List/search players for the admin UI.
// Query: q (id/username substring), sort (joined|tons|stars|eggs|refs|deposited|stage), limit.
router.get('/players', auth, (req, res) => {
  const q = String(req.query.q || '').toLowerCase();
  const sort = String(req.query.sort || 'joined');
  const limit = Math.max(1, Math.min(1000, parseInt(req.query.limit, 10) || 200));
  const all = db.listPlayers();
  let list = all;
  if (q) list = list.filter(p => String(p.id).includes(q) || (p.username || '').toLowerCase().includes(q));
  const key = {
    tons: p => p.tons || 0,
    stars: p => p.stars || 0,
    eggs: p => p.eggs || 0,
    refs: p => p.refCount || 0,
    deposited: p => Number(p.stats?.depositedTon || 0),
    stage: p => Number(p.stats?.maxStageReached || 1),
    joined: p => p.onboardedAt || 0,
  }[sort] || (p => p.onboardedAt || 0);
  list = [...list].sort((a, b) => key(b) - key(a));
  res.json({
    total: all.length,
    matched: list.length,
    players: list.slice(0, limit).map(p => ({
      id: p.id, username: p.username || '',
      tons: +(p.tons || 0).toFixed(4), stars: +(p.stars || 0).toFixed(2), eggs: Math.floor(p.eggs || 0),
      basilisks: (p.basilisks || []).length, maxStage: Number(p.stats?.maxStageReached || 1),
      refBy: p.refBy || null, refCount: p.refCount || 0,
      referralEarnedTon: +(p.referralEarnedTon || 0).toFixed(4), referralEarnedStars: +(p.referralEarnedStars || 0).toFixed(2),
      deposited: +Number(p.stats?.depositedTon || 0).toFixed(4), withdrawn: +Number(p.stats?.withdrawnTon || 0).toFixed(4),
      ambassador: !!p.ambassador, banned: !!p.banned,
      onboardedAt: p.onboardedAt || 0, autoMergeUntil: p.autoMergeUntil || 0,
    })),
  });
});

// Task catalog (admin view, includes inactive static tasks) but HIDES
// «отработанные объявления» — finished/cancelled user-funded ad tasks (Oleg
// 2026-08-30: «все отработанные объявления удаляй из списка в админке в Таски»).
// Same terminal definition as POST /tasks/prune: a user-funded ad task that is
// no longer active and not awaiting moderation. Records stay in the DB (rewards
// already paid, escrow already settled) — this only cleans the admin list; the
// manual /tasks/prune endpoint still hard-deletes them if ever needed.
router.get('/tasks', auth, (req, res) => {
  const isAd = t => !!(t.adStatus || t.advertiserId || t.createdBy || t.paid);
  const terminalAd = t => isAd(t) && t.active !== true && t.adStatus !== 'pending';
  res.json({ tasks: db.listTasks().filter(t => !terminalAd(t)) });
});

// Clear task-completion flags so players can redo tasks (used after the
// 2026-07-03 relaunch: the progress reset wiped egg rewards but left tasksDone,
// locking old players out of the first tasks). Optional onboardedBefore limits
// the wipe to players who joined before the given unix ts (i.e. old players).
// Body: { confirm:'TASKS', onboardedBefore? }
router.post('/tasks/reset-done', auth, (req, res) => {
  if (req.body?.confirm !== 'TASKS') return res.status(400).json({ error: 'need_confirm', hint: "body.confirm must be 'TASKS'" });
  const before = Number(req.body?.onboardedBefore) || 0;
  let cleared = 0;
  for (const p of db.listPlayers()) {
    if (before && (p.onboardedAt || 0) >= before) continue;
    if ((p.tasksDone || []).length || Object.keys(p.taskChecks || {}).length) {
      db.updatePlayer(p.id, { tasksDone: [], taskChecks: {}, tasksDoneAt: {} });
      cleared++;
    }
  }
  res.json({ ok: true, cleared, onboardedBefore: before || null });
});

// Prune finished/cancelled advertising tasks from the catalog (Oleg 2026-08-11:
// «почисть все таски которые закончены или отменены»). Deletes ONLY user-funded
// ad tasks in a TERMINAL state — finished (adStatus 'done' or exhausted+inactive)
// or cancelled/rejected (adStatus 'cancelled'/'rejected'). NEVER touches:
//   - live ads (active) or pending ads (awaiting moderation),
//   - static catalog tasks (subscribe partner tasks, crownville egg-linkage,
//     basilisk_deposit) — identified by NOT being ad-owned.
// Deletion removes only the display record; no TON/eggs move (rewards for done
// tasks already paid out, rejected escrow already refunded on moderation).
// Body: { dryRun?: bool } — dryRun previews without deleting.
router.post('/tasks/prune', auth, (req, res) => {
  const dryRun = req.body?.dryRun === true;
  const isAd = t => !!(t.adStatus || t.advertiserId || t.createdBy || t.paid);
  const terminal = t => isAd(t) && t.active !== true && t.adStatus !== 'pending';
  const victims = db.listTasks().filter(terminal);
  const byStatus = {};
  for (const t of victims) {
    const k = t.adStatus || (t.active === false ? 'finished' : 'other');
    byStatus[k] = (byStatus[k] || 0) + 1;
  }
  if (!dryRun) for (const t of victims) db.deleteTask(t.id);
  res.json({
    ok: true, dryRun,
    matched: victims.length,
    deleted: dryRun ? 0 : victims.length,
    byStatus,
    remaining: db.listTasks().length,
    sample: victims.slice(0, 8).map(t => ({ id: t.id, type: t.type, adStatus: t.adStatus || null, active: t.active, title: (t.title || '').slice(0, 40) })),
  });
});

// ── Contract-task («Задание по заказу») admin resolution (Oleg 2026-08-24) ──────
// When a contract task collects too many doer complaints it auto-pauses (adStatus
// 'under_review') and pings the owner. Admins then finalize here:
//   action:'block' → BLOCK the task and split its remaining escrow among the doers it
//                    rejected («все яйца что остались … распределились среди тех, кому
//                    отказали»). Moves only the advertiser's own pre-escrowed internal
//                    balance — no payout-wallet TON.
//   action:'clear' → clear sanctions, the task goes live again.
// Body: { taskId, action }.
router.post('/contract/resolve', auth, (req, res) => {
  const id = String(req.body?.taskId || '');
  const action = String(req.body?.action || '');
  const task = db.data.partnerTasks[id];
  if (!task || task.type !== 'contract' || !task.adStatus) return res.status(404).json({ error: 'contract_not_found' });

  if (action === 'clear') {
    db.upsertTask(id, { ...task, active: (task.budgetLeft ?? 0) > 0, adStatus: (task.budgetLeft ?? 0) > 0 ? 'approved' : 'done' });
    if (task.createdBy) notifyPlayer(task.createdBy, `✅ Ваше договорное задание «${task.title}» проверено администрацией — санкций нет, оно снова активно.`);
    return res.json({ ok: true, action: 'clear', status: 'approved' });
  }
  if (action !== 'block') return res.status(400).json({ error: 'bad_action', allowed: ['block', 'clear'] });

  if (task.rewardCurrency === 'scales') {   // ADS-SCALES: остаток бюджета — пострадавшим поровну; что не поделилось и сбор — рекламодателю
    const losers = [...new Set((task.submissions || []).filter(s => s.status === 'rejected' || s.status === 'disputed').map(s => String(s.playerId)))];
    const pool = Math.max(0, Math.floor(task.scalesLeft || 0));
    const share = losers.length ? Math.floor(pool / losers.length) : 0;
    const payouts = [];
    if (share > 0) for (const pid of losers) {
      const pl = db.getPlayer(pid);
      if (!pl) continue;
      db.updatePlayer(pid, coinsPatch(pl, share));
      notifyPlayer(pid, `⚖️ Администрация заблокировала недобросовестное задание «${task.title}». Вам компенсировано +${curLabel(task, share)}.`);
      payouts.push({ playerId: pid, amount: share });
    }
    const back = pool - share * payouts.length + Math.max(0, Math.floor(task.feeLeft || 0));
    const adv = task.createdBy ? db.getPlayer(task.createdBy) : null;
    if (adv && back > 0) db.updatePlayer(adv.id, adPatch(adv, back, isFundAd(task)));
    db.upsertTask(id, { ...task, scalesLeft: 0, feeLeft: 0, active: false, adStatus: 'blocked', budgetLeft: 0 });
    if (task.createdBy) notifyPlayer(task.createdBy, `⛔ Ваше договорное задание «${task.title}» заблокировано администрацией за нарушения. Остаток бюджета распределён среди пострадавших исполнителей.`);
    return res.json({ ok: true, action: 'block', currency: 'scales', pool, losers: losers.length, payouts, returned: back });
  }
  const isTon = task.rewardCurrency === 'tons';
  const perUnit = isTon ? (task.rewardTons || 0) : (task.rewardEggs || 0);
  const pool = isTon ? +(perUnit * (task.budgetLeft || 0)).toFixed(6) : perUnit * (task.budgetLeft || 0);
  // Distinct doers this task rejected (rejected/disputed) share the leftover escrow.
  const losers = [...new Set((task.submissions || [])
    .filter(s => s.status === 'rejected' || s.status === 'disputed')
    .map(s => String(s.playerId)))];
  const payouts = [];
  if (pool > 0 && losers.length) {
    const share = isTon ? Math.floor(pool / losers.length * 100) / 100 : Math.floor(pool / losers.length);
    if (share > 0) for (const pid of losers) {
      const p = db.getPlayer(pid);
      if (!p) continue;
      db.updatePlayer(pid, isTon
        ? { crown: +((p.crown || 0) + share).toFixed(2) }   // CROWN-native ad-taxi: escrow is real CROWN (was dead p.tons)
        : { eggs: (p.eggs || 0) + share });
      notifyPlayer(pid, `⚖️ Администрация заблокировала недобросовестное задание «${task.title}». Вам компенсировано +${share}${isTon ? ' CROWN' : ' 🥚'}.`);
      payouts.push({ playerId: pid, amount: share });
    }
  }
  db.upsertTask(id, { ...task, active: false, adStatus: 'blocked', budgetLeft: 0 });
  if (task.createdBy) notifyPlayer(task.createdBy, `⛔ Ваше договорное задание «${task.title}» заблокировано администрацией за нарушения. Остаток бюджета распределён среди пострадавших исполнителей.`);
  res.json({ ok: true, action: 'block', currency: isTon ? 'tons' : 'eggs', pool, losers: losers.length, payouts });
});

// Lift a doer's contract-task ban (accumulated 3 advertiser complaints in a day).
// Body: { playerId }.
router.post('/contract/unban', auth, (req, res) => {
  const pid = String(req.body?.playerId || '');
  const p = db.getPlayer(pid);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  db.updatePlayer(pid, { contractBanned: false, contractStrikes: [] });
  notifyPlayer(pid, '✅ Доступ к договорным заданиям восстановлен администрацией.');
  res.json({ ok: true, playerId: pid });
});

// Запрет игроку выставлять на рынки (Дрон 13.11.2026). Body: { playerId, ban=true }.
// При бане снимает все его активные лоты продажи яиц и золотых яиц с возвратом эскроу
// (как обычная отмена: яйца + квота / золотые яйца). С 13.11 запрещены и покупки/продажа в ордера.
router.post('/market-ban', auth, (req, res) => {
  const pid = String(req.body?.playerId || '');
  const p = db.getPlayer(pid);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  const ban = req.body?.ban !== false;
  db.updatePlayer(pid, { marketBanned: ban });
  if (!ban) return res.json({ ok: true, playerId: pid, marketBanned: false });
  const now = Math.floor(Date.now() / 1000);
  let eggs = 0, eggLots = 0;
  for (const o of db.listActiveOrders()) {
    if (o.side === 'buy' || String(o.sellerId) !== pid) continue;
    db.updateOrder(o.id, { status: 'cancelled', cancelledAt: now, cancelledBy: 'admin_market_ban' });
    eggs += o.amount; eggLots++;
  }
  if (eggs) {
    const cur = db.getPlayer(pid);
    db.updatePlayer(pid, { eggs: (cur.eggs || 0) + eggs, craftQuota: (cur.craftQuota || 0) + eggs });
  }
  let golden = 0, goldenLots = 0;
  const b = db.getSetting('goldenOrders', null);
  if (b && b.orders) {
    for (const o of Object.values(b.orders)) {
      if (o.status !== 'active' || String(o.sellerId) !== pid) continue;
      golden += o.amount; goldenLots++;
      o.amount = 0; o.status = 'cancelled'; o.closedAt = now;
    }
    if (goldenLots) {
      db.setSetting('goldenOrders', b);
      const cur = db.getPlayer(pid);
      db.updatePlayer(pid, { goldenEggs: Math.floor(cur.goldenEggs || 0) + golden });
    }
  }
  console.log(`[market-ban] ${pid}: снято ${eggLots} лотов (${eggs} яиц), ${goldenLots} зол. лотов (${golden})`);
  res.json({ ok: true, playerId: pid, marketBanned: true, eggLots, eggsReturned: eggs, goldenLots, goldenReturned: golden });
});

// EGGS-GOLD-1212 (Олег 12.12.2026): игровые зелёные яйца → золотые по 5000. Разово (метка gameEggsConverted1212).
// Body: { dry?: true }. promoEggs аккаунта <ADMIN_TG_ID> → его goldenEggs; treasuryEggs → treasuryGoldenEggs. Остатки < 5000 остаются.
router.post('/convert-game-eggs-1212', auth, (req, res) => {
  const RATE = 5000, pid = '<ADMIN_TG_ID>';
  const done = db.getSetting('gameEggsConverted1212', null);
  if (done && !req.body?.dry) return res.json({ ok: false, error: 'already_done', done });
  const p = db.getPlayer(pid);
  if (!p) return res.status(404).json({ ok: false, error: 'player_not_found' });
  const promo = Math.floor(p.promoEggs || 0), g1 = Math.floor(promo / RATE);
  const tre = Math.floor(Number(db.getSetting('treasuryEggs', 0)) || 0), g2 = Math.floor(tre / RATE);
  const rec = { at: Math.floor(Date.now() / 1000), rate: RATE, promoBefore: promo, promoAfter: promo - g1 * RATE, goldenToOleg: g1,
    goldenBefore: Math.floor(p.goldenEggs || 0), treasuryBefore: tre, treasuryAfter: tre - g2 * RATE, goldenToTreasury: g2,
    treasuryGoldenBefore: Math.floor(Number(db.getSetting('treasuryGoldenEggs', 0)) || 0) };
  if (req.body?.dry) return res.json({ ok: true, dry: true, ...rec });
  db.updatePlayer(pid, { promoEggs: rec.promoAfter, goldenEggs: rec.goldenBefore + g1 });
  db.setSetting('treasuryEggs', rec.treasuryAfter);
  db.setSetting('treasuryGoldenEggs', rec.treasuryGoldenBefore + g2);
  db.setSetting('gameEggsConverted1212', rec);
  console.log(`[eggs-gold-1212] promo ${promo}→${rec.promoAfter} (+${g1} золотых Олегу), казна ${tre}→${rec.treasuryAfter} (+${g2} золотых в казну)`);
  res.json({ ok: true, ...rec });
});

// EGGS-SCALES-2012 (Олег 20.12.2026): «переведи зелёные игры и казны в золотые, перемели все в чешуйки, из них — реклама».
// Разово (метка gameEggsScales2012). Зелёные → золотые по 5000 (как EGGS-GOLD-1212): казна treasuryEggs, у <ADMIN_TG_ID> eggs и promoEggs.
// Все золотые (казна treasuryGoldenEggs + у <ADMIN_TG_ID> goldenEggs + новые) → золотые чешуйки <ADMIN_TG_ID> по 80 за яйцо (выход «Мастера», YIELD80).
// Body: { dry?: true }. Остатки зелёных < 5000 остаются. Откат: по записи gameEggsScales2012 вернуть поля.
router.post('/convert-eggs-scales-2012', auth, (req, res) => {
  const RATE = 5000, YIELD = 80, pid = '<ADMIN_TG_ID>';
  const done = db.getSetting('gameEggsScales2012', null);
  if (done && !req.body?.dry) return res.json({ ok: false, error: 'already_done', done });
  const p = db.getPlayer(pid);
  if (!p) return res.status(404).json({ ok: false, error: 'player_not_found' });
  const fl = (v) => Math.floor(Number(v) || 0);
  const tre = fl(db.getSetting('treasuryEggs', 0)), treG = fl(db.getSetting('treasuryGoldenEggs', 0));
  const eggs = fl(p.eggs), promo = fl(p.promoEggs), gold = fl(p.goldenEggs), scales = fl(p.goldScales);
  const gT = Math.floor(tre / RATE), gE = Math.floor(eggs / RATE), gP = Math.floor(promo / RATE);
  const allGold = treG + gold + gT + gE + gP, add = allGold * YIELD;
  const rec = { at: Math.floor(Date.now() / 1000), rate: RATE, yield: YIELD,
    treasuryEggsBefore: tre, treasuryEggsAfter: tre - gT * RATE, treasuryGoldenBefore: treG,
    eggsBefore: eggs, eggsAfter: eggs - gE * RATE, promoBefore: promo, promoAfter: promo - gP * RATE,
    goldenBefore: gold, newGolden: { treasury: gT, eggs: gE, promo: gP }, goldenCrushed: allGold,
    scalesBefore: scales, scalesAdded: add, scalesAfter: scales + add };
  if (req.body?.dry) return res.json({ ok: true, dry: true, ...rec });
  db.setSetting('gameEggsScales2012', rec);   // метка первой — защита от повтора
  db.setSetting('treasuryEggs', rec.treasuryEggsAfter);
  db.setSetting('treasuryGoldenEggs', 0);
  db.updatePlayer(pid, { eggs: rec.eggsAfter, promoEggs: rec.promoAfter, goldenEggs: 0, goldScales: rec.scalesAfter });
  console.log(`[eggs-scales-2012] золотых ${allGold} (казна ${treG}+${gT}, Олег ${gold}+${gE}+${gP}) → +${add} чешуек Олегу (${scales}→${rec.scalesAfter})`);
  res.json({ ok: true, ...rec });
});

// Aggregate dashboard stats.
router.get('/stats', auth, async (req, res) => {
  const players = db.listPlayers();
  const now = Math.floor(Date.now() / 1000);
  const joined = (sec) => players.filter(p => (p.onboardedAt || 0) > now - sec).length;
  const sum = (fn) => players.reduce((a, p) => a + (Number(fn(p)) || 0), 0);
  const refCounts = {};
  for (const p of players) if (p.refBy) refCounts[p.refBy] = (refCounts[p.refBy] || 0) + 1;
  const topReferrers = Object.entries(refCounts).sort((a, b) => b[1] - a[1]).slice(0, 15)
    .map(([id, refs]) => ({ id, username: db.getPlayer(id)?.username || '', refs, ambassador: !!db.getPlayer(id)?.ambassador }));
  const depAddr = getDepositAddress();
  const [depBal, payBal] = await Promise.all([
    depAddr ? getAddressBalance(depAddr) : 0,
    getPayoutAddress() ? getAddressBalance(getPayoutAddress()) : 0,
  ]);
  res.json({
    players: players.length,
    joined1h: joined(3600), joined24h: joined(86400),
    withReferrer: players.filter(p => p.refBy).length,
    ambassadors: players.filter(p => p.ambassador).map(p => ({ id: p.id, username: p.username || '', refs: p.refCount || 0 })),
    topReferrers,
    sums: {
      tons: +sum(p => p.tons).toFixed(4),
      stars: +sum(p => p.stars).toFixed(2),
      deposited: +sum(p => p.stats?.depositedTon).toFixed(4),
      withdrawn: +sum(p => p.stats?.withdrawnTon).toFixed(4),
      referralEarnedTon: +sum(p => p.referralEarnedTon).toFixed(4),
    },
    treasuryTon: Number(db.getSetting('treasuryTon', 0)),
    wallets: { deposit: depAddr, depositBalance: depBal, payout: getPayoutAddress(), payoutBalance: payBal },
  });
});

// Grant resources for testing. Creates the player if missing.
// Body: { telegramId, eggs?, tons?, craftQuota?, basilisks?: [{stage,count}] }
router.post('/grant', auth, (req, res) => {
  const { telegramId, eggs, tons, craftQuota, basilisks, removeInstanceIds } = req.body || {};
  if (!telegramId) return res.status(400).json({ error: 'telegramId_required' });
  const id = String(telegramId);
  let p = db.getPlayer(id) || db.createPlayer(id, {});

  const patch = {};
  if (eggs) patch.eggs = (p.eggs || 0) + Number(eggs);
  if (tons) patch.tons = +((p.tons || 0) + Number(tons)).toFixed(6);
  if (craftQuota) patch.craftQuota = (p.craftQuota || 0) + Number(craftQuota);
  // Remove-then-add lets us do an exact inverse-merge correction on the LIVE
  // process (e.g. jeybo1 2026-08-21: split an accidentally-merged Legendary I
  // back into 2× Adult III). Removals apply before additions so nextInstanceId
  // stays monotonic and the resulting units get fresh ids.
  let removed = 0;
  if (Array.isArray(basilisks) || Array.isArray(removeInstanceIds)) {
    let arr = [...(p.basilisks || [])];
    if (Array.isArray(removeInstanceIds) && removeInstanceIds.length) {
      const drop = new Set(removeInstanceIds.map(Number));
      const before = arr.length;
      arr = arr.filter(b => !drop.has(Number(b.instanceId)));
      removed = before - arr.length;
    }
    let nid = p.nextInstanceId || 1;
    const now = Math.floor(Date.now() / 1000);
    if (Array.isArray(basilisks)) {
      for (const b of basilisks) {
        const stage = Math.max(1, Math.min(12, Number(b.stage) || 1));
        for (let i = 0; i < (Number(b.count) || 0); i++) arr.push({ instanceId: nid++, stage, createdAt: now });
      }
    }
    patch.basilisks = arr;
    patch.nextInstanceId = nid;
  }
  p = db.updatePlayer(id, patch);
  res.json({ ok: true, removed, player: p });
});

// Retroactively attribute a referral + credit the referrer. Used when a player
// opened WITHOUT the deep-link (no refBy captured) but is confirmed to belong to
// a referrer, and we want to backfill the % of what they already spent in-game.
// Idempotent: won't relink an already-linked player, won't double-add to refList.
// Body: { telegramId, refBy, creditTon? }
router.post('/referral/attribute', auth, (req, res) => {
  const { telegramId, refBy, creditTon } = req.body || {};
  if (!telegramId || !refBy) return res.status(400).json({ error: 'telegramId_and_refBy_required' });
  const id = String(telegramId), rid = String(refBy);
  if (id === rid) return res.status(400).json({ error: 'self_referral' });
  const player = db.getPlayer(id);
  const referrer = db.getPlayer(rid);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  if (!referrer) return res.status(404).json({ error: 'referrer_not_found' });

  let linked = false;
  if (!player.refBy) {
    db.updatePlayer(id, { refBy: rid, refAt: Math.floor(Date.now() / 1000) });
    const list = referrer.refList || [];
    const patch = {};
    if (!list.includes(id)) {
      patch.refList = [...list, id].slice(-500);
      patch.refCount = (referrer.refCount || 0) + 1;
    }
    if (Object.keys(patch).length) db.updatePlayer(rid, patch);
    linked = true;
  }

  const credit = Math.max(0, Number(creditTon) || 0);
  let credited = 0;
  if (credit > 0) {
    const r = db.getPlayer(rid);
    db.updatePlayer(rid, {
      tons: +((r.tons || 0) + credit).toFixed(6),
      referralEarnedTon: +((r.referralEarnedTon || 0) + credit).toFixed(6),
    });
    credited = credit;
  }
  const after = db.getPlayer(rid);
  res.json({ ok: true, linked, credited, referrer: { id: rid, tons: after.tons, refCount: after.refCount, referralEarnedTon: after.referralEarnedTon } });
});

// Unlink ALL players currently attributed to a referrer (rollback tool for a
// mistaken mass-attribution). Body: { refBy, confirm:'UNLINK' }
router.post('/referral/unattribute-all', auth, (req, res) => {
  const { refBy } = req.body || {};
  if (req.body?.confirm !== 'UNLINK') return res.status(400).json({ error: 'need_confirm' });
  if (!refBy) return res.status(400).json({ error: 'refBy_required' });
  const rid = String(refBy);
  let unlinked = 0;
  for (const p of db.listPlayers()) {
    if (p.refBy === rid) { db.updatePlayer(p.id, { refBy: null, refAt: 0 }); unlinked++; }
  }
  if (db.getPlayer(rid)) db.updatePlayer(rid, { refCount: 0, refList: [] });
  res.json({ ok: true, unlinked });
});

// Adjust a player's balances/earnings by signed deltas (corrections only).
// Body: { telegramId, tons?, stars?, referralEarnedTon?, referralEarnedStars? }
router.post('/referral/adjust', auth, (req, res) => {
  const { telegramId } = req.body || {};
  if (!telegramId) return res.status(400).json({ error: 'telegramId_required' });
  const id = String(telegramId);
  const p = db.getPlayer(id);
  if (!p) return res.status(404).json({ error: 'not_found' });
  const d = req.body || {};
  const patch = {};
  if (d.tons != null) patch.tons = +((p.tons || 0) + Number(d.tons)).toFixed(6);
  if (d.stars != null) patch.stars = +((p.stars || 0) + Number(d.stars)).toFixed(4);
  if (d.referralEarnedTon != null) patch.referralEarnedTon = +((p.referralEarnedTon || 0) + Number(d.referralEarnedTon)).toFixed(6);
  if (d.referralEarnedStars != null) patch.referralEarnedStars = +((p.referralEarnedStars || 0) + Number(d.referralEarnedStars)).toFixed(4);
  const updated = db.updatePlayer(id, patch);
  res.json({ ok: true, player: { id, tons: updated.tons, stars: updated.stars, referralEarnedTon: updated.referralEarnedTon, referralEarnedStars: updated.referralEarnedStars } });
});

// Toggle a player's ambassador status → 10% referral cut instead of 5%
// (Oleg 2026-07-02). Body: { telegramId, enabled }.
router.post('/ambassador', auth, (req, res) => {
  const { telegramId, enabled } = req.body || {};
  const id = String(telegramId || '').replace(/\D/g, '');
  if (!id) return res.status(400).json({ error: 'telegramId_required' });
  const enabling = enabled !== false;
  let p = db.getPlayer(id);
  let created = false;
  if (!p) {
    // Pre-register: an ambassador can be added by ID before they've ever opened
    // the mini app (e.g. a fresh partner Oleg is onboarding). We seed a normal
    // starter account so their ref link (start=ref_<id>) attributes invitees
    // immediately; when they later open the app, onboarding finds this record
    // and does NOT re-create it, so the ambassador flag survives.
    if (!enabling) return res.status(404).json({ error: 'not_found' });
    p = db.createPlayer(id, { username: '' });
    grantStarter(p);
    created = true;
  }
  const updated = db.updatePlayer(id, { ambassador: enabling });
  res.json({ ok: true, id, ambassador: !!updated.ambassador, created });
});

export default router;
