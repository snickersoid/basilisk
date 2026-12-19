// CrownPay — пополнение баланса Basilisk через токен CROWN (владелец, 11.09.2026).
// Пока включено ТОЛЬКО для id из CROWNPAY_ALLOW (по умолчанию Алексей <ADMIN_TG_ID>, Олег <ADMIN_TG_ID>, Дрон 446223925).
// Схема как в Crown Miner: игрок выбирает сумму → окно «в GRAM / в CROWN» → счёт в
// хабе Crown Miner (комментарий «CP bsk q<qid> #<tgid>») → TON Connect → хаб видит
// оплату, за GRAM выкупает CROWN на DeDust, 50% CROWN сжигает и зовёт наш /fulfil →
// зачисляем ровно сумму счёта во внутренний TON-баланс (как депозит).
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from '../db.js';
import { Cell } from '@ton/core';
const CROWN_MASTER = process.env.CROWN_JETTON || 'EQAU00W6spteZHUV6UijgGkUXLT1ZP6E5NcDCYiUsGjtLzBs';
import { publicPlayer } from './farm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALLOW = new Set(String(process.env.CROWNPAY_ALLOW || '<ADMIN_TG_ID>,<ADMIN_TG_ID>,446223925').split(',').map((s) => s.trim()).filter(Boolean));
const HUB = (process.env.CROWNPAY_HUB || 'https://test.crownville.online/cmapi').replace(/\/$/, '');
const KEY = process.env.CROWNPAY_KEY || '';
const CALLBACK = process.env.CROWNPAY_CALLBACK || 'https://app.basilisk.test.crownville.online/api/crownpay/fulfil';
const FILE = path.join(__dirname, '../ad-proofs/.crownpay.json');   // ad-proofs — bind-mount, переживает пересборку
const MIN_TON = 0.1, MAX_TON = 500;

