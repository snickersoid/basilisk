import db from './db.js';
import { getDepositAddress } from './wallet.js';
import { postDepositToChat } from './chat-feed.js';
import { TON_TOPUP } from './config.js';   // PAY-TON-STARS
import { notifyPlayer } from './notify.js';

// Scan incoming transactions to the event deposit wallet and credit the
// internal TON balance of the player whose telegramId matches the transfer
// comment. Idempotent via processed_deposits (tx_hash).

function isMainnet() { return process.env.TON_NETWORK === 'mainnet'; }

async function fetchTransactions(address, limit = 30) {
  const base = `https://${isMainnet() ? '' : 'testnet.'}toncenter.com/api/v2/getTransactions`;
  const key = process.env.TONCENTER_KEY || process.env.TONCENTER_API_KEY || '';
  const url = `${base}?address=${encodeURIComponent(address)}&limit=${limit}&archival=true${key ? `&api_key=${key}` : ''}`;
  const res = await fetch(url);
  const json = await res.json();
  if (!json.ok) { console.error('[deposits] toncenter:', json.error || json.result || json.code); return []; }
  return json.result;
}

export async function pollDeposits() {
  const address = getDepositAddress();
  if (!address) return;
  let txs;
  try {
    txs = await fetchTransactions(address);
  } catch (e) {
    console.error('[deposits] fetch error:', e.message);
    return;
  }

  for (const tx of txs) {
    try {
      const inMsg = tx.in_msg;
      if (!inMsg || !inMsg.source) continue;            // skip outgoing
      const value = Number(inMsg.value) / 1e9;
      if (!(value > 0)) continue;
      const hash = tx.transaction_id?.hash || inMsg.body_hash;
      if (!hash || db.isDepositProcessed(hash)) continue;

      const comment = (inMsg.message || '').trim();
      const telegramId = comment.replace(/[^0-9]/g, '');
      const player = telegramId ? db.getPlayer(telegramId) : null;

      if (!player) {
        // Unmatched deposit — record it so we don't reprocess; admin can resolve.
        db.markDepositProcessed(hash, { value, from: inMsg.source, comment, matched: false, at: Math.floor(Date.now() / 1000) });
        console.warn(`[deposits] unmatched ${value} TON comment="${comment}"`);
        continue;
      }

      // PAY-TON-STARS (Олег 20.11.2026): TON сразу превращается в CROWN по живому курсу
      // пула минус комиссия. Нет курса — по-старому во внутренние TON (их потом
      // пересчитает tonSunsetSweep), чтобы деньги игрока не потерялись.
      const rate = Number(db.getSetting('crownRate', 0)) || 0;
      if (TON_TOPUP.enabled && rate > 0) {
        const crownAdd = +(value * rate * (1 - TON_TOPUP.feePct)).toFixed(2);
        const st = player.stats || {};
        db.updatePlayer(player.id, {
          crown: +((player.crown || 0) + crownAdd).toFixed(2),
          stats: { ...st, depositedTon: (st.depositedTon || 0) + value, tonTopupTon: +((st.tonTopupTon || 0) + value).toFixed(6), tonTopupCrown: +((st.tonTopupCrown || 0) + crownAdd).toFixed(2) },
        });
        db.markDepositProcessed(hash, { value, from: inMsg.source, telegramId, matched: true, crown: crownAdd, rate, feePct: TON_TOPUP.feePct, at: Math.floor(Date.now() / 1000) });
        console.log(`[deposits] ${value} TON от ${player.id} → +${crownAdd} CROWN (курс ${rate.toFixed(2)}, комиссия ${TON_TOPUP.feePct * 100}%)`);
        try {
          const ru = String(player.languageCode || '').toLowerCase().startsWith('ru');
          notifyPlayer(player.id, ru ? `✅ Пополнение: ${value} TON → +${crownAdd} CROWN на баланс Basilisk` : `✅ Top-up: ${value} TON → +${crownAdd} CROWN to your Basilisk balance`);
        } catch (_) { /* уведомление не обязательно */ }
      } else {
        db.updatePlayer(player.id, {
          tons: +((player.tons || 0) + value).toFixed(6),
          stats: { ...(player.stats || {}), depositedTon: (player.stats?.depositedTon || 0) + value },
        });
        db.markDepositProcessed(hash, { value, from: inMsg.source, telegramId, matched: true, at: Math.floor(Date.now() / 1000) });
        console.log(`[deposits] credited ${value} TON to ${player.id} (нет курса CROWN — во внутренние TON)`);
      }
      // Публичная лента пополнений в чат Basilisk (владельца — под случайным ником).
      postDepositToChat(player, value);
    } catch (e) {
      console.error('[deposits] tx parse error:', e.message);
    }
  }
}
