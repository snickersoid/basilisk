import db from './db.js';
import { notifyPlayer } from './notify.js';
import { advertisersOf } from './ad-scales.js';   // ADS-SCALES

// Referral rewards mirror Crownville's safe model: the referrer earns a % of
// the TON their referrals SPEND IN-GAME (buying eggs from the game), never from
// deposits or withdrawals — so a fake referral can't farm bonuses without
// actually spending real TON.
export const REFERRAL_PCT = 0.05;
// Ambassadors get a higher cut (Oleg 2026-07-02). Flag lives on the referrer's
// player record (`ambassador: true`), set via admin. Bonus is always paid in TON.
export const AMBASSADOR_PCT = 0.10;

// Effective referral rate for a given referrer record.
export function referralPctFor(player) {
  return player && player.ambassador ? AMBASSADOR_PCT : REFERRAL_PCT;
}

// Parse a start param into a referrer telegram id. Accepts `ref_<id>`, `r<id>`
// or a bare numeric id.
export function parseRefId(param) {
  if (!param) return null;
  const m = String(param).match(/(\d{4,})/);
  return m ? m[1] : null;
}

// Pending referrals captured by the bot (/start ref_<id>) before the user has
// ever opened the mini app. Stored in settings, consumed on onboarding.
function loadPending() {
  return db.getSetting('pendingReferrals', {}) || {};
}
export function recordPendingReferral(userId, refId) {
  userId = String(userId); refId = String(refId);
  if (userId === refId) return false;
  const pending = loadPending();
  if (pending[userId]) return false; // first one wins
  pending[userId] = { refBy: refId, at: Math.floor(Date.now() / 1000) };
  db.setSetting('pendingReferrals', pending);
  return true;
}
function consumePending(userId) {
  const pending = loadPending();
  const rec = pending[String(userId)];
  if (!rec) return null;
  delete pending[String(userId)];
  db.setSetting('pendingReferrals', pending);
  return rec.refBy;
}

// --- Referral-click ledger (Oleg 2026-09-25) --------------------------------
// Persistent trail of EVERY referral-link open, WITH the attribution outcome —
// so we can trace who went through whose invite link even when they were NOT
// counted as a referral (already a player, already had a referrer, self-click,
// or the referrer doesn't exist). Answers "можешь отслеживать таких людей?".
// Keyed by REFERRER id → list of { user, at, lastAt, count, outcome }.
// Outcomes: 'attributed' | 'already_referred' | 'self' | 'referrer_missing'.
// NOTE: only records clicks from this deploy onward — there is no historical
// backfill, because clicks were never logged before.
const REF_CLICKS_KEY = 'refClicks';
export function recordRefClick(userId, refId, outcome) {
  refId = parseRefId(refId);
  if (!refId || !userId) return;
  userId = String(userId);
  const log = db.getSetting(REF_CLICKS_KEY, {}) || {};
  const arr = log[refId] || (log[refId] = []);
  const now = Math.floor(Date.now() / 1000);
  const prev = arr.find(e => e.user === userId);
  if (prev) {
    prev.lastAt = now; prev.outcome = outcome; prev.count = (prev.count || 1) + 1;
  } else {
    arr.push({ user: userId, at: now, lastAt: now, count: 1, outcome });
  }
  if (arr.length > 3000) log[refId] = arr.slice(-3000); // cap per referrer
  db.setSetting(REF_CLICKS_KEY, log);
}

// Read the click ledger for one referrer, enriched with each clicker's LIVE
// attribution (their current refBy + username) so it's obvious who was counted
// and who "went through the link but wasn't counted".
export function refClicksFor(refId) {
  refId = String(refId);
  const log = db.getSetting(REF_CLICKS_KEY, {}) || {};
  const arr = log[refId] || [];
  return arr
    .map(e => {
      const p = db.getPlayer(e.user);
      return {
        user: e.user,
        username: p?.username || '',
        at: e.at,
        lastAt: e.lastAt || e.at,
        count: e.count || 1,
        outcome: e.outcome,
        currentRefBy: p?.refBy || null,
        counted: !!(p && String(p.refBy) === refId),
      };
    })
    .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
}

