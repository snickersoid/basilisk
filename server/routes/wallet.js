import express from 'express';
import db from '../db.js';
import { WITHDRAW_CROWN, TON_TOPUP } from '../config.js';   // PAY-TON-STARS
import { getDepositAddress } from '../wallet.js';
import { enqueueWithdrawal, shouldAutoWithdraw } from '../auto-payout.js';
import { publicPlayer } from './farm.js';
import { notifyPlayer } from '../notify.js';
import { xferSentMsg } from '../xfer-i18n.js';
import { gooberLockedAmount } from '../goober.js';

const router = express.Router();

// Where to send TON to top up the internal balance. The comment MUST be the
// player's telegramId so the deposit poller can credit the right account.
router.get('/deposit-address', (req, res) => {
  const address = getDepositAddress();
  // PAY-TON-STARS: курс и комиссия пополнения в TON (TON → CROWN).
  const rate = Number(db.getSetting('crownRate', 0)) || 0;
  res.json({ address: address || null, memo: req.telegramId, network: process.env.TON_NETWORK || 'testnet',
    topup: { enabled: !!(TON_TOPUP.enabled && address && rate > 0), rate, feePct: TON_TOPUP.feePct, minTon: TON_TOPUP.minTon } });
});

router.post('/link', (req, res) => {
  const addr = String(req.body?.address || '').trim();
  if (!addr) return res.status(400).json({ error: 'address_required' });
  const player = db.updatePlayer(req.telegramId, { walletAddress: addr });
  res.json({ ok: true, player: publicPlayer(player) });
});

// Отключить кошелёк (Олег 02.12.2026): просто отвязать адрес, без подключения другого.
// Уже созданные заявки на вывод хранят свой toAddress и не затрагиваются.
router.post('/unlink', (req, res) => {
  const player = db.updatePlayer(req.telegramId, { walletAddress: '' });
  res.json({ ok: true, player: publicPlayer(player) });
});

router.get('/withdrawals', (req, res) => {
  const list = db.data.pendingWithdrawals
    .filter(w => String(w.telegramId) === String(req.telegramId))
    .map(w => ({ id: w.id, amount: w.amount, currency: w.currency === 'crown' ? 'crown' : 'ton', status: w.status, createdAt: w.createdAt, txSeqno: w.txSeqno || null }))
    .sort((a, b) => b.createdAt - a.createdAt);
  res.json({ withdrawals: list });
});

// Вывод в TON закрыт НАВСЕГДА (Олег 2026-10-02: «заявок на TON больше быть не
// должно никогда»). Единственный вывод — CROWN (/withdraw-crown). Маршрут
// оставлен только чтобы старые клиенты получили понятный отказ; заявка не
// создаётся и баланс не трогается.
router.post('/withdraw', (req, res) => {
  res.status(403).json({ error: 'ton_withdraw_closed' });
});


