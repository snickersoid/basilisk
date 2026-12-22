// ADS-SCALES (Олег 01.12.2026): реклама в «Рекламном такси» за золотые чешуйки (players.goldScales)
// и награда за приведённого рекламодателя.
//
// Деньги объявления за чешуйки (все суммы — целые чешуйки, кроме долей пригласившего):
//   бюджет  = награда × количество            → task.scalesLeft (эскроу наград)
//   сбор    = ceil(10% награды) × количество   → task.feeLeft    (эскроу сбора, feeUnit на выполнение)
// Оба списываются с рекламодателя сразу. На каждое ОПЛАЧЕННОЕ выполнение:
//   исполнитель +награда; из сбора уходит feeUnit: 5% награды — пригласившему рекламодателя
//   (если участвует), остальное сгорает. Отмена возвращает неизрасходованное (и бюджет, и сбор).
// Доля пригласившему — 90 дней с первого объявления за чешуйки (player.scalesAdFirstAt).
// Не участвуют: promoFunded, рекламодатели из excluded, рекламодатель = пригласивший (доля сгорает).
// Дробные доли копятся на пригласившем (advRefAcc), как taxiRefAcc. Учёт — settings.advRefStats.
import db from './db.js';
import { notifyPlayer } from './notify.js';
import { ADS_SCALES as C } from './config.js';
import { toCrown, coinsPatch, isFundAd, adPatch } from './coins.js';
// COINS-2212 (Олег 22.12.2026): это объявления за CROWN. rewardCurrency 'scales' — внутреннее имя; суммы rewardScales,
// scalesLeft, feeLeft — в монетках (0,01 CROWN). Списания, выплаты и возвраты идут в player.crown (у FUND_ID — в фонд).
// Наружу (клиенту) такие объявления отдаются как rewardCurrency 'tons' с rewardTons в CROWN — adMoney().

export const SCALES = 'scales';
export const isScalesAd = (t) => !!t && t.rewardCurrency === SCALES;
export const feeUnitOf = (reward) => Math.ceil(Math.floor(Number(reward) || 0) * C.feePct - 1e-9);
export function scalesCost(reward, count) {
  const r = Math.floor(Number(reward) || 0), n = Math.floor(Number(count) || 0);
  const feeUnit = feeUnitOf(r);
  return { budget: r * n, feeUnit, fee: feeUnit * n, total: r * n + feeUnit * n };
}
export function scalesRewardBad(reward) {
  const r = Number(reward);
  return !(Number.isInteger(r) && r >= C.minReward && r <= C.maxReward);
}
export const curLabel = (task, amt) => task && task.rewardCurrency === 'tons' ? `${amt} CROWN`
  : isScalesAd(task) ? `${toCrown(amt)} CROWN` : `${amt} 🥚`;
export const adMoney = (t) => (isScalesAd(t) ? { rewardCurrency: 'tons', rewardTons: toCrown(t.rewardScales), rewardScales: null } : {});   // COINS-2212
const int = (v) => Math.max(0, Math.floor(Number(v) || 0));

// Участвует ли это выполнение в доле пригласившего. Возвращает id пригласившего или null.
export function advRefOf(task, now) {
  if (!isScalesAd(task) || task.promoFunded) return null;
  const advId = String(task.createdBy || '');
  if (!advId || C.excluded.includes(advId)) return null;
  const adv = db.getPlayer(advId);
  if (!adv || !adv.refBy || String(adv.refBy) === advId) return null;
  const first = Number(adv.scalesAdFirstAt) || 0;
  if (!first || now - first >= C.refDays * 86400) return null;
  const ref = db.getPlayer(adv.refBy);
  if (!ref || ref.banned) return null;
  return String(ref.id);
}

function addStats(paid, accrued, burned, now) {
  const st = db.getSetting('advRefStats', null) || {};
  db.setSetting('advRefStats', {
    paid: int(st.paid) + paid,                                   // чешуек реально зачислено пригласившим
    accrued: +((Number(st.accrued) || 0) + accrued).toFixed(6),  // начислено долей (вкл. копилку)
    burned: +((Number(st.burned) || 0) + burned).toFixed(6),     // сожжено из сборов
    n: int(st.n) + 1, since: st.since || now, lastAt: now,
  });
}

