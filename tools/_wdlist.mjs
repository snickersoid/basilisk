// List live (in-memory) withdrawals of 571554981 + his live balance.
const BASE = 'http://localhost:3001';
const login = await fetch(`${BASE}/api/admin/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: process.env.ADMIN_PASS }),
}).then(r => r.json());
const H = { Authorization: `Bearer ${login.token}` };
const { withdrawals } = await fetch(`${BASE}/api/admin/withdrawals`, { headers: H }).then(r => r.json());
for (const w of withdrawals.filter(w => String(w.telegramId) === '571554981')) {
  console.log(`#${w.id} ${w.status} ${w.amount} TON err=${w.error || '-'} seqno=${w.txSeqno || '-'}`);
}