// ─── Внутренний перевод TON: Basilisk → Crownville (Oleg 2026-08-11) ───
// ───────────────────────────────────────────────────────────────────────────
// Вывод в CROWN (владелец 26.09.2026). Проверки один в один как у TON-вывода:
// привязанный кошелёк, гейт Adult I / Гидра, минимум, кулдаун, удержание суммы
// сразу. Отличие одно: списываем с баланса CROWN, а газ платит игра.
router.post('/withdraw-crown', (req, res) => {
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  if (player.banned || player.withdrawBlocked) return res.status(403).json({ error: 'withdraw_blocked' });
  if (!player.walletAddress) return res.status(400).json({ error: 'no_wallet_linked' });

  // Тот же гейт, что и на TON: свежие аккаунты вывести не могут.
  const ADULT_I_STAGE = 7;
  const heldMaxStage = (player.basilisks || []).reduce((m, b) => Math.max(m, b.stage || 0), 0);
  const hasHydra = !!(player.hydra && player.hydra.level) || !!(player.hydraArchive && player.hydraArchive.length);
  const reachedStage = Number(player.stats?.maxStageReached || 0);
  if (!(heldMaxStage >= ADULT_I_STAGE || hasHydra || reachedStage >= ADULT_I_STAGE)) {
    return res.status(400).json({ error: 'need_adult_basilisk', needStage: ADULT_I_STAGE });
  }

  const amount = +Number(req.body?.amount || 0).toFixed(2);
  if (!(amount > 0)) return res.status(400).json({ error: 'bad_amount' });
  if (amount < WITHDRAW_CROWN.minCrown) return res.status(400).json({ error: 'below_min', minCrown: WITHDRAW_CROWN.minCrown });
  if (amount > WITHDRAW_CROWN.maxCrown) return res.status(400).json({ error: 'above_max', maxCrown: WITHDRAW_CROWN.maxCrown });
  if ((player.crown || 0) < amount) return res.status(400).json({ error: 'insufficient_crown', have: +(player.crown || 0).toFixed(2) });
  {
    const locked = gooberLockedAmount(player);
    if (locked > 0 && (player.crown || 0) - locked < amount) {
      return res.status(400).json({ error: `Часть CROWN (${locked}) за задания Steal a Goober заблокирована на 7 дней / ${locked} CROWN from Steal a Goober tasks is locked for 7 days` });
    }
  }

  const now = Math.floor(Date.now() / 1000);
  if (player.lastWithdrawAt && now - player.lastWithdrawAt < WITHDRAW_CROWN.cooldownSec) {
    return res.status(429).json({ error: 'cooldown', retryInSec: WITHDRAW_CROWN.cooldownSec - (now - player.lastWithdrawAt) });
  }

  const fee = +(amount * (WITHDRAW_CROWN.feePct || 0)).toFixed(2);
  const sendAmount = +(amount - fee).toFixed(2);
  if (!(sendAmount > 0)) return res.status(400).json({ error: 'below_min', minCrown: WITHDRAW_CROWN.minCrown });

  // Держим средства сразу: вернём при отклонении или сбое отправки.
  player = db.updatePlayer(player.id, { crown: +((player.crown || 0) - amount).toFixed(2), lastWithdrawAt: now });

  const comment = String(req.body?.comment || '').slice(0, 120).trim();
  const wd = db.createWithdrawal({
    telegramId: player.id,
    currency: 'crown',
    amount,
    sendAmount,
    fee,
    toAddress: player.walletAddress,
    comment,
    auto: false,
    status: 'pending',
  });

  const auto = shouldAutoWithdraw(wd);
  if (auto) {
    db.updateWithdrawal(wd.id, { auto: true });
    enqueueWithdrawal(wd.id, 'auto');
  }

  res.json({ ok: true, withdrawalId: wd.id, currency: 'crown', auto, status: wd.status, player: publicPlayer(player) });
});

// Комиссия XFER_FEE_PCT (1%), 1:1. Гейт XFER_ENABLED. Зеркало Crownville-стороны.
const XFER_ENABLED = process.env.XFER_ENABLED === 'true';
// Олег (2026-09-21): ЖЁСТКАЯ ОСТАНОВКА перекидки TON Basilisk↔Crownville (обе стороны). Перекрывает XFER_ENABLED.
const XFER_STOPPED = true;
const XFER_FEE_PCT = Number(process.env.XFER_FEE_PCT || 0.01);
const XFER_MIN_TON = Number(process.env.XFER_MIN_TON || 0.1);
const XFER_MAX_TON = Number(process.env.XFER_MAX_TON || 500);
const XFER_TARGET_URL = (process.env.CROWNVILLE_INTERNAL_API || '').replace(/\/$/, ''); // .../api/internal/basilisk
const XFER_SECRET = process.env.EVENT_BRIDGE_SECRET || process.env.EVENT_MINT_SECRET || '';
const XFER_OUT_KEY = 'xferTonOut';
const xferLocks = new Set();

function xferSanitize(raw) {
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n * 10000) / 10000;
}
function xferQuote(amount) {
  const fee = +(amount * XFER_FEE_PCT).toFixed(6);
  const net = +(amount - fee).toFixed(6);
  return { amount, fee, net, feePct: XFER_FEE_PCT };
}
async function xferRemoteCredit(telegramId, transferId, net, lang) {
  const url = `${XFER_TARGET_URL}/xfer-credit`;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 12000);
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Event-Secret': XFER_SECRET },
        body: JSON.stringify({ telegramId: String(telegramId), transferId, amount: net, lang }),
        signal: ctrl.signal,
      });
      clearTimeout(to);
      if (resp.status === 200) { const j = await resp.json().catch(() => ({})); return { ok: true, balance: j.balance }; }
      if (resp.status === 400 || resp.status === 404) { const j = await resp.json().catch(() => ({})); return { reject: true, error: j.error || `http_${resp.status}` }; }
      lastErr = `http_${resp.status}`;
    } catch (e) { lastErr = e && e.message ? e.message : 'network_error'; }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  return { indeterminate: true, error: lastErr };
}

router.get('/xfer/quote', (req, res) => {
  const amount = xferSanitize(req.query.amount);
  const player = db.getPlayer(req.telegramId) || {};
  res.json({
    enabled: XFER_ENABLED && !XFER_STOPPED, target: 'crownville', feePct: XFER_FEE_PCT,
    min: XFER_MIN_TON, max: XFER_MAX_TON, balance: +(player.tons || 0).toFixed(6),
    quote: amount ? xferQuote(amount) : null,
  });
});

