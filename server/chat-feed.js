// Публичная «лента пополнений» в чат Basilisk (как в чате Crownville).
// Когда игроку зачисляется депозит TON, в общий чат @chatbasilisk падает
// сообщение-социалка «X пополнил баланс на N TON». Это НЕ движение TON —
// депозит уже случился, тут только текст в группу. Fire-and-forget.
//
// Владелец Олег (<ADMIN_TG_ID>) пополняет часто (сид/тесты), поэтому ЕГО имя
// НИКОГДА не показываем — всегда случайный ник, чтобы не палить, что
// пополнения идут от него.
import { fileURLToPath } from 'url';
import path from 'path';
import { readFile } from 'fs/promises';
import { CHAT_URL } from './config.js';
import { renderDepositChest } from './deposit-card.js';
import { renderGoldenChart } from './egg-chart-card.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHEST_PATH = path.join(HERE, 'assets', 'deposit-chest.jpg');

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '<ADMIN_TG_ID>'); // Oleg — всегда под случайным ником

// Куда постим: явный id из env (например, -100… супергруппа), иначе публичный
// @username канала из CHAT_URL. Бот должен состоять в чате (и иметь право писать).
function chatTarget() {
  if (process.env.BASILISK_CHAT_ID) return process.env.BASILISK_CHAT_ID;
  const m = String(CHAT_URL || '').match(/t\.me\/([A-Za-z0-9_]+)/);
  return m ? '@' + m[1] : null;
}

// Пул случайных ников для маскировки (реалистичные, разноязычные).
const NAMES = [
  'Артём', 'Максим', 'Дмитрий', 'Егор', 'Кирилл', 'Никита', 'Роман', 'Влад',
  'Соня', 'Алина', 'Марина', 'Оля', 'Катя', 'Лера', 'Настя', 'Полина',
  'Alex', 'Denis', 'Igor', 'Pavel', 'Sergey', 'Anton', 'Vadim', 'Yuri',
  'CryptoWolf', 'TonKing', 'LuckyEgg', 'NightHawk', 'Shadow', 'Neo', 'Zver',
  'Sasha', 'Timur', 'Rustam', 'Amir', 'Farid', 'Leon', 'Marco', 'Diego',
  'Ivan', 'Gleb', 'Stas', 'Fedor', 'Boris', 'Miron', 'Damir', 'Ratmir',
];

// Псевдослучайный выбор без Math.random зависимости от таймингов — просто
// из времени зачисления + хэша хвоста строки. Достаточно «случайно» для чата.
function pickName(seed) {
  let h = 0;
  const s = String(seed || '') + ':' + Math.floor(Date.now() / 1000);
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) & 0x7fffffff;
  return NAMES[h % NAMES.length];
}

// Олег (2026-08-28): в ленте НЕ показываем @юзернеймы (не конфиденциально, но
// и незачем палить аккаунты) — только короткое читаемое ИМЯ. Берём первый токен
// юзернейма до разделителя и без хвостовых цифр: «Rozhdeniy_v_USSR» → «Rozhdeniy»,
// «Egorik_24518» → «Egorik». Без @, не кликабельно. Если ничего не осталось
// (юзернейм из одних цифр/пустой) — вернём '', выше подставится случайный ник.
function shortName(username) {
  let s = String(username || '').replace(/^@/, '').trim();
  if (!s) return '';
  s = s.split(/[_.\- ]/)[0].replace(/\d+$/, '');
  if (s.length > 14) s = s.slice(0, 14);
  return s;
}

