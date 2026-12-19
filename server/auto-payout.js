import db from './db.js';
import { sendFromPayoutWallet, sendCrownFromPayoutWallet, payoutReady, getPayoutAddress } from './wallet.js';
import { notifyPlayer } from './notify.js';
import { WITHDRAW, WITHDRAW_CROWN } from './config.js';
import { Address } from '@ton/core';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// RIGHTS-20261204: журнал финансовых операций (кто велел, сумма, кошелёк, seqno). ad-proofs — bind-mount, переживает пересборку.
const FIN_JOURNAL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ad-proofs', 'fin-journal.jsonl');
function finLog(e) { try { fs.appendFileSync(FIN_JOURNAL, JSON.stringify(Object.assign({ ts: new Date().toISOString(), project: 'basilisk' }, e)) + '\n'); } catch (_) { /* журнал не должен ломать выплату */ } }

// Serialized withdrawal sender with anti-double guarantees (withdrawals-safety
// rule). A single in-flight lock prevents two sends racing. Statuses:
// pending -> queued -> processing -> completed | failed | rejected.

let _busy = false;
const _queue = [];
let _inFlight = null;   // заявка, которая сейчас отправляется

export function enqueueWithdrawal(id, source = 'auto') {
  const wd = db.data.pendingWithdrawals.find(w => w.id === id);
  if (!wd) return;
  if (wd.status !== 'pending') {
    console.warn(`[payout] skip #${id}: status=${wd.status} (not pending)`);
    return;
  }
  db.updateWithdrawal(id, { status: 'queued', queuedAt: Math.floor(Date.now() / 1000), source });
  _queue.push(id);
  _drain();
}

async function _drain() {
  if (_busy) return;
  _busy = true;
  try {
    while (_queue.length) {
      const id = _queue.shift();
      _inFlight = id;
      try { await _process(id); } finally { _inFlight = null; }
      await new Promise(r => setTimeout(r, 5000)); // pacing, like Crownville batch
    }
  } finally {
    _busy = false;
  }
}

