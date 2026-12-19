// Кормление василисков ресурсами Crownville (Олег 06.10.2026).
// Рацион считается от яиц, которые василиск РЕАЛЬНО несёт (после всех срезов:
// «без Гидры», сезон, буст новичка), поэтому слабым аккаунтам он по силам, а
// полную цену платят те, у кого добыча полная.
//   Baby  — 2 ресурса на яйцо, только еда
//   Teen  — 3 ресурса на яйцо: еда 70%, дерево 30%
//   Adult — 5 ресурсов на яйцо: еда 50%, дерево 25%, руда 25%;
//           каждая следующая Adult той же стадии ест на ADULT_STEP базы больше
//           (первая ×1, вторая ×6.68, третья ×12.36 …): 24 Adult III при полной
//           добыче съедают около 35 млн ресурсов в сутки.
//   Legend — 10 ресурсов на яйцо (вдвое больше Adult): еда 40%, дерево 30%, руда 30%;
//           надбавка ADULT_STEP считается по ВСЕМ Легам вместе (Олег 19.10.2026: «Леги кормить
//           сильнее Адултов, и чем их больше, тем больше»): первая ×1, вторая ×6.68 …
//           Самая сильная Лега идёт первой в очереди и ест по базе.
//   Гидра не ест.
// Корм лежит в player.feed {food, wood, ore}, приходит из Crownville (/api/internal/feed-credit).
// Некормленый василиск не несётся, но не пропадает и не понижается.
export const FEED_KINDS = ['food', 'wood', 'ore'];
export const ADULT_STEP = 5.68;
const TIERS = [
  { name: 'baby', from: 1, to: 3, perEgg: 2, mix: { food: 1, wood: 0, ore: 0 }, step: 0 },
  { name: 'teen', from: 4, to: 6, perEgg: 3, mix: { food: 0.7, wood: 0.3, ore: 0 }, step: 0 },
  { name: 'adult', from: 7, to: 9, perEgg: 5, mix: { food: 0.5, wood: 0.25, ore: 0.25 }, step: ADULT_STEP },
  { name: 'legend', from: 10, to: 12, perEgg: 10, mix: { food: 0.4, wood: 0.3, ore: 0.3 }, step: ADULT_STEP, stepByTier: true },
];
export function feedTier(stage) {
  return TIERS.find((t) => stage >= t.from && stage <= t.to) || null;
}

// Список едоков с ценой содержания. units: [{ stage, rate }] — rate = реальные яйца/час.
// Номер в очереди надбавки считается внутри своей стадии (у Legend — по всем Легам вместе).
// Олег 18.10.2026: малые фермы (до SMALL_FARM_EGGS_PER_DAY яиц в сутки) едят в SMALL_FARM_FEED_MULT раза больше.
export const SMALL_FARM_EGGS_PER_DAY = 5000;
export const SMALL_FARM_FEED_MULT = 2;
export function feedPlan(units) {
  const seen = {};
  const eaters = [];
  let freeRate = 0; // яйца/час от тех, кто не ест
  let farmRate = 0;
  for (const u of units) farmRate += Math.max(0, u.rate || 0);
  const smallMult = farmRate * 24 <= SMALL_FARM_EGGS_PER_DAY ? SMALL_FARM_FEED_MULT : 1;
  // От старших стадий к младшим: у Лег общая очередь надбавки, и первой в ней идёт самая сильная.
  for (const u of [...units].sort((a, b) => b.stage - a.stage)) {
    const tier = feedTier(u.stage);
    if (!tier || !(u.rate > 0)) { freeRate += Math.max(0, u.rate || 0); continue; }
    const key = tier.stepByTier ? tier.name : u.stage;
    const idx = seen[key] || 0;
    seen[key] = idx + 1;
    const perEgg = tier.perEgg * (1 + tier.step * idx) * smallMult;
    const need = {};
    for (const k of FEED_KINDS) need[k] = u.rate * perEgg * tier.mix[k]; // ресурсов в час
    eaters.push({ stage: u.stage, rate: u.rate, perEgg, need });
  }
  // Корм получают сначала самые дешёвые в содержании: так запас даёт больше всего яиц.
  eaters.sort((a, b) => a.perEgg - b.perEgg || a.stage - b.stage);
  return { eaters, freeRate };
}

// Доли корма считаются на горизонт FEED_PLAN_HOURS (час), а не на отрезок между сборами (Дрон 15.10.2026):
// клиент собирает каждые ~20 сек, и на коротком отрезке дорогие Adult съедали дефицитный ресурс
// раньше дешёвых — яиц выходило до 2 раз меньше показанного «в час». Так добыча не зависит от
// частоты сборов и совпадает с цифрой в кабинете.
export const FEED_PLAN_HOURS = 1; // = час, на который считается «+N/час» в кабинете

// Раздать запас на `hours` часов. Возвращает яйца за период, остаток корма и сводку.
export function allocateFeed(units, stock, hours) {
  const plan = Math.max(hours, FEED_PLAN_HOURS);
  const { eaters, freeRate } = feedPlan(units);
  const left = {};
  for (const k of FEED_KINDS) left[k] = Math.max(0, Number(stock && stock[k]) || 0);
  const planLeft = { ...left }; // запас за вычетом резерва на горизонт для уже накормленных
  let fedRate = 0;     // яйца/час от накормленных
  let hungryRate = 0;  // яйца/час, потерянные из-за нехватки корма
  let fedUnits = 0;
  const used = { food: 0, wood: 0, ore: 0 };
  for (const e of eaters) {
    // Доля рациона, на которую хватает запаса (по самому дефицитному ресурсу).
    let f = 1;
    for (const k of FEED_KINDS) {
      const want = e.need[k] * plan;
      if (want > 0) f = Math.min(f, planLeft[k] / want);
    }
    f = Math.max(0, Math.min(1, f));
    for (const k of FEED_KINDS) {
      const take = e.need[k] * hours * f;
      left[k] = Math.max(0, left[k] - take);
      planLeft[k] = Math.max(0, planLeft[k] - e.need[k] * plan * f);
      used[k] += take;
    }
    fedRate += e.rate * f;
    hungryRate += e.rate * (1 - f);
    if (f >= 0.999) fedUnits++;
  }
  return {
    eggs: (freeRate + fedRate) * hours,
    left, used, fedUnits, eaters: eaters.length,
    freeRate, fedRate, hungryRate,
  };
}

// Маленькие фермы (полный рацион меньше FEED_FREE_PER_DAY ресурсов в сутки) с 07.10.2026 не
// кормили. Олег 09.10.2026: кормят все, иначе яйца не несутся. Льгота действует только до
// FEED_ALL_FROM, чтобы время до отмены (в том числе офлайн) досчиталось по-старому.
export const FEED_FREE_PER_DAY = 10000;
export const FEED_ALL_FROM = 1791539400; // 2026-10-09, момент отмены льготы
export function isSmallFarm(units) {
  const need = fullNeedPerHour(units);
  return (need.food + need.wood + need.ore) * 24 < FEED_FREE_PER_DAY;
}

// Полный рацион в час (если кормить всех) — для окна корма.
export function fullNeedPerHour(units) {
  const need = { food: 0, wood: 0, ore: 0 };
  for (const e of feedPlan(units).eaters) for (const k of FEED_KINDS) need[k] += e.need[k];
  return need;
}