router.post('/xfer/send', async (req, res) => {
  const telegramId = req.telegramId;
  const xferLang = (req.telegramUser && req.telegramUser.language_code) || (db.getPlayer(telegramId) && db.getPlayer(telegramId).languageCode) || 'en';
  if (!XFER_ENABLED || XFER_STOPPED) return res.status(403).json({ error: 'transfers_disabled' });
  if (!XFER_TARGET_URL || !XFER_SECRET) return res.status(503).json({ error: 'bridge_not_configured' });

  const amount = xferSanitize(req.body?.amount);
  if (!amount) return res.status(400).json({ error: 'invalid_amount' });
  if (amount < XFER_MIN_TON) return res.status(400).json({ error: 'below_min', minTon: XFER_MIN_TON });
  if (amount > XFER_MAX_TON) return res.status(400).json({ error: 'above_max', maxTon: XFER_MAX_TON });

  const lockKey = `xfer_${telegramId}`;
  if (xferLocks.has(lockKey)) return res.status(429).json({ error: 'transfer_in_progress' });

  xferLocks.add(lockKey);
  try {
    const locked = db.getPlayer(telegramId);
    if (!locked) return res.status(404).json({ error: 'player_not_found' });
    if ((locked.tons || 0) < amount) return res.status(400).json({ error: 'insufficient_balance', have: +(locked.tons || 0).toFixed(4) });

    const { fee, net } = xferQuote(amount);
    if (!(net > 0)) return res.status(400).json({ error: 'below_min', minTon: XFER_MIN_TON });

    const now = Math.floor(Date.now() / 1000);
    const transferId = `BC-${now}-${telegramId}-${Math.random().toString(36).slice(2, 8)}`;

    // 1) Атомарное списание.
    const newTons = +(locked.tons - amount).toFixed(6);
    db.updatePlayer(locked.id, { tons: newTons });

    // 2) Ledger.
    const out = db.getSetting(XFER_OUT_KEY, {}) || {};
    out[transferId] = { telegramId: String(telegramId), amount, fee, net, dir: 'basilisk->crown', status: 'sent', at: now };
    db.setSetting(XFER_OUT_KEY, out);

    // 3) Идемпотентный кредит в Crownville.
    const r = await xferRemoteCredit(telegramId, transferId, net, xferLang);
    const out2 = db.getSetting(XFER_OUT_KEY, {}) || {};

    if (r.ok) {
      out2[transferId] = { ...out2[transferId], status: 'completed', remoteBalance: r.balance, doneAt: Math.floor(Date.now() / 1000) };
      db.setSetting(XFER_OUT_KEY, out2);
      const feePool = +(((db.getSetting('xferFeeCollected', 0)) || 0) + fee).toFixed(6);
      db.setSetting('xferFeeCollected', feePool);
      console.log(`[xfer-out] ${telegramId} -${amount} TON (fee ${fee}) -> Crownville net ${net} transfer=${transferId}`);
      try { notifyPlayer(telegramId, xferSentMsg(xferLang, { amount, net, feePct: XFER_FEE_PCT, to: 'Crownville' })); } catch (_) {}
      const p = db.getPlayer(telegramId);
      return res.json({ ok: true, status: 'completed', amount, fee, net, transferId, player: publicPlayer(p) });
    }

    if (r.reject) {
      const p = db.getPlayer(telegramId);
      const refunded = +((p.tons || 0) + amount).toFixed(6);
      db.updatePlayer(p.id, { tons: refunded });
      out2[transferId] = { ...out2[transferId], status: 'refunded', error: r.error, doneAt: Math.floor(Date.now() / 1000) };
      db.setSetting(XFER_OUT_KEY, out2);
      console.log(`[xfer-out] REFUND ${telegramId} +${amount} TON (reject: ${r.error}) transfer=${transferId}`);
      return res.status(400).json({ error: r.error === 'player_not_found' ? 'no_crownville_account' : 'transfer_rejected', refunded: true });
    }

    // Неопределённость: НЕ рефандим.
    out2[transferId] = { ...out2[transferId], status: 'pending', error: r.error };
    db.setSetting(XFER_OUT_KEY, out2);
    console.log(`[xfer-out] PENDING ${telegramId} ${amount} TON (indeterminate: ${r.error}) transfer=${transferId}`);
    return res.status(202).json({ ok: false, status: 'pending', transferId });
  } finally {
    xferLocks.delete(lockKey);
  }
});

export default router;