// Link a (new) player to their referrer. Idempotent + abuse-guarded:
//  - only once (refBy can't be overwritten)
//  - no self-referral
//  - referrer must already exist
export function captureReferral(player, startParam) {
  if (!player || player.refBy) return null;
  const fromParam = parseRefId(startParam);
  const refId = fromParam || consumePending(player.id);
  if (!refId || String(refId) === String(player.id)) return null;
  const referrer = db.getPlayer(refId);
  if (!referrer) return null;

  db.updatePlayer(player.id, { refBy: String(refId), refAt: Math.floor(Date.now() / 1000) });
  db.updatePlayer(referrer.id, {
    refCount: (referrer.refCount || 0) + 1,
    refList: [...(referrer.refList || []), String(player.id)].slice(-500),
  });
  recordRefClick(player.id, refId, 'attributed');
  // REF-NOTIFY 02.12 (Олег): пригласившему — сообщение в бота о новом реферале.
  const who = player.username ? '@' + String(player.username).replace(/[<>&]/g, '') : `ID ${player.id}`;
  const total = (referrer.refCount || 0) + 1;
  notifyPlayer(referrer.id, `👥 Новый реферал: ${who} пришёл по вашей ссылке! Всего приглашено: ${total}\n👥 New referral: ${who} joined via your link! Total invited: ${total}`);
  return String(refId);
}

// ── FIRST-BUY (Олег 04.12.2026) ────────────────────────────────────────────────
// Пригласившему — 500 яиц, когда приглашённый ВПЕРВЫЕ что-то купит за TON, Stars или CROWN
// (покупка яиц у игры, рынок, золотые яйца). Один раз на приглашённого (отметка refFirstBuyAt),
// за вход не платим — фейковыми аккаунтами не нафармить. Яйца сверху (как 2% Такси). Учёт — settings.refFirstBuyPaid.
export const FIRST_BUY_BONUS_EGGS = 500;
// Только друзья, приглашённые после запуска правила: у старых рефералов первая покупка уже была раньше.
export const FIRST_BUY_SINCE = Math.floor(Date.parse('2026-12-04T03:00:00+03:00') / 1000);
export function creditFirstBuyBonus(spenderId) {
  try {
    const spender = db.getPlayer(spenderId);
    if (!spender || !spender.refBy || spender.refFirstBuyAt || String(spender.refBy) === String(spender.id)) return 0;
    if (!spender.refAt || Number(spender.refAt) < FIRST_BUY_SINCE) return 0;
    const ref = db.getPlayer(spender.refBy);
    const now = Math.floor(Date.now() / 1000);
    db.updatePlayer(spender.id, { refFirstBuyAt: now });
    if (!ref || ref.banned) return 0;
    db.updatePlayer(ref.id, {
      eggs: (ref.eggs || 0) + FIRST_BUY_BONUS_EGGS,
      referralEarnedFirstBuyEggs: (ref.referralEarnedFirstBuyEggs || 0) + FIRST_BUY_BONUS_EGGS,
    });
    const st = db.getSetting('refFirstBuyPaid', null) || {};
    db.setSetting('refFirstBuyPaid', { eggs: (st.eggs || 0) + FIRST_BUY_BONUS_EGGS, n: (st.n || 0) + 1, since: st.since || now, lastAt: now });
    const who = spender.username ? '@' + String(spender.username).replace(/[<>&]/g, '') : `ID ${spender.id}`;
    notifyPlayer(ref.id, `🎉 Ваш друг ${who} сделал первую покупку — вам +${FIRST_BUY_BONUS_EGGS} 🥚\n🎉 Your friend ${who} made their first purchase — +${FIRST_BUY_BONUS_EGGS} 🥚 for you`);
    return FIRST_BUY_BONUS_EGGS;
  } catch (e) {
    console.error('[first-buy]', e && e.message);
    return 0;
  }
}

// Credit the referrer 5% of TON a referral spent in-game. Call from real
// TON-spend paths only (mint-eggs), NOT deposits/withdrawals/P2P market.
export function creditReferralFromSpend(spenderId, tonSpent) {
  if (!tonSpent || tonSpent <= 0) return null;
  creditFirstBuyBonus(spenderId);   // FIRST-BUY
  const spender = db.getPlayer(spenderId);
  if (!spender || !spender.refBy) return null;
  const referrer = db.getPlayer(spender.refBy);
  if (!referrer) return null;

  const bonus = +(tonSpent * referralPctFor(referrer)).toFixed(6);
  if (bonus <= 0) return null;
  db.updatePlayer(referrer.id, {
    tons: +((referrer.tons || 0) + bonus).toFixed(6),
    referralEarnedTon: +((referrer.referralEarnedTon || 0) + bonus).toFixed(6),
  });
  notifyPlayer(referrer.id, `🎁 +${bonus} TON реферальная награда (приглашённый потратил в игре).`);
  return { referrerId: referrer.id, bonus };
}