const enabled = (tid) => !!KEY && (ALLOW.has('*') || ALLOW.has(String(tid)));   // '*' в CROWNPAY_ALLOW = всем (раскатка 14.09)
let state = { pending: {}, done: {} };
try { state = Object.assign(state, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { /* первый запуск */ }
function save() { try { fs.writeFileSync(FILE, JSON.stringify(state)); } catch (e) { console.error('[crownpay] save', e.message); } }

let rateCache = { crownPerGram: 0, ts: 0 };
async function getRate() {
  if (Date.now() - rateCache.ts < 60000 && rateCache.crownPerGram > 0) return rateCache.crownPerGram;
  try {
    const r = await fetch(HUB + '/api/crownpay/rate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (j && j.ok && Number(j.crownPerGram) > 0) {
      rateCache = { crownPerGram: Number(j.crownPerGram), ts: Date.now() };
      // Persist the live rate so other modules (economy TON-sunset auto-convert)
      // can read it without a direct hub call (Oleg 2026-09-21).
      try { db.setSetting('crownRate', rateCache.crownPerGram); } catch { /* noop */ }
    }
  } catch (e) { console.warn('[crownpay] rate', e.message); }
  return rateCache.crownPerGram || 0;
}

// Keep `crownRate` (CROWN per 1 TON) fresh in settings so the market can price
// egg/basilisk lots in CROWN for everyone, independent of who hits /info (Oleg
// 2026-09-24). getRate() persists to db.setSetting('crownRate') on success.
export async function refreshCrownRate() { return getRate(); }

// ── за telegramAuth ──
const router = express.Router();
router.get('/info', async (req, res) => {
  const on = enabled(req.telegramId);
  res.json({ ok: true, enabled: on, rate: on ? await getRate() : 0, minTon: MIN_TON, maxTon: MAX_TON });
});
router.post('/quote', async (req, res) => {
  const tid = String(req.telegramId || '');
  if (!enabled(tid)) return res.status(403).json({ ok: false, error: 'crownpay_off' });
  const ton = +Number(req.body?.ton || 0).toFixed(4);
  const pay = req.body?.pay === 'crown' ? 'crown' : 'gram';
  // dest = куда зачислить пополнение (Олег 2026-09-21): 'crown' — на новый баланс CROWN
  // (пополнение из Кошелька), 'tons' — во внутренний TON-баланс (доплата в рынке/рекламе,
  // где сумма тут же тратится). По умолчанию 'tons' — безопасно (spendable, ничего не зависает).
  const dest = req.body?.dest === 'crown' ? 'crown' : 'tons';
  const manual = req.body?.manual === true;
  // Ручная оплата (без TON Connect): кошелёк игрока нужен хабу только чтобы собрать счёт; берём привязанный или служебный.
  let wallet = String(req.body?.wallet || '');
  if (manual && !wallet) wallet = (db.getPlayer(tid)?.walletAddress) || CROWN_MASTER;
  if (!(ton >= MIN_TON) || ton > MAX_TON) return res.status(400).json({ ok: false, error: 'bad_amount' });
  try {
    // Пополнение деноминировано в CROWN (Олег 2026-09-21): счёт/заголовок в CROWN, без TON.
    const rate = await getRate();
    const crownTitle = rate > 0 ? Math.round(ton * rate) : 0;
    const r = await fetch(HUB + '/api/crownpay/quote', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CrownPay-Key': KEY },
      body: JSON.stringify({ game: 'bsk', uid: tid, gram: ton, kind: 'topup', id: 'ton', title: `Basilisk: пополнение ${crownTitle} CROWN`, pay, wallet, callback: CALLBACK }),
      signal: AbortSignal.timeout(15000),
    });
    const q = await r.json();
    if (!q || !q.ok) return res.status(502).json({ ok: false, error: (q && q.error) || 'hub_failed', detail: q && q.detail });
    state.pending[q.qid] = { uid: tid, ton, crown: q.crown, pay, dest, at: Math.floor(Date.now() / 1000) }; save();
    console.log(`[crownpay] счёт ${q.qid} ${tid} пополнение ${q.crown} CROWN (внутр. +${ton} / ${pay})`);
    if (manual) {
      // адрес получателя (кошелёк платформы) берём из тела jetton transfer, которое собрал хаб
      let hubAddr = '';
      try { const sl = Cell.fromBase64(q.payload).beginParse(); sl.loadUint(32); sl.loadUint(64); sl.loadCoins(); hubAddr = sl.loadAddress().toString({ bounceable: false }); } catch (e) { console.warn('[crownpay] manual decode', e.message); }
      if (!hubAddr) return res.status(502).json({ ok: false, error: 'manual_unavailable' });
      return res.json({ ok: true, manual: true, qid: q.qid, crown: q.crown, to: hubAddr, jetton: CROWN_MASTER, comment: q.comment, nano: String(Math.round(Number(q.crown) * 1e9)) });
    }
    res.json({ ok: true, qid: q.qid, gram: ton, crown: q.crown, rate: q.rate, pay, to: q.to, amount: q.amount, payload: q.payload, comment: q.comment });
  } catch (e) { res.status(502).json({ ok: false, error: 'hub_unreachable', detail: e.message }); }
});
router.get('/status/:qid', (req, res) => {
  const tid = String(req.telegramId || ''), qid = String(req.params.qid || '');
  const d = state.done[qid];
  if (d) { if (String(d.uid) !== tid) return res.status(403).json({ ok: false }); return res.json({ ok: true, paid: true, credited: d.ton, player: publicPlayer(db.getPlayer(tid)) }); }
  const p = state.pending[qid];
  if (!p || String(p.uid) !== tid) return res.status(404).json({ ok: false, error: 'unknown' });
  res.json({ ok: true, paid: false });
});

// ── callback хаба (по ключу, без telegramAuth) ──
export const crownpayFulfilRouter = express.Router();
crownpayFulfilRouter.post('/', express.json(), (req, res) => {
  if (!KEY || (req.headers['x-crownpay-key'] || '') !== KEY) return res.status(403).json({ ok: false, error: 'forbidden' });
  const b = req.body || {};
  const qid = String(b.qid || ''), uid = String(b.uid || ''), ton = +Number(b.gram || 0).toFixed(4);
  if (!qid || !/^\d{5,}$/.test(uid) || !(ton > 0)) return res.status(400).json({ ok: false, error: 'bad_body' });
  if (state.done[qid]) return res.json({ ok: true, dup: true });
  const player = db.getPlayer(uid);
  if (!player) return res.status(404).json({ ok: false, error: 'no_player' });
  const pend = state.pending[qid];
  const crownAmt = Number(b.crown) || Number(pend?.crown) || 0;
  // Пополнение из Кошелька зачисляем на ОТДЕЛЬНЫЙ баланс CROWN (Олег 2026-09-21):
  // игрок вносит 100 CROWN и видит 100 CROWN, а не TON-эквивалент. Доплата в рынке/
  // рекламе (dest='tons') по-прежнему падает во внутренний TON-баланс — она тут же тратится.
  const toCrown = pend?.dest === 'crown' && crownAmt > 0;
  if (toCrown) {
    db.updatePlayer(player.id, {
      crown: +(((player.crown || 0) + crownAmt)).toFixed(2),
      stats: { ...(player.stats || {}), depositedCrown: (player.stats?.depositedCrown || 0) + crownAmt, crownpayCrown: (player.stats?.crownpayCrown || 0) + crownAmt },
    });
  } else {
    db.updatePlayer(player.id, {
      tons: +((player.tons || 0) + ton).toFixed(6),
      stats: { ...(player.stats || {}), depositedTon: (player.stats?.depositedTon || 0) + ton, crownpayTon: (player.stats?.crownpayTon || 0) + ton },
    });
  }
  state.done[qid] = { uid, ton, crown: crownAmt, dest: toCrown ? 'crown' : 'tons', payIn: b.payIn, paid: b.paid, at: Math.floor(Date.now() / 1000) };
  delete state.pending[qid]; save();
  console.log(`[crownpay] ✅ ${uid} оплатил ${b.paid} ${String(b.payIn || '').toUpperCase()} по счёту ${qid} → ${toCrown ? `+${crownAmt} CROWN` : `+${ton} TON`} на баланс`);
  res.json({ ok: true, credited: ton });
});

export default router;
