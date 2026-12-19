// Telegram-уведомления игрокам о важных событиях (продажа на рынке, вывод,
// реферальные награды, итоги ивента). Fire-and-forget: не блокирует ответ API.
// Уважает тумблер player.notifications (по умолчанию включено).
import db from './db.js';

const BOT_TOKEN = process.env.BOT_TOKEN || '';

async function tgSend(chatId, text) {
  if (!BOT_TOKEN) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: Number(chatId), text, parse_mode: 'HTML' }),
    });
  } catch (_) { /* сеть/блокировка бота — молча игнорируем */ }
}

/**
 * Отправить уведомление игроку (по его telegramId = id). Не бросает, не ждёт.
 * @param {string|number} playerId
 * @param {string} text  HTML-текст
 */
export function notifyPlayer(playerId, text) {
  try {
    const p = db.getPlayer(String(playerId));
    if (!p) return;
    if (p.notifications === false) return; // игрок отключил уведомления
    void tgSend(p.id, text);
  } catch (_) { /* ignore */ }
}

// AD-LINK 02.12 (Олег): кнопка под рассылкой объявления открывает игру сразу на этом задании.
// Mini App получает ?task=<id> в адресе (кнопка web_app работает в личке с ботом).
const WEBAPP_URL = (process.env.WEBAPP_URL || 'https://app.basilisk.test.crownville.online').replace(/\/$/, '');
export function taskOpenMarkup(taskId) {
  return { inline_keyboard: [[{ text: '👉 Открыть задание', web_app: { url: `${WEBAPP_URL}/?task=${encodeURIComponent(taskId)}` } }]] };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Разослать HTML-текст ВСЕМ зарегистрированным игрокам (по одному, троттлинг ~22 msg/s,
 * чтобы не упереться в лимиты Telegram). Fire-and-forget: НЕ ждём завершения в обработчике
 * запроса (на 4000 игроков рассылка идёт ~3 мин в фоне). Уважает player.notifications,
 * пропускает забаненных и не-числовые id. Реального движения TON тут нет — только уведомления.
 * @param {string} text HTML-текст
 * @param {{ excludeId?: string|number, replyMarkup?: object }} [opts]  кого пропустить (например, автора объявления);
 *   replyMarkup — кнопки под сообщением (например, «Открыть задание»)
 * @returns {Promise<{sent:number,failed:number,total:number}>}
 */
export async function broadcastAll(text, opts = {}) {
  if (!BOT_TOKEN) return { sent: 0, failed: 0, total: 0 };
  const exclude = opts.excludeId != null ? String(opts.excludeId) : null;
  let players;
  try { players = db.listPlayers(); } catch (_) { return { sent: 0, failed: 0, total: 0 }; }
  const recipients = players.filter(p =>
    p && /^\d+$/.test(String(p.id)) && !p.banned && p.notifications !== false && String(p.id) !== exclude);
  console.log(`[broadcast] start → ${recipients.length} recipients`);
  let sent = 0, failed = 0;
  for (const p of recipients) {
    try {
      // Таймаут на КАЖДЫЙ запрос: без него один зависший вызов Telegram
      // (fetch без дефолтного таймаута) морозит всю последовательную рассылку.
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: Number(p.id), text, parse_mode: 'HTML', disable_web_page_preview: true,
          ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}) }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json();
      if (data.ok) sent++;
      else {
        failed++;
        // 429 — подождать retry_after и не долбить дальше в том же темпе
        if (res.status === 429 && data.parameters?.retry_after) await sleep((data.parameters.retry_after + 1) * 1000);
      }
    } catch (_) { failed++; }
    await sleep(45);
  }
  console.log(`[broadcast] sent=${sent} failed=${failed} total=${recipients.length}`);
  return { sent, failed, total: recipients.length };
}