// Referral paid OUT OF the P2P market commission (owner 2026-07-04). When a
// referred player BUYS a lot, their referrer earns their pct (5%, or 10% for
// ambassadors) of the trade value — but taken FROM the fee we already charged,
// NOT minted on top. Capped at the fee so the game never pays more than it took.
// Returns the TON credited so the caller routes (fee - bonus) to the treasury.
export function creditReferralFromFee(spenderId, tradeTotal, fee) {
  if (Number(tradeTotal) > 0) creditFirstBuyBonus(spenderId);   // FIRST-BUY
  const spender = db.getPlayer(spenderId);
  if (!spender || !spender.refBy) return 0;
  const referrer = db.getPlayer(spender.refBy);
  if (!referrer) return 0;
  const bonus = Math.min(+Number(fee).toFixed(6), +(tradeTotal * referralPctFor(referrer)).toFixed(6));
  if (bonus <= 0) return 0;
  db.updatePlayer(referrer.id, {
    tons: +((referrer.tons || 0) + bonus).toFixed(6),
    referralEarnedTon: +((referrer.referralEarnedTon || 0) + bonus).toFixed(6),
  });
  notifyPlayer(referrer.id, `🎁 +${bonus} TON реферальная награда с покупки приглашённого на рынке.`);
  return bonus;
}

// Referral paid OUT OF the P2P market commission, in CROWN (owner/Oleg
// 2026-09-24: CROWN is the market currency for everyone). Mirrors the TON version
// but credits the referrer's CROWN balance — a CROWN trade pays the referrer in
// CROWN. Taken FROM the CROWN fee already charged, capped at the fee. Returns the
// CROWN credited so the caller routes (fee - bonus) to the treasury.
export function creditReferralFromFeeCrown(spenderId, tradeTotal, fee) {
  if (Number(tradeTotal) > 0) creditFirstBuyBonus(spenderId);   // FIRST-BUY
  const spender = db.getPlayer(spenderId);
  if (!spender || !spender.refBy) return 0;
  const referrer = db.getPlayer(spender.refBy);
  if (!referrer) return 0;
  const bonus = Math.min(+Number(fee).toFixed(2), +(tradeTotal * referralPctFor(referrer)).toFixed(2));
  if (bonus <= 0) return 0;
  db.updatePlayer(referrer.id, {
    crown: +((referrer.crown || 0) + bonus).toFixed(2),
    referralEarnedCrown: +((referrer.referralEarnedCrown || 0) + bonus).toFixed(2),
  });
  notifyPlayer(referrer.id, `🎁 +${bonus} CROWN реферальная награда с покупки приглашённого на рынке.`);
  return bonus;
}

// Referral paid OUT OF the BASILISK-market commission, in EGGS (owner/Oleg
// 2026-07-05). When a referred player BUYS a basilisk, their referrer earns
// their pct of the trade value — taken FROM the egg fee we already charged,
// capped at the fee (never minted on top). Returns eggs credited so the caller
// removes (fee - bonus) from circulation. Eggs are integers.
export function creditReferralFromFeeEggs(spenderId, tradeEggs, feeEggs) {
  const spender = db.getPlayer(spenderId);
  if (!spender || !spender.refBy) return 0;
  const referrer = db.getPlayer(spender.refBy);
  if (!referrer) return 0;
  const bonus = Math.min(Math.floor(feeEggs), Math.floor(tradeEggs * referralPctFor(referrer)));
  if (bonus <= 0) return 0;
  db.updatePlayer(referrer.id, {
    eggs: (referrer.eggs || 0) + bonus,
    referralEarnedEggs: (referrer.referralEarnedEggs || 0) + bonus,
  });
  notifyPlayer(referrer.id, `🎁 +${bonus} 🥚 реферальная награда с покупки приглашённого на рынке.`);
  return bonus;
}