function fmtAmount(value) {
  const v = Number(value) || 0;
  // без лишних нулей: 5, 2.5, 0.75
  return (Math.round(v * 100) / 100).toString();
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Опубликовать пополнение в общий чат Basilisk. Не бросает, не ждёт.
 * @param {object} player  зачисленный игрок (db player)
 * @param {number} value   сумма TON
 * @param {object} [opts]   доп. параметры
 * @param {string} [opts.note]  приписка к тексту (напр. «перевод из Crownville»)
 */
export function postDepositToChat(player, value, opts = {}) {
  try {
    if (!BOT_TOKEN) return;
    const target = chatTarget();
    if (!target || !(Number(value) > 0)) return;

    const isOwner = String(player?.id) === OWNER_ID;
    // Владельца — ВСЕГДА случайным ником. Остальных — сокращённым ИМЕНЕМ из их
    // юзернейма (без @), а если имени не осталось — тоже случайный ник (чтобы
    // лента выглядела живой). @юзернеймы больше НЕ показываем (Олег, 2026-08-28).
    let name;
    if (isOwner) name = pickName(player?.id);
    else name = shortName(player?.username) || pickName(player?.id);

    const display = `<b>${esc(name)}</b>`;
    const note = opts && opts.note ? ` — ${esc(opts.note)}` : '';
    const text = `💎 ${display} пополнил баланс на <b>${fmtAmount(value)} TON</b>${note}`;

    // Олег (2026-08-25): к сообщению прикладываем картинку сундука, а на нём —
    // цифру суммы пополнения. Рисуем цифру → шлём как фото с подписью. Если
    // рендер не удался — шлём исходную картинку; если и фото не вышло — старый
    // текст. Всё fire-and-forget.
    void (async () => {
      try {
        let photo = await renderDepositChest(value);
        if (!photo) { try { photo = await readFile(CHEST_PATH); } catch (_) { photo = null; } }
        if (photo) {
          const form = new FormData();
          form.append('chat_id', target);
          form.append('caption', text);
          form.append('parse_mode', 'HTML');
          form.append('photo', new Blob([photo], { type: 'image/jpeg' }), 'deposit.jpg');
          const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, {
            method: 'POST', body: form, signal: AbortSignal.timeout(20000),
          });
          if (r.ok) return;
        }
      } catch (_) { /* падаем на текстовый вариант ниже */ }
      // Fallback: обычное текстовое сообщение (прежнее поведение).
      fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: target, text, parse_mode: 'HTML', disable_web_page_preview: true }),
        signal: AbortSignal.timeout(15000),
      }).catch(() => {});
    })();
  } catch (_) { /* лента — не критично, молча игнорируем */ }
}

/**
 * Сводка рынка ЗОЛОТЫХ яиц в общий чат (Олег 13.12.2026, раньше были зелёные):
 * график сделок + цена покупки и продажи. Только текст/картинка.
 * @param {object} s  goldenMarketStats() из routes/golden.js — цены в CROWN за одно золотое яйцо
 * @returns {Promise<boolean>} ушло ли сообщение
 */
export async function postGoldenMarketToChat(s) {
  try {
    if (!BOT_TOKEN) return false;
    const target = chatTarget();
    if (!target) return false;
    const text = [
      '📈 <b>Рынок золотых яиц</b>',
      s.ask > 0 ? `🟢 Купить: от <b>${fmtAmount(s.ask)} CROWN</b> (всего в продаже ${s.askTotal} шт.)` : '🟢 Купить: лотов пока нет',
      s.bid > 0 ? `🟠 Продать: до <b>${fmtAmount(s.bid)} CROWN</b> (всего хотят купить ${s.bidTotal} шт.)` : '🟠 Продать: заявок пока нет',
      s.dayQty > 0 ? `🌟 За сутки продано ${s.dayQty} шт., средняя цена ${fmtAmount(s.dayAvg)} CROWN` : '🌟 За сутки сделок не было',
    ].join('\n');

    const photo = await renderGoldenChart(s);
    if (photo) {
      const form = new FormData();
      form.append('chat_id', target);
      form.append('caption', text);
      form.append('parse_mode', 'HTML');
      form.append('photo', new Blob([photo], { type: 'image/jpeg' }), 'egg-market.jpg');
      const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(20000),
      });
      if (r.ok) return true;
    }
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: target, text, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch (_) { return false; }
}

