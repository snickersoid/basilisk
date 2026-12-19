// Self-serve advertising tasks + market-maker egg buyback.
//
// An advertiser funds a "subscribe to my channel" task with TON from their game
// balance. 80% of the budget goes into a buyback fund that the market-maker tick
// spends buying (and BURNING) the cheapest eggs off the P2P market — a sink that
// pays egg-sellers and props the egg price. 20% goes to the game treasury. Users
// who subscribe earn eggs; the total emitted egg-value is 40% of the budget, so
// the buyback removes ~2x the eggs it emits and the egg price only grows.
import crypto from 'crypto';
import db from './db.js';
import { creditReferralFromTaskEarn } from './referral.js';   // TAXI-REF
import { AD_TASKS, marketFloorPerEgg } from './config.js';

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_ID = BOT_TOKEN.split(':')[0];

// Ordered engagement actions an advertiser can buy. `subscribe` is verified via
// Telegram membership (bot must be channel admin); `like`/`comment` target a
// specific post and are trust-verified (like the `join` type) — the bot cannot
// read who liked/commented, so completion follows the same simulated-check flow.
const AD_TITLES = { subscribe: 'Подписка на канал', like: 'Лайк на пост', comment: 'Комментарий к посту', retain: 'Удержание на канале' };

function treasuryAdd(amount) {
  const cur = Number(db.getSetting('treasuryTon', 0));
  db.setSetting('treasuryTon', +(cur + amount).toFixed(6));
}
function buybackBudgetAdd(amount) {
  const cur = Number(db.getSetting('adBuybackBudgetTon', 0));
  db.setSetting('adBuybackBudgetTon', +(cur + amount).toFixed(6));
}

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
}

/** Live egg price = cheapest active sell order, never below the hard market floor. */
export function currentEggPrice() {
  let min = null;
  for (const o of db.listActiveOrders()) {
    const p = Number(o.pricePerUnit);
    if (p > 0 && (min === null || p < min)) min = p;
  }
  return Math.max(marketFloorPerEgg(), min || 0);
}

/** Preview: how many subscribers a (reward, budget) buys at the current egg price. */
export function adQuote(rewardEggs, budgetTon) {
  const X = Math.floor(Number(rewardEggs) || 0);
  const P = Number(budgetTon) || 0;
  const price = currentEggPrice();
  const maxSubs = X > 0 && price > 0 ? Math.floor((AD_TASKS.rewardValuePct * P) / (X * price)) : 0;
  return {
    eggPrice: price,
    rewardEggs: X,
    budgetTon: P,
    maxSubscribers: Math.max(0, maxSubs),
    buybackTon: +(P * AD_TASKS.buybackPct).toFixed(4),
    treasuryTon: +(P * AD_TASKS.treasuryPct).toFixed(4),
    minBudgetTon: AD_TASKS.minBudgetTon,
  };
}

/** Our bot must be an ADMIN of the channel to verify subscriptions. */
export async function botIsAdmin(chatId) {
  try {
    const r = await tg('getChatMember', { chat_id: chatId, user_id: Number(BOT_ID) });
    const s = r?.result?.status;
    return s === 'administrator' || s === 'creator';
  } catch { return false; }
}

/** Create + fund an advertising subscribe-task. Debits the advertiser's TON, splits
 *  the budget (buyback fund + treasury), sizes the subscriber cap from the egg price. */
/** Normalize a channel input (@name, t.me/name, https://t.me/name, numeric id) to a
 *  Telegram chat_id (@name or -100…) + a public display link. */
