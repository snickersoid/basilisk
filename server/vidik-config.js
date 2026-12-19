// VIDIK-API: все доли и пределы монетки CROWN Видика — только здесь.
// Суммы — целые милли-CROWN (1 CROWN = 1000), доли — на 1000.
export const VIDIK = {
  coin: { price: 1000, author: 800 },                 // живая монетка: 0,8 автору, остаток площадке
  task: {
    base: 2000,            // цена за досмотр ролика до 60 с
    perExtraMinute: 1000,  // +1 CROWN за каждую следующую (начатую) минуту
    authorCoin: 1000,      // из цены: 1 CROWN монеткой автору
    viewer: 600,           // остаток: 60% зрителю, остальное площадке
    maxPrice: 100000,
    priceStep: 100,        // чтобы доли делились без хвостов
    maxViews: 10000,
    maxDurationSec: 3 * 3600,
    maxOpen: 20,           // открытых заданий на автора
    keepClosed: 50,
  },
  burn: 500,               // половина доли площадки — на сжигание
  platformId: '',          // чей баланс получает остаток доли площадки; пусто — только учёт в settings.vidikBook
  initDataMaxAgeSec: 86400,
  keepRefs: 500,           // сколько последних ref помним на аккаунт
  bot: 'CrownVideoAI_Bot',
};
