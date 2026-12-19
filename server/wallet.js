import { WalletContractV3R2, WalletContractV4, WalletContractV5R1, TonClient, TonClient4, internal, toNano, JettonMaster } from '@ton/ton';
import { Address, beginCell, fromNano } from '@ton/core';
import { mnemonicToPrivateKey, mnemonicValidate, keyPairFromSeed } from '@ton/crypto';
import { createHmac, pbkdf2 as pbkdf2Cb } from 'crypto';
import { promisify } from 'util';

const pbkdf2 = promisify(pbkdf2Cb);
const TON_DERIVATION_PATH = "m/44'/607'/0'";

let _toncenter = null;
let _depositWallet = null, _depositAddress = null;
let _payoutWallet = null, _payoutKeyPair = null, _payoutAddress = null;

const _balanceCache = new Map(); // addr -> { v, t }
const BAL_TTL_MS = 15000;

// ---------------- BIP-39 derivation (ton-wallets rule) ----------------
function deriveED25519Path(path, seedHex) {
  let I = createHmac('sha512', 'ed25519 seed').update(Buffer.from(seedHex, 'hex')).digest();
  let key = I.slice(0, 32);
  let chainCode = I.slice(32);
  for (const seg of path.replace('m/', '').split('/')) {
    const idx = parseInt(seg.replace("'", ''));
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE((seg.endsWith("'") ? 0x80000000 : 0) + idx);
    I = createHmac('sha512', chainCode).update(Buffer.concat([Buffer.alloc(1, 0), key, buf])).digest();
    key = I.slice(0, 32);
    chainCode = I.slice(32);
  }
  return key;
}

async function bip39ToKeyPair(words) {
  const seed = await pbkdf2(words.join(' '), 'mnemonic', 2048, 64, 'sha512');
  return keyPairFromSeed(deriveED25519Path(TON_DERIVATION_PATH, seed.toString('hex')));
}

async function validateBip39(words) {
  try {
    const { wordlist } = await import('@ton/crypto/dist/mnemonic/wordlist.js');
    const bits = words.map(w => {
      const idx = wordlist.indexOf(w.toLowerCase().trim());
      return idx < 0 ? null : idx.toString(2).padStart(11, '0');
    }).join('');
    if (bits.includes('null') || bits.length !== 264) return false;
    const entropyBytes = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) entropyBytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
    const { createHash } = await import('crypto');
    const expected = createHash('sha256').update(entropyBytes).digest()[0].toString(2).padStart(8, '0');
    return bits.slice(256) === expected;
  } catch { return false; }
}

async function smartMnemonicToKeyPair(words) {
  if (await mnemonicValidate(words)) return await mnemonicToPrivateKey(words);
  if (await validateBip39(words)) return await bip39ToKeyPair(words);
  return await mnemonicToPrivateKey(words);
}

// ---------------- Clients & helpers ----------------
function isMainnet() { return process.env.TON_NETWORK === 'mainnet'; }

function getClient() {
  if (!_toncenter) {
    const apiKey = process.env.TONCENTER_KEY || process.env.TONCENTER_API_KEY || '';
    if (apiKey) {
      _toncenter = new TonClient({
        endpoint: isMainnet() ? 'https://toncenter.com/api/v2/jsonRPC' : 'https://testnet.toncenter.com/api/v2/jsonRPC',
        apiKey,
      });
    } else {
      _toncenter = new TonClient4({
        endpoint: isMainnet() ? 'https://mainnet-v4.tonhubapi.com' : 'https://testnet-v4.tonhubapi.com',
      });
    }
  }
  return _toncenter;
}

function createWalletContract(publicKey, version) {
  if (version === 'v5r1') return WalletContractV5R1.create({ publicKey, workchain: 0 });
  if (version === 'v3r2') return WalletContractV3R2.create({ publicKey, workchain: 0 });
  return WalletContractV4.create({ publicKey, workchain: 0 });
}

function friendly(wallet) {
  return wallet.address.toString({ bounceable: false, testOnly: !isMainnet() });
}