function normalizeChat(raw) {
  let s = String(raw || '').trim();
  const m = s.match(/t\.me\/(?:s\/)?([^/?#]+)/i);
  if (m) s = '@' + m[1];
  if (/^-?\d+$/.test(s)) return { chatId: s, link: null };
  const name = s.replace(/^@/, '');
  if (!name) return { chatId: null, link: null };
  return { chatId: '@' + name, link: 'https://t.me/' + name };
}

export async function fundAdTask({ advertiserId, chatId, link, rewardEggs, budgetTon, budgetEggs, currency = 'ton', action = 'subscribe' }) {
  if (!AD_TASKS.enabled) return { error: 'ad_tasks_disabled' };
  const ACT = ['subscribe', 'like', 'comment', 'retain'].includes(action) ? action : 'subscribe';
  const isSub = ACT === 'subscribe';
  const isRetain = ACT === 'retain';
  const needsChannel = isSub || isRetain; // membership must be verifiable → bot admin
  if (needsChannel) {
    const norm = normalizeChat(chatId || link);
    chatId = norm.chatId;
    link = link && /t\.me\//i.test(link) ? link : (norm.link || link);
  } else {
    // like/comment target a specific POST — keep the raw link, no channel/admin.
    link = String(link || chatId || '').trim();
    chatId = null;
    // Anti-scam (Oleg 2026-07-30): like/comment task links must be TELEGRAM (t.me) — blocks casino/scam external URLs.
    const _l = link.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    if (!/^(t\.me|telegram\.me)\//i.test(_l) && !/^@[\w_]+$/.test(link)) return { error: 'link_must_be_telegram' };
  }
  const X = Math.floor(Number(rewardEggs) || 0);
  const P = +(Number(budgetTon) || 0).toFixed(4);
  if (needsChannel ? !chatId : !link) return { error: needsChannel ? 'chat_required' : 'link_required' };
  if (!(X >= AD_TASKS.rewardEggsMin && X <= AD_TASKS.rewardEggsMax)) {
    return { error: 'reward_out_of_range', min: AD_TASKS.rewardEggsMin, max: AD_TASKS.rewardEggsMax };
  }

  // Retention (Oleg 2026-07-29): advertiser funds an egg POOL; each enrolled player
  // who stays subscribed earns X eggs/day (paid by retentionTick) until the pool empties.
  if (isRetain) {
    const advertiser = db.getPlayer(advertiserId);
    if (!advertiser) return { error: 'player_not_found' };
    if (!(await botIsAdmin(chatId))) return { error: 'bot_not_admin' };
    let pool = 0, currency2 = currency === 'eggs' ? 'eggs' : 'ton';
    if (currency2 === 'eggs') {
      const E = Math.floor(Number(budgetEggs) || 0);
      if (!(E >= AD_TASKS.minBudgetEggs)) return { error: 'below_min_budget_eggs', min: AD_TASKS.minBudgetEggs };
      if ((advertiser.eggs || 0) < E) return { error: 'insufficient_eggs', need: E, have: Math.floor(advertiser.eggs || 0) };
      pool = Math.floor(E * (1 - (AD_TASKS.eggCommissionPct || 0.10)));
      db.updatePlayer(advertiserId, { eggs: Math.floor((advertiser.eggs || 0) - E) });
    } else {
      if (!(P >= AD_TASKS.minBudgetTon)) return { error: 'below_min_budget', min: AD_TASKS.minBudgetTon };
      if ((advertiser.tons || 0) < P) return { error: 'insufficient_ton', need: P, have: +(advertiser.tons || 0).toFixed(4) };
      const price = currentEggPrice();
      pool = Math.floor((AD_TASKS.rewardValuePct * P) / price);
      db.updatePlayer(advertiserId, { tons: +((advertiser.tons || 0) - P).toFixed(6) });
      buybackBudgetAdd(P * AD_TASKS.buybackPct);
      treasuryAdd(+(P * AD_TASKS.treasuryPct).toFixed(6));
    }
    const personDays = Math.floor(pool / X);
    if (personDays < 1) return { error: 'budget_too_low_for_reward' };
    const id = 'ad_' + crypto.randomBytes(5).toString('hex');
    const task = {
      id, type: 'retain', title: AD_TITLES.retain, rewardEggs: X, link: link || null,
      chatId, advertiserId, action: 'retain', paid: true, currency: currency2,
      budgetEggsRemaining: pool, enrolled: {}, active: true, createdAt: Math.floor(Date.now() / 1000),
    };
    db.upsertTask(id, task);
    console.log(`[ad-task] ${advertiserId} funded RETAIN ${id}: pool ${pool} eggs, ${X}/day → up to ${personDays} person-days`);
    return { ok: true, task, quote: { personDays, rewardEggsPerDay: X, pool, currency: currency2 } };
  }

  // Pay with EGGS instead of TON (Oleg 2026-07-29): 10% commission is burned, the rest funds rewards.
  if (currency === 'eggs') {
    const advertiser = db.getPlayer(advertiserId);
    if (!advertiser) return { error: 'player_not_found' };
    const E = Math.floor(Number(budgetEggs) || 0);
    if (!(E >= AD_TASKS.minBudgetEggs)) return { error: 'below_min_budget_eggs', min: AD_TASKS.minBudgetEggs };
    if ((advertiser.eggs || 0) < E) return { error: 'insufficient_eggs', need: E, have: Math.floor(advertiser.eggs || 0) };
    if (isSub && !(await botIsAdmin(chatId))) return { error: 'bot_not_admin' };
    const N = Math.floor((E * (1 - (AD_TASKS.eggCommissionPct || 0.10))) / X);
    if (N < 1) return { error: 'budget_too_low_for_reward' };
    db.updatePlayer(advertiserId, { eggs: Math.floor((advertiser.eggs || 0) - E) });
    const id = 'ad_' + crypto.randomBytes(5).toString('hex');
    const task = {
      id, type: isSub ? 'subscribe' : ACT,
      title: isSub ? (link ? String(link).slice(0, 80) : AD_TITLES.subscribe) : AD_TITLES[ACT],
      rewardEggs: X, link: link || null, chatId, advertiserId, action: ACT,
      paid: true, currency: 'eggs', budgetEggs: E, maxClaims: N, claims: 0,
      active: true, createdAt: Math.floor(Date.now() / 1000),
    };
    db.upsertTask(id, task);
    console.log(`[ad-task] ${advertiserId} funded ${id} with ${E} eggs -> ${N} subs @ ${X} eggs (10% burned)`);
    return { ok: true, task, quote: { maxSubscribers: N, rewardEggs: X, budgetEggs: E, currency: 'eggs' } };
  }

  if (!(P >= AD_TASKS.minBudgetTon)) return { error: 'below_min_budget', min: AD_TASKS.minBudgetTon };

  const advertiser = db.getPlayer(advertiserId);
  if (!advertiser) return { error: 'player_not_found' };
  if ((advertiser.tons || 0) < P) return { error: 'insufficient_ton', need: P, have: +(advertiser.tons || 0).toFixed(4) };

  if (isSub && !(await botIsAdmin(chatId))) return { error: 'bot_not_admin' };

  const price = currentEggPrice();
  const N = Math.floor((AD_TASKS.rewardValuePct * P) / (X * price));
  if (N < 1) return { error: 'budget_too_low_for_reward' };

  db.updatePlayer(advertiserId, { tons: +((advertiser.tons || 0) - P).toFixed(6) });
  buybackBudgetAdd(P * AD_TASKS.buybackPct);
  treasuryAdd(+(P * AD_TASKS.treasuryPct).toFixed(6));

  const id = 'ad_' + crypto.randomBytes(5).toString('hex');
  const task = {
    id,
    type: isSub ? 'subscribe' : ACT,
    title: isSub ? (link ? String(link).slice(0, 80) : AD_TITLES.subscribe) : AD_TITLES[ACT],
    rewardEggs: X,
    link: link || null,
    chatId,
    advertiserId,
    action: ACT,
    paid: true,
    budgetTon: P,
    maxClaims: N,
    claims: 0,
    priceAtFund: price,
    active: true,
    createdAt: Math.floor(Date.now() / 1000),
  };
  db.upsertTask(id, task);
  console.log(`[ad-task] ${advertiserId} funded ${id}: ${P} TON → ${N} subs @ ${X} eggs (price ${price})`);
  return { ok: true, task, quote: adQuote(X, P) };
}

/** Register one completed subscription against a paid task's budget; close when exhausted. */
export function consumeAdSlot(task) {
  if (!task || !task.paid) return;
  const claims = (task.claims || 0) + 1;
  const patch = { ...task, claims };
  if (claims >= (task.maxClaims || 0)) patch.active = false;
  db.upsertTask(task.id, patch);
}

/** Market-maker: spend the buyback fund on the cheapest eggs, burning them. */
export function tickBuyback() {
  let budget = Number(db.getSetting('adBuybackBudgetTon', 0));
  if (budget < 0.0001) return 0;
  const orders = db.listActiveOrders()
    .filter(o => Number(o.pricePerUnit) > 0 && Number(o.amount) > 0)
    .sort((a, b) => a.pricePerUnit - b.pricePerUnit); // cheapest first
  let spent = 0, burned = 0;
  for (const o of orders) {
    const total = +(o.amount * o.pricePerUnit).toFixed(6);
    if (total > budget + 1e-9) continue; // whole-lot only; skip lots we can't fully afford
    db.updateOrder(o.id, { status: 'sold', buyerId: 'AD_BUYBACK', soldAt: Math.floor(Date.now() / 1000), buyback: true });
    const seller = db.getPlayer(o.sellerId);
    if (seller) db.updatePlayer(seller.id, { tons: +((seller.tons || 0) + total).toFixed(6) });
    // eggs are NOT credited to anyone → burned (removed from circulation)
    budget = +(budget - total).toFixed(6);
    spent += total; burned += o.amount;
    if (budget < 0.0001) break;
  }
  db.setSetting('adBuybackBudgetTon', Math.max(0, budget));
  if (spent > 0) console.log(`[ad-buyback] spent ${spent.toFixed(4)} TON, burned ${burned} eggs, fund left ${budget.toFixed(4)}`);
  return burned;
}

/** Is a user currently a member of a channel? (retention payouts) */
async function isMemberOf(chatId, userId) {
  try {
    const r = await tg('getChatMember', { chat_id: chatId, user_id: Number(userId) });
    return ['member', 'administrator', 'creator'].includes(r?.result?.status);
  } catch { return false; }
}

/** Retention payout tick: for each active retain task, pay every enrolled player who
 *  is still subscribed X eggs, at most once per calendar day, until the pool empties.
 *  Each player is checked at most once/day (lastDay guard) to bound Telegram API calls. */
export async function retentionTick() {
  const day = Math.floor(Date.now() / 86400000);
  let paidTotal = 0;
  for (const task of db.listTasks()) {
    if (task.type !== 'retain' || task.active === false) continue;
    const X = Math.floor(task.rewardEggs || 0);
    let pool = Math.floor(task.budgetEggsRemaining || 0);
    if (X < 1 || pool < X) { if (task.active !== false) db.upsertTask(task.id, { ...task, active: false }); continue; }
    const enrolled = { ...(task.enrolled || {}) };
    let touched = false;
    for (const pid of Object.keys(enrolled)) {
      if (pool < X) break;
      const rec = { ...(enrolled[pid] || {}) };
      if (rec.lastDay === day) continue;          // already processed today
      const member = await isMemberOf(task.chatId, Number(pid));
      rec.lastDay = day;                           // one check/day regardless of outcome
      if (member) {
        const player = db.getPlayer(Number(pid));
        if (player) {
          db.updatePlayer(player.id, { eggs: (player.eggs || 0) + X });
          creditReferralFromTaskEarn(player.id, X, false);   // TAXI-REF retain
          pool -= X; paidTotal += X;
        }
      }
      enrolled[pid] = rec;
      touched = true;
    }
    if (touched) db.upsertTask(task.id, { ...task, enrolled, budgetEggsRemaining: pool, active: pool >= X });
  }
  if (paidTotal > 0) console.log(`[retention] paid ${paidTotal} eggs to retained subscribers`);
  return paidTotal;
}