/**
 * Лента продаж яиц в общий чат (Дрон 2026-10-17): «X продал N 🥚 за M CROWN».
 * Шлётся на каждую сделку рынка (покупка лота + продажа в ордер на покупку).
 * Только текст в группу, балансы не трогает. Имена — как в ленте пополнений.
 * @param {object} seller  db player продавца
 * @param {number} eggs    сколько яиц продано
 * @param {number} value   сумма сделки
 * @param {string} [currency='CROWN']
 */
export function postEggSaleToChat(seller, eggs, value, currency = 'CROWN') {
  try {
    if (!BOT_TOKEN) return;
    const target = chatTarget();
    if (!target || !(Number(eggs) > 0)) return;
    const isOwner = String(seller?.id) === OWNER_ID;
    const name = isOwner ? pickName(seller?.id) : (shortName(seller?.username) || pickName(seller?.id));
    const n = Math.round(Number(eggs)).toLocaleString('ru-RU');
    const text = `🥚 <b>${esc(name)}</b> продал <b>${n} яиц</b> на рынке за <b>${fmtAmount(value)} ${esc(currency)}</b>`;
    fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: target, text, parse_mode: 'HTML', disable_web_page_preview: true, disable_notification: true }),
      signal: AbortSignal.timeout(15000),
    }).catch(() => {});
  } catch (_) { /* лента — не критично */ }
}

/**
 * Жалобы по договорным заданиям — в общий чат на рассмотрение комьюнити
 * (Олег 2026-12-05: «сразу с юзернеймами»). Здесь, в отличие от лент выше,
 * показываем настоящий @юзернейм (или ID, если юзернейма нет).
 * @param {string[]} lines  строки сообщения (HTML; пользовательский текст экранировать через complaintEsc)
 */
export function postComplaintToChat(lines) {
  try {
    if (!BOT_TOKEN) return;
    const target = chatTarget();
    if (!target || !Array.isArray(lines) || !lines.length) return;
    fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: target, text: lines.filter(Boolean).join('\n').slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    }).catch(() => {});
  } catch (_) { /* лента — не критично */ }
}

// «@username (id)» или просто id — для жалоб в чат.
export function complaintWho(player, id) {
  const pid = String(player?.id || id || '');
  const u = String(player?.username || '').replace(/^@/, '').trim();
  return u ? `@${esc(u)} (<code>${esc(pid)}</code>)` : `<code>${esc(pid)}</code>`;
}

export const complaintEsc = esc;

/**
 * Лента сделок золотых яиц в общий чат (Олег 2026-10-24): покупка лота → «X купил»,
 * продажа в ордер на покупку → «X продал». Только текст, балансы не трогает.
 * @param {object} actor   db player инициатора сделки
 * @param {'buy'|'sell'} side
 * @param {number} qty     сколько золотых яиц
 * @param {number} value   сумма сделки в CROWN
 */
export function postGoldenTradeToChat(actor, side, qty, value) {
  try {
    if (!BOT_TOKEN) return;
    const target = chatTarget();
    if (!target || !(Number(qty) > 0)) return;
    const isOwner = String(actor?.id) === OWNER_ID;
    const name = isOwner ? pickName(actor?.id) : (shortName(actor?.username) || pickName(actor?.id));
    const n = Math.round(Number(qty)).toLocaleString('ru-RU');
    const verb = side === 'buy' ? 'купил' : 'продал';
    const text = `🌟 <b>${esc(name)}</b> ${verb} <b>${n} золот. яиц</b> на рынке за <b>${fmtAmount(value)} CROWN</b>`;
    fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: target, text, parse_mode: 'HTML', disable_web_page_preview: true, disable_notification: true }),
      signal: AbortSignal.timeout(15000),
    }).catch(() => {});
  } catch (_) { /* лента — не критично */ }
}