export async function initEventWallets() {
  const depMn = process.env.EVENT_DEPOSIT_WALLET_MNEMONIC;
  if (depMn) {
    const kp = await mnemonicToPrivateKey(depMn.trim().split(/\s+/)); // standard TON derivation
    _depositWallet = createWalletContract(kp.publicKey, process.env.EVENT_DEPOSIT_WALLET_VERSION || 'v5r1');
    _depositAddress = friendly(_depositWallet);
    console.log(`[wallet] Event deposit wallet: ${_depositAddress}`);
  } else {
    console.warn('[wallet] EVENT_DEPOSIT_WALLET_MNEMONIC not set — deposits disabled');
  }

  const payMn = process.env.EVENT_PAYOUT_WALLET_MNEMONIC;
  if (payMn) {
    _payoutKeyPair = await smartMnemonicToKeyPair(payMn.trim().split(/\s+/)); // BIP-39
    _payoutWallet = createWalletContract(_payoutKeyPair.publicKey, process.env.EVENT_PAYOUT_WALLET_VERSION || 'v5r1');
    _payoutAddress = friendly(_payoutWallet);
    console.log(`[wallet] Event payout wallet: ${_payoutAddress}`);
  } else {
    console.warn('[wallet] EVENT_PAYOUT_WALLET_MNEMONIC not set — payouts disabled');
  }
}

export function getDepositAddress() { return _depositAddress; }
export function getPayoutAddress() { return _payoutAddress; }
export function payoutReady() { return !!(_payoutWallet && _payoutKeyPair); }

export async function getAddressBalance(address) {
  if (!address) return 0;
  const cached = _balanceCache.get(address);
  if (cached && Date.now() - cached.t < BAL_TTL_MS) return cached.v;
  // Use the AUTHENTICATED toncenter endpoint (api_key) so the balance check does not hit the
  // public rate limit (429). A 429 here used to make balance read as 0 and wrongly fail/refund
  // otherwise-valid withdrawals. Retry with backoff on 429/transient errors.
  const apiKey = process.env.TONCENTER_KEY || process.env.TONCENTER_API_KEY || '';
  const base = `https://${isMainnet() ? '' : 'testnet.'}toncenter.com/api/v2/getAddressBalance?address=${encodeURIComponent(address)}`;
  const url = apiKey ? `${base}&api_key=${apiKey}` : base;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status === 429) { await new Promise(r => setTimeout(r, 800 * (attempt + 1))); continue; }
      const json = await res.json();
      if (json && json.ok) {
        const v = Number(json.result) / 1e9;
        _balanceCache.set(address, { v, t: Date.now() });
        return v;
      }
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    } catch (e) {
      if (attempt === 3) { console.error('[wallet] balance error:', e.message); return cached?.v || 0; }
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  // All attempts exhausted (still rate-limited): return last known cached value rather than 0,
  // so a transient indexer hiccup can't wrongly fail a funded withdrawal.
  return cached?.v || 0;
}

async function _waitSeqnoConfirm(contract, prevSeqno, maxWaitMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      const cur = await contract.getSeqno();
      if (cur > prevSeqno) return cur;
    } catch {}
  }
  throw new Error(`TX seqno=${prevSeqno} not confirmed within ${maxWaitMs / 1000}s`);
}

// 19.11.2026 (Олег): ошибки отправки делим на два вида, очередь выплат решает по ним.
// lowFunds — на выплатном кошельке не хватает денег, ничего не отправлено: заявка ждёт.
// maybeSent — перевод уже ушёл в сеть, но подтверждения нет: деньги могли уйти,
// поэтому ни возврата игроку, ни повтора — только ручная сверка.
function _lowFunds(msg) { const e = new Error(msg); e.lowFunds = true; return e; }
async function _sentOrUnknown(fn) {
  try { await fn(); } catch (e) { e.maybeSent = true; throw e; }
}

