// COINS-2212 (Олег 22.12.2026): золотых чешуек больше нет — 1 монетка = 0,01 CROWN (player.crown).
// Дробилка и реклама считают деньги целыми монетками (сотые CROWN), поэтому движок и эскроу остались целочисленными.
// Рекламный фонд: чешуйки Олега (goldScales у FUND_ID) в личный баланс не переведены — из них платится только
// реклама игры (служебный вход OWNER-PROMO, автопромо на 136), 1 чешуйка = 0,01 CROWN. Остаток и отмены — обратно в фонд.
import { gooberSpendable } from './goober.js';

export const FUND_ID = '<ADMIN_TG_ID>';
export const coinsOf = (p) => Math.max(0, Math.floor(gooberSpendable(p) * 100 + 1e-6));
export const toCrown = (c) => +((Number(c) || 0) / 100).toFixed(2);
export const toCoins = (crown) => Math.round((Number(crown) || 0) * 100 + 1e-9);
// Изменение баланса CROWN на d монеток (d < 0 — списание). d = 0 — поле не трогаем.
export function coinsPatch(p, d) {
  const n = Math.round(Number(d) || 0);
  return n ? { crown: +((Number(p?.crown) || 0) + n / 100).toFixed(2) } : {};
}
// Кошелёк объявления: фонд (goldScales) или обычный CROWN рекламодателя.
export const isFundAd = (t) => !!t && String(t.createdBy || '') === FUND_ID && !t.crownFunded;
export const adHave = (p, fund) => (fund ? Math.max(0, Math.floor(Number(p?.goldScales) || 0)) : coinsOf(p));
export const adPatch = (p, d, fund) => (fund ? (d ? { goldScales: adHave(p, true) + Math.round(d) } : {}) : coinsPatch(p, d));