// Credit the referrer a % of the STARS a referral spent in-game. Stars and TON
// are SEPARATE currencies (Oleg 2026-07-02): we do NOT convert Stars to a TON
// equivalent — a Stars purchase pays the referrer in Stars (internal balance),
// a TON purchase pays in TON. Call from Stars-spend paths only.
export function creditReferralFromStars(spenderId, starsSpent) {
  if (!starsSpent || starsSpent <= 0) return null;
  creditFirstBuyBonus(spenderId);   // FIRST-BUY
  const spender = db.getPlayer(spenderId);
  if (!spender || !spender.refBy) return null;
  const referrer = db.getPlayer(spender.refBy);
  if (!referrer) return null;

  const bonus = +(starsSpent * referralPctFor(referrer)).toFixed(4);
  if (bonus <= 0) return null;
  db.updatePlayer(referrer.id, {
    stars: +((referrer.stars || 0) + bonus).toFixed(4),
    referralEarnedStars: +((referrer.referralEarnedStars || 0) + bonus).toFixed(4),
  });
  return { referrerId: referrer.id, bonus };
}

const BOT_USERNAME = (process.env.BOT_USERNAME || '').replace(/^@/, '');
// Конкурс «Приведи друга» (Олег 19.11.2026): призы из казны Василисков (treasuryEggs), не эмиссия.
// Пока приз не выплачен, казна показывается целиком, фонд — «выделено из неё». Выплата: списать с treasuryEggs.
export const FRIENDS_CONTEST = { total: 155000, prizes: [100000, 50000, 5000], minTasks: 10, from: '2026-11-19T00:00:00+03:00', to: '2026-12-12T23:59:59+03:00' };   // Олег 19.11: финал 12.12 — вместе с концом майнинга

export function referralInfo(player) {
  const code = `ref_${player.id}`;
  // Use ?start= (classic bot deep-link), NOT ?startapp=. The startapp param only
  // reaches initData when a Main Mini App is configured in BotFather — without it
  // Telegram silently drops the param and referrals are lost (launch-night bug,
  // 2026-07-02: everyone arrived as plain /start). The ?start= flow is robust:
  // bot gets "/start ref_<id>" -> records a pending referral -> first app open
  // consumes it (see recordPendingReferral/consumePending + middleware).
  const link = BOT_USERNAME ? `https://t.me/${BOT_USERNAME}?start=${code}` : '';
  return {
    code,
    link,
    botUsername: BOT_USERNAME,
    count: player.refCount || 0,
    earnedTon: +(player.referralEarnedTon || 0).toFixed(4),
    earnedCrown: +(player.referralEarnedCrown || 0).toFixed(2),
    earnedStars: +(player.referralEarnedStars || 0).toFixed(2),
    earnedEggs: Math.floor(player.referralEarnedEggs || 0),
    earnedFirstBuyEggs: Math.floor(player.referralEarnedFirstBuyEggs || 0), firstBuyBonusEggs: FIRST_BUY_BONUS_EGGS,   // FIRST-BUY
    pct: referralPctFor(player),
    ambassador: !!player.ambassador,
    // TREASURY-PLATE (Олег 19.11.2026): казна Василисков видна всем + призовой фонд «Приведи друга» + 2% с Такси
    taxiPct: TAXI_REF_PCT,
    earnedTaxiEggs: Math.floor(player.referralEarnedTaxiEggs || 0),
    earnedTaxiCrown: +(player.referralEarnedTaxiCrown || 0).toFixed(2),
    earnedTaxiScales: Math.floor(player.referralEarnedTaxiScales || 0),   // ADS-SCALES
    advertisers: advertisersOf(player),   // ADS-SCALES: «Твои рекламодатели»
    treasuryEggs: Math.floor(Number(db.getSetting('treasuryEggs', 0)) || 0),
    // FRIENDS-CONTEST-PAY (Олег 13.12.2026): конкурс сыгран и призы выданы (settings.friendsContestPaid) —
    // объявление о призовом фонде в «Казне» больше не показываем.
    prizeFund: db.getSetting('friendsContestPaid', null) ? null : FRIENDS_CONTEST,
  };
}


