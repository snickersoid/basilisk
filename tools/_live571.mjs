// Live in-memory check of player 571554981 + payout wallet, via local admin API.
const BASE = 'http://localhost:3001';
const login = await fetch(`${BASE}/api/admin/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: process.env.ADMIN_PASS }),
}).then(r => r.json());
const H = { Authorization: `Bearer ${login.token}` };

const p = await fetch(`${BASE}/api/admin/player?id=571554981`, { headers: H }).then(r => r.json());
console.log('live player:', JSON.stringify({ tons: p.player?.tons, lastWithdrawAt: p.player?.lastWithdrawAt }));

const { withdrawals } = await fetch(`${BASE}/api/admin/withdrawals`, { headers: H }).then(r => r.json());
for (const w of withdrawals.filter(w => String(w.telegramId) === '571554981')) {
  console.log(`#${w.id} ${w.status} ${w.amount} TON`);
}

const ov = await fetch(`${BASE}/api/admin/overview`, { headers: H }).then(r => r.json());
console.log('overview wallets:', JSON.stringify(ov.wallets || ov.payout || ov));