// Оплатить ОДНО выполнение объявления за чешуйки: эскроу и сбор — вниз, доля пригласившему / сгорание.
// Синхронно (между проверкой и списанием нет await). Награду исполнителю зачисляет ВЫЗЫВАЮЩИЙ в своём
// же updatePlayer (+reward к goldScales), а задание сохраняет своим upsertTask из СВЕЖЕЙ записи
// db.data.partnerTasks[id]: здесь задание меняется только в памяти — одна запись в БД на строку за тик
// (db.js пишет «выстрелил и забыл», две записи одной строки подряд могут лечь в Postgres не по порядку).
export function scalesPayDoer(taskId, doerId) {
  const task = db.data.partnerTasks[taskId];
  if (!isScalesAd(task)) return { ok: false, error: 'not_scales' };
  const reward = int(task.rewardScales);
  const fu = int(task.feeUnit);
  if (!(reward > 0) || int(task.scalesLeft) < reward || int(task.feeLeft) < fu) return { ok: false, error: 'escrow_empty' };
  const doer = db.getPlayer(doerId);
  if (!doer) return { ok: false, error: 'player_not_found' };
  const now = Math.floor(Date.now() / 1000);

  const refId = advRefOf(task, now);
  const share = refId ? Math.min(fu, reward * C.refPct) : 0;
  const burn = +(fu - share).toFixed(6);
  let paid = 0;
  if (refId && share > 0) {
    const ref = db.getPlayer(refId);
    const acc = (Number(ref.advRefAcc) || 0) + share;
    paid = Math.floor(acc + 1e-9);
    const brought = { ...(ref.advRefBrought || {}) };
    const advId = String(task.createdBy);
    brought[advId] = +((Number(brought[advId]) || 0) + share).toFixed(6);
    const pend = int(ref.advRefPend) + paid;
    const patch = { advRefAcc: +(acc - paid).toFixed(6), advRefBrought: brought };
    if (paid) { Object.assign(patch, coinsPatch(ref, paid)); patch.advRefEarned = int(ref.advRefEarned) + paid; }
    let note = 0;
    if (pend > 0 && now - (Number(ref.advRefNotifyAt) || 0) >= C.notifySec) { note = pend; patch.advRefPend = 0; patch.advRefNotifyAt = now; }
    else patch.advRefPend = pend;
    db.updatePlayer(ref.id, patch);
    if (note) notifyPlayer(ref.id, `🎁 Рекламное такси: приведённые тобой рекламодатели платят исполнителям — тебе 5%: +${toCrown(note)} CROWN\n🎁 Ad Taxi: advertisers you brought paid their doers — your 5%: +${toCrown(note)} CROWN`);
  }
  db.data.partnerTasks[task.id] = {   // только память: в БД задание запишет вызывающий (см. выше)
    ...task,
    scalesLeft: int(task.scalesLeft) - reward,
    feeLeft: int(task.feeLeft) - fu,
    feeToRef: +((Number(task.feeToRef) || 0) + share).toFixed(6),
    feeBurned: +((Number(task.feeBurned) || 0) + burn).toFixed(6),
    paidScales: int(task.paidScales) + reward,
  };
  addStats(paid, share, burn, now);
  return { ok: true, reward, share, burn, refId };
}

// Сколько выполнений «занято» (ждут решения): ручные пруфы pending + договорные в работе.
// Их эскроу при отмене остаётся на объявлении, пока они не решены (потом — sweep возвращает).
export function scalesRefundable(task, reserved) {
  const reward = int(task.rewardScales), fu = int(task.feeUnit);
  const keep = reward * reserved, keepFee = fu * reserved;
  const budget = Math.max(0, int(task.scalesLeft) - keep);
  const fee = Math.max(0, int(task.feeLeft) - keepFee);
  return { budget, fee, keep: int(task.scalesLeft) - budget, keepFee: int(task.feeLeft) - fee };
}

// Вернуть рекламодателю неизрасходованный бюджет и сбор (целиком или кроме занятых слотов).
export function scalesRefund(task, reserved = 0) {
  const r = scalesRefundable(task, reserved);
  const amt = r.budget + r.fee;
  const adv = task.createdBy ? db.getPlayer(task.createdBy) : null;
  if (adv && amt > 0) db.updatePlayer(adv.id, adPatch(adv, amt, isFundAd(task)));   // COINS-2212
  return { refunded: adv ? amt : 0, budget: r.budget, fee: r.fee, patch: { scalesLeft: r.keep, feeLeft: r.keepFee } };
}

// «Твои рекламодатели» для /api/referral: кто пришёл по ссылке и платил рекламу чешуйками.
const maskName = (u) => { const s = String(u || '').trim(); return s ? s.slice(0, 2) + '***' : ''; };
export function advertisersOf(me, now = Math.floor(Date.now() / 1000)) {
  const id = String(me.id);
  const brought = me.advRefBrought || {};
  const list = [];
  for (const p of db.listPlayers()) {
    if (String(p.refBy || '') !== id || String(p.id) === id || !p.scalesAdFirstAt) continue;
    if (C.excluded.includes(String(p.id))) continue;
    const end = (Number(p.scalesAdFirstAt) || 0) + C.refDays * 86400;
    list.push({
      name: maskName(p.username) || ('ID…' + String(p.id).slice(-3)),
      scales: Math.floor((Number(brought[String(p.id)]) || 0) + 1e-9),
      daysLeft: Math.max(0, Math.ceil((end - now) / 86400)),
      since: Number(p.scalesAdFirstAt) || 0,
    });
  }
  list.sort((a, b) => b.scales - a.scales || b.since - a.since);
  return {
    count: list.length,
    scales: int(me.advRefEarned),
    list: list.slice(0, 100),
    pct: C.refPct, feePct: C.feePct, days: C.refDays,
  };
}
