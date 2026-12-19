// Configure the bot's menu button to open the mini-app ("Открыть/Играть"),
// and print the resulting state. Run inside basilisk-bot (has BOT_TOKEN, WEBAPP_URL).
const TOKEN = process.env.BOT_TOKEN;
const URL = process.env.WEBAPP_URL || 'https://app.basilisk.test.crownville.online';
const call = (m, body) => fetch(`https://api.telegram.org/bot${TOKEN}/${m}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body || {}),
}).then(r => r.json());

const before = await call('getChatMenuButton', {});
console.log('before:', JSON.stringify(before.result));

const set = await call('setChatMenuButton', {
  menu_button: { type: 'web_app', text: 'Играть', web_app: { url: URL } },
});
console.log('set:', JSON.stringify(set));

const after = await call('getChatMenuButton', {});
console.log('after:', JSON.stringify(after.result));
