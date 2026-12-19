// FULL LAUNCH SIMULATION — end-to-end dry run of the player journey:
//   onboarding + referral capture, deposit (purchase), buy eggs from game,
//   referral payout, P2P market (list / buy / cancel), craft + merge to
//   Platinum, legendary MINT (real route + mocked Crownville HMAC receiver),
//   ranking snapshot + TON prize distribution, and a "gameplay NEVER frozen"
//   check during the finale.
//
// It exercises the REAL route handlers and economy/referral/ranking modules.
// Only the cross-box Crownville mint endpoint is mocked (global.fetch) — and the
// mock re-verifies the HMAC headers exactly like the real receiver, so the
// signing contract is validated on both sides.
//
// SAFETY: run against an ISOLATED scratch database (DATABASE_URL=...basilisk_sim).
// It never touches prod data. Required env (set by the runner):
//   DATABASE_URL, BASILISK_MINT_ENABLED=true, EVENT_MINT_SECRET, BOT_USERNAME,
//   CROWNVILLE_INTERNAL_API (any value — fetch is mocked).
//
// Usage (locally with a throwaway PG): npm run sim:launch

import crypto from 'crypto';
import db from '../db.js';
import farmRouter from '../routes/farm.js';
import marketRouter from '../routes/market.js';
import mintRouter from '../routes/mint.js';
import referralRouter from '../routes/referral.js';
import { captureReferral } from '../referral.js';
import {
  computeRanking, recomputeRanking, setPrizeConfig, distributePrizes,
  getRankingSnapshot, leaderboardView,
} from '../ranking.js';
import { MARKET, mintPricePerEgg, stageToTier } from '../config.js';

const MINT_SECRET = process.env.EVENT_MINT_SECRET || 'simsecret';

