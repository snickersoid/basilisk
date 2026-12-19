// Attribute 7220299344 and 5351850379 to referrer 1317239556 (Pasha).
// No TON credit here (creditTon omitted) — link only.
const BASE = 'http://localhost:3001';
const login = await fetch(`${BASE}/api/admin/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: process.env.ADMIN_PASS }),
}).then(r => r.json());
if (!login.token) { console.error('login failed', login); process.exit(1); }
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };

for (const id of ['7220299344', '5351850379']) {
  const r = await fetch(`${BASE}/api/admin/referral/attribute`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ telegramId: id, refBy: '1317239556' }),
  }).then(r => r.json());
  console.log(`attribute ${id} -> 1317239556:`, JSON.stringify(r));
}
