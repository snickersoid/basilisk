const BASE = 'http://localhost:3001/api/admin';
const pass = process.env.ADMIN_PASS;
async function call(method, path, body, token) {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const login = await call('POST', '/login', { password: pass });
const token = login.json.token;

// Partner channels from ambassadors (Oleg, 2026-07-03). type 'join' = simulated
// verification (no bot admin in these channels). 50 eggs each.
const TASKS = [
  ['join_playing_web3', 'Подписаться на Playing Web3', 'https://t.me/playing_web3'],
  ['join_crypto777cartel', 'Подписаться на Crypto Cartel', 'https://t.me/crypto777cartel'],
  ['join_ussr_friends', 'Подписаться на USSR Friends', 'https://t.me/ussr_friends'],
  ['join_cryptogamesneew', 'Подписаться на Crypto Games New', 'https://t.me/cryptogamesneew'],
  ['join_masternetinsaider', 'Подписаться на MasterNet Insaider', 'https://t.me/MasterNetInsaider'],
  ['join_cryptoproject25', 'Подписаться на Crypto Project 25', 'https://t.me/cryptoproject25'],
  ['join_tapalkauz', 'Подписаться на Tapalka UZ', 'https://t.me/tapalkauz'],
];
for (const [id, title, link] of TASKS) {
  const r = await call('POST', '/task/upsert', { id, type: 'join', title, link, rewardEggs: 50, active: true }, token);
  console.log(id, '=>', r.status, r.json?.ok ? 'OK' : JSON.stringify(r.json));
}