// ── TAXI-REF (Олег 19.11.2026) ────────────────────────────────────────────────
// Рекламное такси: пригласивший получает 2% с КАЖДОЙ награды приглашённого за задание
// (лайки, подписки, комментарии, удержание) — в той же валюте: яйца → яйца, CROWN → CROWN.
// Платит игра сверху (у Такси нет комиссии, из которой взять); объём мал: за 30 дней до 19.11
// приглашённые заработали 2,31 млн яиц и 21 937 CROWN → 2% ≈ 46 тыс. яиц и ≈ 440 CROWN в месяц.
// Дробные доли копятся на пригласившем (taxiRefAcc), чтобы 2% от 50 яиц не терялись.
// Уведомление — не чаще раза в 6 ч, суммой (taxiRefPend). Учёт — settings.taxiRefPaid.
export const TAXI_REF_PCT = 0.02;
const TAXI_REF_NOTIFY_SEC = 6 * 3600;
export function creditReferralFromTaskEarn(doerId, amount, isCrown) {
  try {
    const amt = Number(amount) || 0;
    if (!(amt > 0)) return 0;
    const doer = db.getPlayer(doerId);
    if (!doer || !doer.refBy || String(doer.refBy) === String(doer.id)) return 0;
    const ref = db.getPlayer(doer.refBy);
    if (!ref || ref.banned) return 0;
    const now = Math.floor(Date.now() / 1000);
    const acc = { ...(ref.taxiRefAcc || {}) };
    const patch = {};
    let pay = 0;
    const isScl = isCrown === 'scales';   // ADS-SCALES: награда в золотых чешуйках → 2% чешуйками
    if (isScl) {
      acc.s = (acc.s || 0) + amt * TAXI_REF_PCT;
      pay = Math.floor(acc.s + 1e-9);
      if (pay >= 1) {
        acc.s = +(acc.s - pay).toFixed(6);
        patch.goldScales = Math.floor(ref.goldScales || 0) + pay;
        patch.referralEarnedTaxiScales = (ref.referralEarnedTaxiScales || 0) + pay;
      } else pay = 0;
    } else if (isCrown) {
      acc.c = (acc.c || 0) + amt * TAXI_REF_PCT;
      pay = Math.floor(acc.c * 100 + 1e-9) / 100;
      if (pay >= 0.01) {
        acc.c = +(acc.c - pay).toFixed(6);
        patch.crown = +((ref.crown || 0) + pay).toFixed(2);
        patch.referralEarnedTaxiCrown = +((ref.referralEarnedTaxiCrown || 0) + pay).toFixed(2);
      } else pay = 0;
    } else {
      acc.e = (acc.e || 0) + amt * TAXI_REF_PCT;
      pay = Math.floor(acc.e + 1e-9);
      if (pay >= 1) {
        acc.e = +(acc.e - pay).toFixed(6);
        patch.eggs = (ref.eggs || 0) + pay;
        patch.referralEarnedTaxiEggs = (ref.referralEarnedTaxiEggs || 0) + pay;
      } else pay = 0;
    }
    patch.taxiRefAcc = acc;
    const pend = { ...(ref.taxiRefPend || {}) };
    if (pay) { if (isScl) pend.s = (pend.s || 0) + pay; else if (isCrown) pend.c = +((pend.c || 0) + pay).toFixed(2); else pend.e = (pend.e || 0) + pay; }
    let note = null;
    if ((pend.c || pend.e || pend.s) && now - (ref.taxiRefNotifyAt || 0) >= TAXI_REF_NOTIFY_SEC) {
      note = pend; patch.taxiRefPend = {}; patch.taxiRefNotifyAt = now;
    } else patch.taxiRefPend = pend;
    db.updatePlayer(ref.id, patch);
    if (pay) {
      const st = db.getSetting('taxiRefPaid', null) || {};
      db.setSetting('taxiRefPaid', {
        eggs: (st.eggs || 0) + (isCrown ? 0 : pay),
        crown: +((st.crown || 0) + (isCrown && !isScl ? pay : 0)).toFixed(2),
        scales: (st.scales || 0) + (isScl ? pay : 0),   // ADS-SCALES
        n: (st.n || 0) + 1, since: st.since || now, lastAt: now,
      });
    }
    if (note) {
      const sum = [note.e ? `+${note.e} 🥚` : '', note.c ? `+${note.c} CROWN` : '', note.s ? `+${note.s} 🪙` : ''].filter(Boolean).join(' · ');
      notifyPlayer(ref.id, `🎁 Рекламное такси: ваши друзья выполняли задания — вам 2%: ${sum}\n🎁 Ad Taxi: your invited friends completed tasks — your 2%: ${sum}`);
    }
    return pay;
  } catch (e) {
    console.error('[taxi-ref]', e && e.message);
    return 0;
  }
}