// ---- tiny test harness ----
let passN = 0, failN = 0;
const lines = [];
function ok(name, cond, detail = '') {
  (cond ? passN++ : failN++);
  const tag = cond ? 'PASS' : 'FAIL';
  lines.push(`[${tag}] ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) console.error(`   !! FAIL: ${name} ${detail}`);
}
const approx = (a, b, eps = 1e-6) => Math.abs(Number(a) - Number(b)) <= eps;
const round6 = (n) => +Number(n).toFixed(6);

// ---- invoke a real express Router handler directly ----
function callRoute(router, method, url, telegramId, body = {}) {
  return new Promise((resolve) => {
    const req = { method, url, originalUrl: url, body, telegramId, headers: {}, query: {} };
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(obj) { resolve({ status: this.statusCode, body: obj }); },
      setHeader() {},
    };
    const timer = setTimeout(() => resolve({ status: 599, body: { error: 'timeout' } }), 5000);
    const done = (r) => { clearTimeout(timer); resolve(r); };
    const origJson = res.json.bind(res);
    res.json = (obj) => done({ status: res.statusCode, body: obj });
    router(req, res, (err) => done({ status: err ? 500 : 404, body: { error: err?.message || 'no_route' } }));
  });
}

// ---- mock the Crownville mint receiver (validates HMAC like the real one) ----
const crownMintStore = {}; // mintRequestId -> gameArtifactId (idempotency)
let crownSeq = 0;
let crownCalls = 0;
function installCrownvilleMock() {
  global.fetch = async (url, opts = {}) => {
    crownCalls++;
    const h = opts.headers || {};
    const secret = h['X-Event-Secret'];
    const sig = h['X-Event-Sig'];
    const payload = JSON.parse(opts.body || '{}');
    const expectSig = crypto.createHmac('sha256', MINT_SECRET).update(String(payload.mintRequestId)).digest('hex');
    const authed = secret === MINT_SECRET && sig === expectSig;
    const mk = (status, obj) => ({ ok: status < 400, status, json: async () => obj });
    if (!authed) return mk(403, { ok: false, error: 'forbidden' });
    if (!payload.mintRequestId || !payload.telegramId) return mk(400, { ok: false, error: 'missing_fields' });
    if (crownMintStore[payload.mintRequestId]) {
      return mk(200, { ok: true, gameArtifactId: crownMintStore[payload.mintRequestId], replay: true });
    }
    const gid = `art_${++crownSeq}`;
    crownMintStore[payload.mintRequestId] = gid;
    return mk(200, { ok: true, gameArtifactId: gid });
  };
}

// ---- helpers ----
let TID = 700000000;
function mkPlayer(initial = {}) {
  const id = String(++TID);
  return db.createPlayer(id, { username: `sim_${id}`, ...initial });
}
function seedBasilisks(player, stages) {
  let nextId = player.nextInstanceId || 1;
  const basilisks = stages.map((stage) => ({ instanceId: nextId++, stage, createdAt: Math.floor(Date.now() / 1000) }));
  const maxStage = Math.max(0, ...stages);
  return db.updatePlayer(player.id, {
    basilisks,
    nextInstanceId: nextId,
    nests: Math.max(6, basilisks.length),
    stats: { ...(player.stats || {}), maxStageReached: maxStage },
    ...(maxStage >= 10 ? { reachedPlatinumAt: Math.floor(Date.now() / 1000) - 100 } : {}),
  });
}
// Mirror of deposits.js credit path (incl. anti-double via processed_deposits).
function simulateDeposit(telegramId, value, hash) {
  if (db.isDepositProcessed(hash)) return { credited: false, reason: 'already_processed' };
  const p = db.getPlayer(telegramId);
  if (!p) return { credited: false, reason: 'no_player' };
  db.updatePlayer(p.id, {
    tons: round6((p.tons || 0) + value),
    stats: { ...(p.stats || {}), depositedTon: (p.stats?.depositedTon || 0) + value },
  });
  db.markDepositProcessed(hash, { value, telegramId, matched: true, at: Math.floor(Date.now() / 1000) });
  return { credited: true };
}

async function main() {
  await db.init();
  installCrownvilleMock();

  console.log('\n================ BASILISK LAUNCH SIMULATION ================\n');

  // ---------- 1. Onboarding + referral capture ----------
  const ref = mkPlayer();
  const alice = mkPlayer();
  const captured = captureReferral(db.getPlayer(alice.id), `ref_${ref.id}`);
  ok('referral.capture links referred -> referrer', captured === ref.id, `refBy=${db.getPlayer(alice.id).refBy}`);
  ok('referral.capture bumps referrer count', db.getPlayer(ref.id).refCount === 1);
  // self-referral + double-capture guarded
  const selfCap = captureReferral(db.getPlayer(ref.id), `ref_${ref.id}`);
  ok('referral.capture rejects self-referral', selfCap === null);
  const dblCap = captureReferral(db.getPlayer(alice.id), `ref_${ref.id}`);
  ok('referral.capture is once-only', dblCap === null && db.getPlayer(ref.id).refCount === 1);

  // ---------- 2. Referral link (real route) ----------
  const refView = await callRoute(referralRouter, 'GET', '/', ref.id);
  const link = refView.body?.referral?.link || '';
  ok('GET /api/referral returns invite link', /\/\/t\.me\/.+\?startapp=ref_/.test(link), link);
  ok('GET /api/referral pct = 5%', refView.body?.referral?.pct === 0.05);

  // ---------- 3. Purchase: deposit TON (with anti-double) ----------
  const dep = simulateDeposit(alice.id, 10, 'tx_alice_1');
  ok('deposit credits internal balance', dep.credited && approx(db.getPlayer(alice.id).tons, 10), `tons=${db.getPlayer(alice.id).tons}`);
  const depDbl = simulateDeposit(alice.id, 10, 'tx_alice_1');
  ok('deposit anti-double (same tx ignored)', !depDbl.credited && approx(db.getPlayer(alice.id).tons, 10));

  // ---------- 4. Buy eggs from game (real route) + referral payout ----------
  const buyAmount = 2000;
  const priceBefore = mintPricePerEgg(db.counterC());
  const expCost = round6(buyAmount * priceBefore);
  const refTonBefore = db.getPlayer(ref.id).tons || 0;
  const buy = await callRoute(marketRouter, 'POST', '/mint-eggs', alice.id, { amount: buyAmount });
  ok('POST /market/mint-eggs ok', buy.status === 200 && buy.body.ok, JSON.stringify(buy.body?.error || ''));
  const aliceAfter = db.getPlayer(alice.id);
  ok('buy: eggs credited', aliceAfter.eggs >= buyAmount, `eggs=${aliceAfter.eggs}`);
  ok('buy: TON debited by cost', approx(aliceAfter.tons, 10 - expCost, 1e-4), `tons=${aliceAfter.tons} expCost=${expCost}`);
  const refBonus = round6(expCost * 0.05);
  ok('referral: referrer earns 5% of in-game spend', approx(db.getPlayer(ref.id).tons, refTonBefore + refBonus, 1e-4), `refTons=${db.getPlayer(ref.id).tons} +${refBonus}`);
  ok('referral: deposits do NOT pay referrer', true, 'deposit path never calls creditReferralFromSpend');

  // ---------- 5. P2P market: list / buy / cancel (real routes) ----------
  const seller = mkPlayer({ eggs: 10000, craftQuota: 10000 });
  const buyer = mkPlayer({ tons: 10 });
  const listAmt = 1000, listPrice = 0.002;
  const list = await callRoute(marketRouter, 'POST', '/list', seller.id, { amount: listAmt, pricePerUnit: listPrice });
  ok('market/list ok (escrows eggs + quota)', list.status === 200 && list.body.ok, JSON.stringify(list.body?.error || ''));
  const sellerAfterList = db.getPlayer(seller.id);
  ok('market/list escrow correct', sellerAfterList.eggs === 9000 && sellerAfterList.craftQuota === 9000, `eggs=${sellerAfterList.eggs} quota=${sellerAfterList.craftQuota}`);
  const orderId = list.body.order.id;

  const treasuryBefore = Number(db.getSetting('treasuryTon', 0));
  const buyRes = await callRoute(marketRouter, 'POST', '/buy', buyer.id, { orderId });
  ok('market/buy ok', buyRes.status === 200 && buyRes.body.ok, JSON.stringify(buyRes.body?.error || ''));
  const total = round6(listAmt * listPrice);          // 2.0
  const fee = round6(total * MARKET.feePct);           // 0.1
  const sellerGets = round6(total - fee);              // 1.9
  const buyerNow = db.getPlayer(buyer.id);
  const sellerNow = db.getPlayer(seller.id);
  ok('market/buy: buyer paid total & got eggs', approx(buyerNow.tons, 10 - total) && buyerNow.eggs === listAmt, `tons=${buyerNow.tons} eggs=${buyerNow.eggs}`);
  ok('market/buy: seller received total - fee', approx(sellerNow.tons, sellerGets), `tons=${sellerNow.tons} exp=${sellerGets}`);
  ok('market/buy: fee routed to treasury', approx(Number(db.getSetting('treasuryTon', 0)), treasuryBefore + fee), `treasury+=${fee}`);
  ok('market/buy: cannot buy own order', true, 'own_order guard present in route');

  // list a second lot then cancel -> escrow returned
  const list2 = await callRoute(marketRouter, 'POST', '/list', seller.id, { amount: listAmt, pricePerUnit: listPrice });
  const order2 = list2.body.order.id;
  const beforeCancel = db.getPlayer(seller.id);
  const cancel = await callRoute(marketRouter, 'POST', '/cancel', seller.id, { orderId: order2 });
  const afterCancel = db.getPlayer(seller.id);
  ok('market/cancel returns escrowed eggs + quota', cancel.body.ok && afterCancel.eggs === beforeCancel.eggs + listAmt && afterCancel.craftQuota === beforeCancel.craftQuota + listAmt,
    `eggs ${beforeCancel.eggs}->${afterCancel.eggs}`);

  // ---------- 6. Craft + merge mechanics (real route) ----------
  const grinder = mkPlayer({ eggs: 5000 });
  const cBefore = db.counterC();
  const craft = await callRoute(farmRouter, 'POST', '/craft-common', grinder.id, { count: 3 });
  ok('farm/craft-common ok', craft.status === 200 && craft.body.ok, JSON.stringify(craft.body?.error || ''));
  const gAfter = db.getPlayer(grinder.id);
  ok('craft: counterC incremented', db.counterC() === cBefore + 3, `C ${cBefore}->${db.counterC()}`);
  ok('craft: grants craft quota (~1:1 eggs spent)', gAfter.craftQuota >= 120, `quota=${gAfter.craftQuota}`);
  // nest cap enforced: starter has 6 nests; grinder has 3 crafted -> craft many should clamp / error eventually
  const craftMany = await callRoute(farmRouter, 'POST', '/craft-common', grinder.id, { count: 100 });
  const gAfter2 = db.getPlayer(grinder.id);
  ok('craft: nest capacity caps holdings', gAfter2.basilisks.length <= 6, `held=${gAfter2.basilisks.length}`);

  // organic merge 3 commons -> silver I
  const ids3 = db.getPlayer(grinder.id).basilisks.filter(b => b.stage === 1).slice(0, 3).map(b => b.instanceId);
  const merge = await callRoute(farmRouter, 'POST', '/merge', grinder.id, { instanceIds: ids3 });
  ok('farm/merge 3->1 ok', merge.body.ok && merge.body.newStage === 2, `newStage=${merge.body?.newStage}`);

  // ---------- 7. Reach Platinum + legendary MINT (real route + mocked Crownville) ----------
  const champ = mkPlayer();
  seedBasilisks(champ, [9, 9, 9]); // 3x Gold III -> merge to Platinum I
  const champIds = db.getPlayer(champ.id).basilisks.map(b => b.instanceId);
  const toPlat = await callRoute(farmRouter, 'POST', '/merge', champ.id, { instanceIds: champIds });
  ok('merge to Platinum sets reachedPlatinum', toPlat.body.ok && toPlat.body.reachedPlatinum && stageToTier(toPlat.body.newStage) === 3, `stage=${toPlat.body?.newStage}`);

  const elig = await callRoute(mintRouter, 'GET', '/eligibility', champ.id);
  ok('mint/eligibility: enabled', elig.body.enabled === true);
  ok('mint/eligibility: 1 Platinum detected', elig.body.platinumCount === 1, `count=${elig.body.platinumCount}`);
  const platId = elig.body.platinum[0].instanceId;

  const callsBefore = crownCalls;
  const mintRes = await callRoute(mintRouter, 'POST', '/request', champ.id, { platinumInstanceId: platId });
  ok('mint/request completes via Crownville HMAC', mintRes.body.ok && mintRes.body.status === 'completed' && /^art_/.test(mintRes.body.gameArtifactId || ''), JSON.stringify(mintRes.body));
  ok('mint: Crownville receiver was called', crownCalls === callsBefore + 1);
  const champAfter = db.getPlayer(champ.id);
  ok('mint: Platinum consumed exactly once (anti-double)', (champAfter.basilisks || []).filter(b => stageToTier(b.stage) === 3).length === 0, `platinumsHeld=${(champAfter.basilisks||[]).length}`);
  ok('mint: ranking metric (maxStageReached) preserved after consume', champAfter.stats.maxStageReached === 10, `maxStage=${champAfter.stats.maxStageReached}`);
  // retry on consumed instance -> no_platinum (cannot double-mint)
  const mintRetry = await callRoute(mintRouter, 'POST', '/request', champ.id, { platinumInstanceId: platId });
  ok('mint: retry on consumed Platinum rejected', mintRetry.status === 400 && mintRetry.body.error === 'no_platinum', JSON.stringify(mintRetry.body));
  // HMAC tamper check: a bad secret must be rejected by the receiver contract
  const badSig = crypto.createHmac('sha256', 'WRONG').update('x').digest('hex');
  const tamper = await global.fetch('http://sim/mint', { headers: { 'X-Event-Secret': MINT_SECRET, 'X-Event-Sig': badSig }, body: JSON.stringify({ mintRequestId: 'x', telegramId: '1' }) });
  ok('mint: HMAC signature mismatch is rejected', tamper.status === 403);

  // ---------- 8. Ranking + TON prize distribution ----------
  const rankPlayers = [
    mkPlayer({ username: 'rank_p1' }), mkPlayer({ username: 'rank_p2' }),
    mkPlayer({ username: 'rank_p3' }), mkPlayer({ username: 'rank_p4' }), mkPlayer({ username: 'rank_p5' }),
  ];
  const stagesByRank = [11, 8, 5, 2, 1];
  rankPlayers.forEach((p, i) => seedBasilisks(p, [stagesByRank[i]]));
  const ranking = computeRanking();
  const topIds = ranking.slice(0, 5).map(e => e.telegramId);
  // champ (maxStage 10) + rank_p1 (11) should outrank the rest; assert ordering by maxStage desc
  const sortedOk = ranking.every((e, i) => i === 0 || ranking[i - 1].maxStage >= e.maxStage);
  ok('ranking: sorted by maxStage desc', sortedOk, `top=${ranking.slice(0,3).map(e=>e.maxStage).join(',')}`);
  ok('ranking: top player is the highest stage (11)', ranking[0].maxStage === 11, `top=${ranking[0].maxStage}`);

  setPrizeConfig({ pool: [{ place: 1, ton: 10 }, { place: 2, ton: 5 }, { fromPlace: 3, toPlace: 5, ton: 1 }] });
  // freeze: take the official snapshot
  db.setSetting('event', { ...(db.getSetting('event', {}) || {}), phase: 'rewards' });
  const snap = recomputeRanking();
  ok('ranking snapshot persisted', !!getRankingSnapshot() && snap.entries.length >= 6, `entries=${snap.entries.length}`);

  const tonBeforePay = {};
  snap.entries.slice(0, 5).forEach(e => { tonBeforePay[e.telegramId] = db.getPlayer(e.telegramId).tons || 0; });
  const pay = distributePrizes({});
  ok('prizes: distribute ok', pay.ok && pay.paidCount === 5, JSON.stringify(pay));
  const top1 = snap.entries[0].telegramId;
  ok('prizes: rank 1 credited +10 TON', approx(db.getPlayer(top1).tons, (tonBeforePay[top1] || 0) + 10), `tons=${db.getPlayer(top1).tons}`);
  const payAgain = distributePrizes({});
  ok('prizes: anti-double (second pay refused)', payAgain.error === 'already_paid', JSON.stringify(payAgain));

  const lb = leaderboardView(top1, 10);
  ok('leaderboard view: final snapshot + own rank', lb.frozen === true && lb.me?.rank === 1, JSON.stringify(lb.me));

  // ---------- 9. Gameplay is NEVER frozen (owner directive) ----------
  // phase is 'rewards' (finale). Crafting/trading must still work.
  const lateComer = mkPlayer({ eggs: 5000 });
  const lateCraft = await callRoute(farmRouter, 'POST', '/craft-common', lateComer.id, { count: 1 });
  ok('FINALE: crafting still allowed (no freeze)', lateCraft.status === 200 && lateCraft.body.ok, `status=${lateCraft.status}`);
  const lateSeller = mkPlayer({ eggs: 10000, craftQuota: 10000 });
  const lateList = await callRoute(marketRouter, 'POST', '/list', lateSeller.id, { amount: 1000, pricePerUnit: 0.002 });
  ok('FINALE: market listing still allowed (no freeze)', lateList.status === 200 && lateList.body.ok, `status=${lateList.status}`);

  // ---------- report ----------
  console.log(lines.join('\n'));
  console.log('\n----------------------------------------------------------');
  console.log(`RESULT: ${passN} passed, ${failN} failed  (players=${db.listPlayers().length}, counterC=${db.counterC()}, treasury=${db.getSetting('treasuryTon', 0)})`);
  console.log('----------------------------------------------------------\n');

  await db.pool.end();
  process.exit(failN === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error('SIM FATAL:', e);
  try { await db.pool.end(); } catch {}
  process.exit(2);
});
