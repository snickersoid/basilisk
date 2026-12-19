// Approve withdrawals #26 and #28 via local admin API. Run inside basilisk-server.
const BASE = 'http://localhost:3001';
const login = await fetch(`${BASE}/api/admin/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: process.env.ADMIN_PASS }),
}).then(r => r.json());
if (!login.token) { console.error('login failed', login); process.exit(1); }

for (const id of [26, 28]) {
  const r = await fetch(`${BASE}/api/admin/withdraw/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ id }),
  }).then(r => r.json());
  console.log(`approve #${id}:`, JSON.stringify(r));
  await new Promise(r => setTimeout(r, 2000));
}
console.log('done — payout queue will process with 5s pacing');
