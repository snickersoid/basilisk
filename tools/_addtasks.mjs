const BASE = 'http://localhost:3001/api/admin';
async function call(method, path, body, token) {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return await r.json().catch(() => ({}));
}
const { token } = await call('POST', '/login', { password: process.env.ADMIN_PASS });

const existing = (await call('GET', '/tasks', null, token)).tasks;
console.log('existing join tasks:');
for (const t of existing.filter(t => t.type === 'join')) console.log(' ', t.id, '|', t.title, '|', t.rewardEggs, '🥚 |', t.link);

const newTasks = [
  { id: 'join_profitcryptonew', type: 'join', title: 'Подписаться на Profit Crypto', link: 'https://t.me/profitcryptonew', rewardEggs: 50, active: true },
  { id: 'join_firecryptoton', type: 'join', title: 'Подписаться на Fire Crypto TON', link: 'https://t.me/firecryptoton/528', rewardEggs: 50, active: true },
];
for (const t of newTasks) {
  const r = await call('POST', '/task/upsert', t, token);
  console.log('upsert', t.id, '=>', r.ok ? 'OK' : JSON.stringify(r));
}

const ev = (await call('GET', '/event', null, token)).event;
console.log('event:', JSON.stringify(ev));
console.log('now:', Math.floor(Date.now() / 1000), 'startAt in min:', ev.startAt ? Math.round((ev.startAt - Date.now() / 1000) / 60) : 'n/a');
const total = (await call('GET', '/tasks', null, token)).tasks.filter(t => t.active !== false).length;
console.log('active tasks total:', total);