async function _process(id) {
  const wd = db.data.pendingWithdrawals.find(w => w.id === id);
  if (!wd) return;
  if (wd.status === 'completed') {
    console.warn(`[payout] #${id} already completed — refusing to resend`);
    return;
  }
  if (wd.status !== 'queued') {
    console.warn(`[payout] #${id} status=${wd.status}, expected queued — skip`);
    return;
  }
  if (!payoutReady()) {
    console.error(`[payout] #${id} payout wallet not ready — leaving queued`);
    db.updateWithdrawal(id, { status: 'pending' });
    return;
  }

  db.updateWithdrawal(id, { status: 'processing', processingAt: Math.floor(Date.now() / 1000) });
  try {
    // Валюта заявки решает, чем платим. Формат ответа одинаковый — { seqno }.
    const isCrown = wd.currency === 'crown';
    const cur = isCrown ? 'CROWN' : 'TON';
    // Player-supplied comment wins (exchange memo); default marks the source.
    const r = isCrown
      ? await sendCrownFromPayoutWallet(wd.toAddress, wd.sendAmount, wd.comment || `Basilisk withdrawal #${id}`)
      : await sendFromPayoutWallet(wd.toAddress, wd.sendAmount, wd.comment || `Basilisk withdrawal #${id}`);
    db.updateWithdrawal(id, { status: 'completed', completedAt: Math.floor(Date.now() / 1000), txSeqno: r.seqno, waitingFunds: false });
    const p = db.getPlayer(wd.telegramId);
    if (p) {
      const st = { ...(p.stats || {}) };
      if (isCrown) st.withdrawnCrown = (st.withdrawnCrown || 0) + wd.amount;
      else st.withdrawnTon = (st.withdrawnTon || 0) + wd.amount;
      db.updatePlayer(p.id, { stats: st });
    }
    notifyPlayer(wd.telegramId, `✅ Вывод <b>${wd.sendAmount} ${cur}</b> отправлен на кошелёк.\nТранзакция подтверждена (seqno ${r.seqno}).`);
    // Realized withdrawal commission -> game revenue (only on success).
    if (wd.fee) {
      const key = isCrown ? 'treasuryCrown' : 'treasuryTon';
      const acc = Number(db.getSetting(key, 0));
      db.setSetting(key, +(acc + wd.fee).toFixed(6));
    }
    finLog({ by: wd.source || 'auto', op: 'withdrawal_completed', withdrawalId: id, player: wd.telegramId, amount: wd.sendAmount, currency: cur, to: wd.toAddress, seqno: r.seqno });
    console.log(`[payout] #${id} completed: ${wd.sendAmount} ${cur} (fee ${wd.fee || 0}) seqno=${r.seqno}`);
  } catch (e) {
    // 19.11.2026 (Олег): как в Crownville — сбой отправки НЕ возвращает деньги игроку.
    // Раньше заявка падала в failed с возвратом, игрок тут же выводил снова, и при
    // пустом выплатном кошельке это повторялось без конца. Теперь сумма остаётся
    // удержанной, заявка ждёт своей очереди. Вернуть деньги может только админ (reject).
    const now = Math.floor(Date.now() / 1000);
    if (e && e.maybeSent) {
      // Перевод мог уйти в сеть. Повторять нельзя (будет двойная выплата), возвращать
      // тоже. Заявка замирает до ручной сверки по блокчейну.
      console.error(`[payout] #${id} UNCONFIRMED (мог уйти, сверить вручную): ${e.message}`);
      db.updateWithdrawal(id, { status: 'unconfirmed', error: e.message, unconfirmedAt: now });
      finLog({ by: wd.source || 'auto', op: 'withdrawal_unconfirmed', withdrawalId: id, player: wd.telegramId, amount: wd.sendAmount, currency: wd.currency === 'crown' ? 'CROWN' : 'TON', to: wd.toAddress, error: e.message });
    } else if (e && e.lowFunds) {
      // Ничего не отправлено, на выплатном кошельке мало денег. Ждём пополнения:
      // счётчик попыток не тратим, добор поднимет заявку снова.
      console.error(`[payout] #${id} ждёт пополнения выплатного кошелька: ${e.message}`);
      db.updateWithdrawal(id, { status: 'pending', error: e.message, waitingFunds: true, retryCount: 0 });
    } else {
      // Ничего не отправлено (сбой до отправки). Ждёт следующего добора.
      console.error(`[payout] #${id} не отправлен, ждёт повтора: ${e.message}`);
      db.updateWithdrawal(id, { status: 'pending', error: e.message });
    }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Кого выплачиваем автоматически. Набор проверок повторяет Crownville,
// порог свой: 5 TON.
// ───────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// 2026-09-08 СТОП-КРАН. Автоматические выплаты выключены по решению владельца
// на время разбора кэш-аут-петли через клан-казну. Пока переменная включена,
// НИ ОДНА заявка не уходит сама: всё ждёт ручного подтверждения админом.
// Выплата, отправленная админом вручную, работает как обычно.
// Вернуть автовыплаты: убрать AUTO_PAYOUT_DISABLED из окружения и перезапустить.
// ─────────────────────────────────────────────────────────────────────────────
const AUTO_PAYOUT_DISABLED = String(process.env.AUTO_PAYOUT_DISABLED || '') === 'true';
if (AUTO_PAYOUT_DISABLED) {
  console.log('[auto-payout] СТОП-КРАН: автоматические выплаты выключены, всё уходит на ручное подтверждение');
}

export function shouldAutoWithdraw(wd) {
  if (AUTO_PAYOUT_DISABLED) return false;   // стоп-кран
  // У CROWN свой порог автовыплаты: суммы в нём на два порядка крупнее.
  const limit = Number((wd.currency === 'crown' ? WITHDRAW_CROWN : WITHDRAW)?.autoWithdrawLimit) || 0;
  if (!(limit > 0)) return false;                       // порог не задан — только вручную
  if (!(Number(wd.amount) <= limit)) return false;      // крупные суммы проверяет админ

  // 21.10.2026: порог считается по сумме за сутки, как в Crownville. Раньше смотрели только
  // разовую заявку, и вывод дробили (3 × 391 CROWN за 3 минуты), обходя проверку.
  const dayAgo = Math.floor(Date.now() / 1000) - 86400;
  const sameCur = (w) => (w.currency === 'crown') === (wd.currency === 'crown');
  const dayTotal = (db.data.pendingWithdrawals || [])
    .filter(w => w && w.id !== wd.id && String(w.telegramId) === String(wd.telegramId) && sameCur(w)
      && !['rejected', 'failed', 'voided'].includes(w.status)
      && Number(w.createdAt || 0) >= dayAgo)
    .reduce((s, w) => s + Number(w.amount || 0), 0);
  if (dayTotal + Number(wd.amount) > limit) {
    console.log(`[auto-payout] к админу: ${wd.telegramId} за сутки ${dayTotal.toFixed(2)} + ${wd.amount} > ${limit}`);
    return false;
  }

  const p = db.getPlayer(wd.telegramId);
  if (!p) return false;
  if (p.banned || p.withdrawBlocked) return false;      // заблокированный — только вручную

  // Не больше одной незавершённой заявки на игрока: вторая дожидается первой.
  // Это же защищает от исторических дублей, когда на один кошелёк уходило
  // два платежа подряд.
  const busy = (db.data.pendingWithdrawals || []).some(w => w
    && w.id !== wd.id
    && String(w.telegramId) === String(wd.telegramId)
    && (w.status === 'queued' || w.status === 'processing'
        // 24.11.2026 (слово владельца): раньше любая другая pending-заявка блокировала эту, и заявки
        // одного игрока ждали друг друга вечно. Теперь ждём только более СТАРУЮ pending-заявку.
        || (w.status === 'pending' && Number(w.id) < Number(wd.id))));
  if (busy) return false;

  return true;
}

// ───────────────────────────────────────────────────────────────────────────
// Добор зависших выплат. Отправка может не состояться (сеть, баланс, рестарт
// в момент отправки) и заявка остаётся висеть. Раз в 5 минут находим такие и
// доотправляем, но СНАЧАЛА сверяемся с блокчейном: уже ушедший платёж
// помечаем выполненным, а не платим второй раз.
// ───────────────────────────────────────────────────────────────────────────
const STUCK_RETRY_MIN = Number(process.env.WITHDRAW_RETRY_MIN) || 10;  // возраст до добора, минут
const STUCK_RETRY_MAX = Number(process.env.WITHDRAW_RETRY_MAX) || 8;   // потолок автопопыток

function rawAddr(a) { try { return Address.parse(String(a)).toRawString(); } catch { return null; } }

async function fetchPayoutOutgoing(pages = 3) {
  const addr = getPayoutAddress();
  if (!addr) return null;
  const key = process.env.TONCENTER_KEY || process.env.TONCENTER_API_KEY || '';
  const out = [];
  for (let i = 0; i < pages; i++) {
    let d;
    try {
      const u = 'https://toncenter.com/api/v3/transactions?account=' + addr
        + '&limit=100&offset=' + i * 100 + '&sort=desc' + (key ? '&api_key=' + key : '');
      const r = await fetch(u);
      if (!r.ok) return null;                 // сеть молчит — сверить нечем, доборы пропускаем
      d = await r.json();
    } catch { return null; }
    const txs = (d && d.transactions) || [];
    if (!txs.length) break;
    for (const t of txs) for (const m of (t.out_msgs || [])) {
      const dest = rawAddr(m.destination);
      const val = Number(m.value || 0) / 1e9;
      if (dest && val > 0) out.push({ dest, val });
    }
    if (txs.length < 100) break;
  }
  return out;
}

let _retryRunning = false;
export async function retryStuckWithdrawals() {
  if (_retryRunning) return;
  _retryRunning = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const all = db.data.pendingWithdrawals || [];
    // Берём только те, что должны были уйти сами. Заявки выше порога ждут
    // админа намеренно, трогать их нельзя.
    const stuck = all.filter(w => w
      && !w.txSeqno
      && (w.status === 'pending' || w.status === 'queued' || w.status === 'processing')
      && (now - (Number(w.createdAt) || now)) >= STUCK_RETRY_MIN * 60
      && (Number(w.retryCount) || 0) < STUCK_RETRY_MAX);
    if (!stuck.length) return;

    const out = await fetchPayoutOutgoing();
    if (!out) { console.warn('[retry-payout] цепочка недоступна, сверка пропущена'); return; }

    // Сколько платежей на пару «адрес + сумма» уже закреплено за выполненными
    // заявками. Иначе повторный вывод той же суммы примут за уже оплаченный.
    const claimed = new Map();
    for (const w of all) {
      if (w.status !== 'completed') continue;
      const k = rawAddr(w.toAddress) + '|' + Number(w.sendAmount).toFixed(3);
      claimed.set(k, (claimed.get(k) || 0) + 1);
    }

    for (const w of stuck) {
      // Уже стоит в очереди или отправляется прямо сейчас — второй раз не ставим.
      if (w.id === _inFlight || _queue.includes(w.id)) continue;
      // Не тронуть то, что намеренно ждёт админа: сумма выше порога, игрок
      // заблокирован. Заявка, которой помешала другая в работе, здесь оживает.
      if (w.auto !== true) {
        if (AUTO_PAYOUT_DISABLED) continue;                         // стоп-кран
        if (w.status !== 'pending' || !shouldAutoWithdraw(w)) continue;
        db.updateWithdrawal(w.id, { auto: true });
        w.auto = true;
      }
      const dr = rawAddr(w.toAddress);
      const amt = Number(w.sendAmount) || 0;
      if (!dr) continue;
      const k = dr + '|' + amt.toFixed(3);
      const paid = out.filter(o => o.dest === dr && Math.abs(o.val - amt) <= 0.005).length;
      const free = paid - (claimed.get(k) || 0);
      if (free > 0) {
        claimed.set(k, (claimed.get(k) || 0) + 1);
        db.updateWithdrawal(w.id, { status: 'completed', completedAt: now, note: 'сверено с цепочкой: уже оплачено' });
        console.log(`[retry-payout] #${w.id} уже оплачен ончейн (${amt} TON) — помечен выполненным, повторно НЕ шлём`);
        continue;
      }
      const tries = (Number(w.retryCount) || 0) + 1;
      db.updateWithdrawal(w.id, { retryCount: tries });
      if (w.status !== 'pending') db.updateWithdrawal(w.id, { status: 'pending' });
      console.log(`[retry-payout] #${w.id} завис ${Math.round((now - w.createdAt) / 60)}м — доотправка (попытка ${tries}/${STUCK_RETRY_MAX})`);
      enqueueWithdrawal(w.id, 'retry');
    }
  } catch (e) {
    console.error('[retry-payout] сбой обхода:', e && e.message);
  } finally {
    _retryRunning = false;
  }
}

// Admin approval path for manual (large) withdrawals.
export function approveWithdrawal(id) {
  const wd = db.data.pendingWithdrawals.find(w => w.id === id);
  if (!wd || wd.status !== 'pending') return { error: 'not_pending' };
  enqueueWithdrawal(id, 'admin');
  finLog({ by: 'admin(Алексей/Олег/Дрон)', op: 'withdrawal_approved', withdrawalId: id, player: wd.telegramId, amount: wd.sendAmount, currency: wd.currency === 'crown' ? 'CROWN' : 'TON', to: wd.toAddress });
  return { ok: true };
}

export function rejectWithdrawal(id) {
  const wd = db.data.pendingWithdrawals.find(w => w.id === id);
  if (!wd || wd.status !== 'pending') return { error: 'not_pending' };
  db.updateWithdrawal(id, { status: 'rejected', rejectedAt: Math.floor(Date.now() / 1000) });
  const p = db.getPlayer(wd.telegramId);
  // Возвращаем в той валюте, в которой выводили: вывод CROWN раньше возвращался в TON.
  if (p) {
    if (wd.currency === 'crown') db.updatePlayer(p.id, { crown: +((p.crown || 0) + wd.amount).toFixed(2) });
    else db.updatePlayer(p.id, { tons: +((p.tons || 0) + wd.amount).toFixed(6) });
  }
  return { ok: true, refunded: wd.amount, currency: wd.currency || 'ton' };
}
