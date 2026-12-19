// One-off: move 50 TON deposit wallet -> payout wallet. Run inside basilisk-server.
import { WalletContractV3R2, WalletContractV4, WalletContractV5R1, TonClient, internal, toNano } from '@ton/ton';
import { mnemonicToPrivateKey } from '@ton/crypto';

const AMOUNT = 1.7;
const PAYOUT = 'UQBOWX8MPeT6VzrpBnznj1RSn1G11kGlxsD2hCRGtDllChiA';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function retry(fn, tries = 6) {
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      const rate = String(e?.message || '').includes('429') || e?.response?.status === 429;
      if (i === tries - 1 || !rate) throw e;
      const wait = 3000 * (i + 1);
      console.log(`  429 rate-limited, retry in ${wait / 1000}s…`);
      await sleep(wait);
    }
  }
}

function contractFor(publicKey, version) {
  if (version === 'v5r1') return WalletContractV5R1.create({ publicKey, workchain: 0 });
  if (version === 'v3r2') return WalletContractV3R2.create({ publicKey, workchain: 0 });
  return WalletContractV4.create({ publicKey, workchain: 0 });
}

const kp = await mnemonicToPrivateKey(process.env.EVENT_DEPOSIT_WALLET_MNEMONIC.trim().split(/\s+/));
const wallet = contractFor(kp.publicKey, process.env.EVENT_DEPOSIT_WALLET_VERSION || 'v5r1');
const from = wallet.address.toString({ bounceable: false, testOnly: false });
console.log('deposit wallet:', from);

const client = new TonClient({
  endpoint: 'https://toncenter.com/api/v2/jsonRPC',
  apiKey: process.env.TONCENTER_KEY || process.env.TONCENTER_API_KEY || undefined,
});
const contract = client.open(wallet);

const bal = await retry(() => client.getBalance(wallet.address));
console.log('deposit balance:', Number(bal) / 1e9, 'TON');
if (Number(bal) / 1e9 < AMOUNT + 0.05) throw new Error('insufficient balance');

const seqno = await retry(() => contract.getSeqno());
console.log(`sending ${AMOUNT} TON -> ${PAYOUT}, seqno=${seqno}`);
await retry(() => contract.sendTransfer({
  secretKey: kp.secretKey,
  seqno,
  messages: [internal({ to: PAYOUT, value: toNano(String(AMOUNT)), body: 'fund payout wallet', bounce: false })],
}));

for (let i = 0; i < 30; i++) {
  await sleep(3000);
  try {
    const cur = await contract.getSeqno();
    if (cur > seqno) { console.log('confirmed, seqno ->', cur); process.exit(0); }
  } catch {}
}
console.log('WARN: confirmation not observed in 90s (tx may still land)');