export async function sendFromPayoutWallet(toAddress, amount, comment = '') {
  if (!payoutReady()) throw new Error('Payout wallet not initialized');
  const bal = await getAddressBalance(_payoutAddress);
  if (bal < amount + 0.01) throw _lowFunds(`Payout balance too low: ${bal} TON (need ${amount + 0.01})`);

  const contract = getClient().open(_payoutWallet);
  const seqno = await contract.getSeqno();
  console.log(`[wallet] sendFromPayout: ${amount} TON to ${toAddress}, seqno=${seqno}`);
  await _sentOrUnknown(async () => {
    await contract.sendTransfer({
      secretKey: _payoutKeyPair.secretKey,
      seqno,
      messages: [internal({ to: toAddress, value: toNano(amount.toString()), body: comment, bounce: false })],
    });
    await _waitSeqnoConfirm(contract, seqno);
  });
  _balanceCache.delete(_payoutAddress);
  return { seqno, amount, to: toAddress };
}


// ---------------------------------------------------------------------------
// CROWN: отправка жетона с выплатного кошелька
// ---------------------------------------------------------------------------
// Владелец 26.09.2026: «в Basilisk всё переведено в CROWN, вывод в CROWN надо
// сделать». Платим с того же выплатного адреса, что и TON: один кошелёк — один
// контроль. Газ за перевод жетонов игра берёт на себя, из суммы игрока не режем.
const CROWN_JETTON = process.env.CROWN_JETTON || 'EQAU00W6spteZHUV6UijgGkUXLT1ZP6E5NcDCYiUsGjtLzBs';
const CROWN_GAS_TON = Number(process.env.CROWN_GAS_TON || 0.06);
const OP_JETTON_TRANSFER = 0xf8a7ea5;
let _crownJw = null;

function _commentCell(text) {
  return beginCell().storeUint(0, 32).storeStringTail(String(text || '')).endCell();
}

// Адрес нашего жетон-кошелька CROWN — его считает сам мастер-контракт.
export async function getCrownJettonWallet() {
  if (_crownJw) return _crownJw;
  if (!_payoutAddress) throw new Error('Payout wallet not initialized');
  const master = getClient().open(JettonMaster.create(Address.parse(CROWN_JETTON)));
  _crownJw = await master.getWalletAddress(Address.parse(_payoutAddress));
  return _crownJw;
}

// Остаток CROWN на выплатном кошельке. 0 означает «не знаем» — вызывающий
// решает сам, поэтому перед отправкой мы ещё раз проверяем баланс явно.
export async function getCrownBalance() {
  const jw = await getCrownJettonWallet();
  const r = await getClient().runMethod(jw, 'get_wallet_data');
  return Number(fromNano(r.stack.readBigNumber()));
}

// Перевод CROWN игроку. Возвращает { seqno } — тот же формат, что у TON-отправки,
// чтобы очередь выплат не различала валюты.
export async function sendCrownFromPayoutWallet(toAddress, amount, comment = '') {
  if (!payoutReady()) throw new Error('Payout wallet not initialized');

  const have = await getCrownBalance();
  if (have < amount) throw _lowFunds(`Payout CROWN too low: ${have} CROWN (need ${amount})`);
  const gas = await getAddressBalance(_payoutAddress);
  if (gas < CROWN_GAS_TON + 0.02) throw _lowFunds(`Payout TON for gas too low: ${gas} TON`);

  const jw = await getCrownJettonWallet();
  const body = beginCell()
    .storeUint(OP_JETTON_TRANSFER, 32).storeUint(BigInt(Date.now()), 64)
    .storeCoins(toNano(String(amount)))
    .storeAddress(Address.parse(String(toAddress)))
    .storeAddress(Address.parse(_payoutAddress))   // сдача газа возвращается нам
    .storeMaybeRef(null)
    .storeCoins(toNano('0.01'))                    // forward — чтобы дошёл комментарий
    .storeMaybeRef(_commentCell(comment))
    .endCell();

  const contract = getClient().open(_payoutWallet);
  const seqno = await contract.getSeqno();
  console.log(`[wallet] sendCrownFromPayout: ${amount} CROWN to ${toAddress}, seqno=${seqno}`);
  await _sentOrUnknown(async () => {
    await contract.sendTransfer({
      secretKey: _payoutKeyPair.secretKey,
      seqno,
      messages: [internal({ to: jw, value: toNano(String(CROWN_GAS_TON)), body, bounce: true })],
    });
    await _waitSeqnoConfirm(contract, seqno);
  });
  _balanceCache.delete(_payoutAddress);
  return { seqno, amount, to: toAddress };
}
