// PKG-1212 (Олег/Алексей 02.12.2026, пост https://t.me/hificrownville/1822): переключатель «12.12».
// До даты всё как было. С даты (по часам СЕРВЕРА, не телефона):
//   • новые объявления «Рекламного такси» — только за золотые чешуйки (или CROWN, как и раньше), за зелёные — нельзя;
//   • объявления за зелёные, запущенные до даты, дорабатывают уже внесённый бюджет, пополнить/переоценить нельзя
//     (вариант «авто-отмена с возвратом остатка» — флаг eggAdsAutoCancel, по умолчанию ВЫКЛ);
//   • выкуп зелёных игрой («Продать яйца игре») закрыт; P2P зелёных, ферма и передача в Кроунвиль 1.0 — как были;
//   • рынок чешуек (заявки на покупку за CROWN) — только если ещё и scalesMarketOn = true (ждёт «да» Алексея).
// Настройка — строка settings.sw1212 = {"at": <unix>, "scalesMarketOn": bool, "eggAdsAutoCancel": bool}.
// Сервер её НЕ пишет, только читает: при старте (db.js грузит все settings) и раз в SW1212_POLL_SEC секунд
// напрямую из Postgres — поэтому дату/флаги меняет set-date.sh одной SQL-строкой, без пересборки и рестарта.
// Нет строки → дата по умолчанию 2026-12-12 00:00 МСК, оба флага выключены.
import db from './db.js';

export const SW1212_DEFAULT_AT = 1797022800;   // 2026-12-12T00:00:00+03:00 (= 2026-12-11T21:00:00Z)
const KEY = 'sw1212';
const POLL_SEC = Math.max(5, Number(process.env.SW1212_POLL_SEC) || 30);

function raw() {
  const v = db.getSetting(KEY, null);
  return v && typeof v === 'object' ? v : {};
}
export function swAt() {
  const at = Number(raw().at);
  return Number.isFinite(at) && at > 0 ? Math.floor(at) : SW1212_DEFAULT_AT;
}
export function swOn(now = Math.floor(Date.now() / 1000)) { return now >= swAt(); }
export function scalesMarketOn() { return false; }   // COINS-2212: рынка чешуек больше нет (было: swOn(now) && raw().scalesMarketOn === true)
export function eggAdsAutoCancelOn(now) { return swOn(now) && raw().eggAdsAutoCancel === true; }
export function swState(now = Math.floor(Date.now() / 1000)) {
  return { at: swAt(), on: swOn(now), scalesMarket: scalesMarketOn(now), eggAdsAutoCancel: eggAdsAutoCancelOn(now) };
}

// Подхват правки set-date.sh без рестарта. Только чтение; при ошибке — остаётся прежнее значение в памяти.
let lastLog = '';
async function refresh() {
  if (!db.pool) return;
  try {
    const r = await db.pool.query('SELECT value FROM settings WHERE key = $1', [KEY]);
    const v = r.rows[0] ? r.rows[0].value : null;
    if (v && typeof v === 'object') db.data.settings[KEY] = v; else delete db.data.settings[KEY];
    const s = JSON.stringify(swState());
    if (s !== lastLog) { lastLog = s; console.log('[sw1212] ' + s); }
  } catch (e) { console.warn('[sw1212] refresh', e?.message); }
}
setTimeout(refresh, 3000).unref?.();
setInterval(refresh, POLL_SEC * 1000).unref?.();
