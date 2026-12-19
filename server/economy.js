import db from './db.js';
import { swState } from './sw1212.js';   // PKG-1212
import {
  eggsPerHour, commonEggCost, craftRatio, mintPricePerEgg,
  stageToTier, stageToLevel, stageLabel, MARKET, marketFloorPerEgg, OFFLINE_PROD_CAP_HOURS,
  TOP_STAGE, NESTS, nestExpandCost, EGG_PROD_GROWTH_PER_STAGE,
  EGG_BASE_PROD_PER_HOUR, STEP_COUNT, TIER_NAMES, CHAT_URL, BASILISK_MARKET, WITHDRAW,
  HYDRA_BASE_LEVEL, HYDRA_MAX_LEVEL, HYDRA_BASE_STAGE, HYDRA_FEED_STAGE,
  ADULT_TOP_STAGE, MERGE_TOP_STAGE, hydraMaxed, WITHDRAW_CROWN } from './config.js';
import { getEventState } from './lifecycle.js';
import { STARS_MARKET } from './config.js';   // PAY-TON-STARS
import { allocateFeed, fullNeedPerHour, FEED_KINDS, isSmallFarm, FEED_FREE_PER_DAY, FEED_ALL_FROM } from './feed.js';

// A player's nest capacity (slots). Legacy players without the field fall back
// to the starting capacity — but never below how many basilisks they already
// hold (pre-nests players could exceed it), so nobody gets stuck unable to act.
export function nestCapacity(player) {
  const owned = (player.basilisks || []).length;
  const base = Math.min(NESTS.max, Math.max(NESTS.start, player.nests || NESTS.start));
  return Math.max(base, owned);
}
export function nestsUsed(player) {
  return (player.basilisks || []).length;
}
export function nestsFree(player) {
  return Math.max(0, nestCapacity(player) - nestsUsed(player));
}

// The Hydra-track legendary KEEPS LAYING EGGS while it levels up (III..IX): every legendary you
// feed keeps producing through it at the Legend-III (TOP_STAGE) rate. ONLY at level X — when it
// becomes the Hydra (complete) — does it stop laying eggs (payoff = the top NFT). This is the
// owner's design: "3..9 несут яйца, только 10 (гидра) не несёт". Without this, feeding a legendary
// removed its egg output and the in-progress unit produced 0 — players saw production DROP.
// Owner 2026-08-06: a COMPLETED Hydra (level X = Гидра10) lays a FIXED 300 eggs/hour
// (was 500 on 08-04, before that 300, originally 0). Applies to every completed Hydra.
// Low-stage farm (Baby I … Adult III) untouched. AND — for a completed-Hydra
// owner, income comes ONLY from the Hydra: every basilisk in the bag lays 0
// ("больше доход ни от чего у гидры не идёт, все василиски в сумке не приносят
// доход"). See hasCompletedHydra() usage in collectEggs/productionPerHour.
// (Note: partner Дрон opposed the Hydra income; deployed per owner's decision.)
const HYDRA_COMPLETE_EGGS_PER_HOUR = 300;

// HYDRA-STOP (Олег 24.11.2026): фикс-доход Гидры 10 (300/ч) идёт только до момента
// setting 'hydraIncomeUntil' (unix-сек, 0 = без конца). Меняется живьём, без деплоя.
// Отрезок до отсечки начисляется как раньше, после — 0. Держателям вместо дохода — карты Crown Cards.
export function hydraIncomeUntil() {
  return Number(db.getSetting('hydraIncomeUntil', 0)) || 0;
}
function hydraFlatOn(at) {
  const u = hydraIncomeUntil();
  return !u || at < u;
}

// Number of FULLY completed Hydras (level X) this account holds. Oleg 2026-09-05:
// «собрать много Гидра 10 на 1 аккаунте» — after a Hydra 10 is claimed its slot is
// freed and the finished Hydra is moved to `player.hydraArchive`, so a player can
// build the next one. Count = archived finished Hydras + the current one if complete.
export function completedHydraCount(player) {
  const archived = (player && player.hydraArchive && player.hydraArchive.length) || 0;
  const h = player && player.hydra;
  const curDone = h && h.level && (h.complete || h.level >= HYDRA_MAX_LEVEL) ? 1 : 0;
  return archived + curDone;
}

export function hydraEggsPerHour(player) {
  const h = player && player.hydra;
  const archived = (player && player.hydraArchive && player.hydraArchive.length) || 0;
  // Each completed Hydra 10 (current + archived) lays the flat rate; multiple STACK,
  // so collecting more Hydras raises income (Oleg 2026-09-05). Was a single flat rate.
  let perHour = hydraFlatOn(Math.floor(Date.now() / 1000)) ? completedHydraCount(player) * HYDRA_COMPLETE_EGGS_PER_HOUR : 0;
  // A Hydra still IN PROGRESS (level III..IX, not yet complete) keeps laying its
  // INCOME-NEUTRAL legendary value (owner 2026-07-14, partner Дрон: the diminishing
  // curve OVER-paid — "докатило"). It lays EXACTLY what the legendaries fed in would
  // produce if still held: the base Legend III (to start) + one Legend I per level above III.
  //
  // BUT only for a player building their FIRST Hydra (archived === 0). Once a Hydra is
  // already completed+archived, the owner is on the FLAT-rate model where all Legend-tier
  // stock lays 0 (see subLegendBagEggsPerHour / hasCompletedHydra branches). If the
  // in-progress bonus also applied to a SECOND Hydra, feeding legendaries into a half-built
  // Hydra would resurrect their full, UN-halved ~2000-4400/h output that the bag denies —
  // a wild egg farm (Oleg 2026-09-07: "дикий фарм при сборе второй Гидры, такого быть не
  // должно"). A second+ in-progress Hydra earns nothing extra; it pays the flat 300 only
  // once it COMPLETES (completedHydraCount bumps), keeping the stacking Oleg wanted.
  if (archived === 0 && h && h.level && !(h.complete || h.level >= HYDRA_MAX_LEVEL)) {
    const feeds = Math.max(0, h.level - HYDRA_BASE_LEVEL); // Legend I's fed after the starting Legend III
    perHour += eggsPerHour(TOP_STAGE) + feeds * eggsPerHour(HYDRA_FEED_STAGE);
  }
  return perHour;
}

// A completed Hydra (level X) makes the owner's whole bag stop earning: income
// is the flat Hydra rate ALONE (owner/Oleg 2026-08-04). In-progress Hydra
// (III..IX) is unaffected — those legendaries + the bag keep laying. Also true for
// players who already CLAIMED and archived a Hydra (so they keep the reward status
// while building the next one, Oleg 2026-09-05).
export function hasCompletedHydra(player) {
  return completedHydraCount(player) > 0;
}

// Owner/Oleg 2026-08-09: a completed-Hydra owner's bag is NO LONGER dead. The
// fixed Hydra rate (300/h) now STACKS with normal egg farming from every bag
// basilisk BELOW Legend I (stage < HYDRA_FEED_STAGE = stage 10 = Легендарный I).
// Legend-tier units (Legend I/II/III, stages 10..12) still lay 0 for a Hydra
// owner — those are the apex / Hydra-feed stock. Below-Legend basilisks (Baby I …
// Adult III) farm at their normal per-stage rate, un-halved (the completed Hydra
// escapes the no-Hydra -50%). "фиксированный фарм + обычный фарм от Василисков,
// но только до Лега1".
export function subLegendBagEggsPerHour(player) {
  let perHour = 0;
  for (const b of player.basilisks || []) {
    if (b.stage < HYDRA_FEED_STAGE) perHour += eggsPerHour(b.stage);
  }
  return perHour;
}

// Owner/Oleg 2026-08-04: players WITHOUT a completed Hydra farm eggs at HALF rate
// ("всем у кого нет гидры фарм яиц -50%"). The chat was over-producing eggs; the
// completed Hydra (flat 500/h) is the reward that escapes the halving. Applies to
// held basilisks + any in-progress Hydra output (III..IX). The leaderboard uses
// productionPerHour() too, so rank matches the cabinet income ("рейтинг = добыча").
const NON_HYDRA_FARM_MULT = 0.5;

// Owner/Oleg 2026-09-03: ПОСЛЕ окончания ивента Василиск ("по окончании ивента у всех у
// кого нет Гидра 10 доход яиц должен сократиться в 10 раз") егг-фарм игроков БЕЗ собранной
// Гидра 10 режется ещё в 10 раз — поверх живого -50%. Игроки с готовой Гидрой 10 не
// затрагиваются (в этом весь смысл: собрать Гидру 10 до конца ивента). Триггер — момент
// конца ивента `event.hydraCutAt` (unix, Oleg: 7 сентября 2026, 10:02 UTC). Завязка именно
// на эту дату, а НЕ на phase/finale — фаза уже 'frozen' с прошлого конкурса, иначе срез
// включился бы преждевременно. Пока hydraCutAt не задан (0) — множитель прежний.
const POST_EVENT_NON_HYDRA_MULT = 0.1;
function nonHydraFarmMult() {
  return getEventState().hydraCut ? NON_HYDRA_FARM_MULT * POST_EVENT_NON_HYDRA_MULT : NON_HYDRA_FARM_MULT;
}

// Времена года королевства Crownville (Oleg 2026-09-20, «халвинг с приходом весны»):
// «Василиски голодают т.к. ресурсов становится меньше — фарм яиц зависит от времени
// года Crownville». Сезонный множитель на добычу яиц:
//   весна 25%, лето 50%, осень 100% (базовая) — для ВСЕХ игроков (общий голод).
//   ЗИМА — особый режим: срез добычи ТОЛЬКО у владельцев Гидры 10 (вдвое меньше
//   обычного, ×0.5); остальные игроки зимой фармят как обычно (Oleg 2026-09-20).
// Сезон хранится в настройке `season` и меняется живьём БЕЗ деплоя (bsk-admin).
const SEASON_MULT = { spring: 0.25, summer: 0.5, autumn: 1, winter: 1 };
const WINTER_HYDRA_MULT = 1; // зима: было ×0.5 у владельцев Гидры 10; Oleg 2026-10-11 «зимой фарм яиц не снижаем» → ×1 всем
const DEFAULT_SEASON = 'spring';
// Отложенная смена сезона (Oleg 2026-09-20): срез добычи не сейчас, а с назначенного
// времени. Настройки `seasonNext` (какой сезон включить) + `seasonNextAt` (unix-время
// включения). Когда время наступает — сезон промоутится ОДИН раз, живьём, без деплоя.
function currentSeason() {
  const nextAt = Number(db.getSetting('seasonNextAt', 0)) || 0;
  if (nextAt && Math.floor(Date.now() / 1000) >= nextAt) {
    const next = db.getSetting('seasonNext', '');
    if (next && SEASON_MULT[next] != null) db.setSetting('season', next);
    db.setSetting('seasonNextAt', 0); // одноразовая промоушен — гасим таймер
    db.setSetting('seasonNext', '');
  }
  const s = db.getSetting('season', DEFAULT_SEASON);
  return SEASON_MULT[s] != null ? s : DEFAULT_SEASON;
}
// Сезонный множитель добычи яиц. Весна/лето/осень — общий для ВСЕХ. Зима — особый
// режим: режет добычу ТОЛЬКО у владельцев Гидры 10 (×0.5), остальным зимой множитель
// = 1. Без игрока (общий снапшот-заголовок) отдаём headline-срез зимы (для баннера
// Гидры 10). hasCompletedHydra определён выше в этом файле.
function seasonMult(player) {
  const s = currentSeason();
  if (s === 'winter') {
    return (player == null || hasCompletedHydra(player)) ? WINTER_HYDRA_MULT : 1;
  }
  return SEASON_MULT[s]; // весна .25 / лето .5 / осень 1 — для ВСЕХ
}
// Анонс запланированного среза: пока `seasonNextAt` в будущем и назначенный сезон
// реально режет добычу — отдаём инфо для баннера-предупреждения «скоро весна».
function seasonUpcoming() {
  const at = Number(db.getSetting('seasonNextAt', 0)) || 0;
  if (!at || Math.floor(Date.now() / 1000) >= at) return null;
  const next = db.getSetting('seasonNext', '');
  const mult = SEASON_MULT[next];
  if (mult == null || mult >= seasonMult()) return null; // будущий сезон не хуже текущего — не пугаем
  return { season: next, at, mult };
}

// Буст новичков (Oleg 2026-10-03): «подними фарм для новичков в 10 раз, всем новым
// аккаунтам начиная с 15 сентября до 15 октября и всем кто новый будет заходить — на
// месяц». Аккаунты, созданные в окне 15.09–15.10.2026 (МСК, включительно), фармят яйца
// ×10 в течение 30 дней с момента регистрации. Только игроки БЕЗ собранной Гидры 10
// (фикс-ставка Гидры не бустится). Идёт и в productionPerHour («рейтинг = добыча»).
const NEWBIE_BOOST = {
  mult: 10,
  fromAt: Date.parse('2026-09-15T00:00:00+03:00') / 1000,
  toAt: Date.parse('2026-10-16T00:00:00+03:00') / 1000, // 15 октября включительно
  durationSec: 30 * 86400,
};
// Буст новичков ×2 (Oleg 2026-11-10: «устарело, новички получают ×2»): все аккаунты,
// созданные с 16.10.2026 (после окна ×10) и дальше, фармят ×2 первые 30 дней.
// Старое окно ×10 (15.09–15.10) доживает своё (последние кончаются ~14.11).
const NEWBIE_BOOST_NOW = {
  mult: 2,
  fromAt: NEWBIE_BOOST.toAt,
  durationSec: 30 * 86400,
};
// Буст игрока: {mult, until} (until — unix окончания) или null, если аккаунт не попадает ни в одно окно.
function newbieBoostWindow(player) {
  const c = Number(player?.createdAt) || 0;
  if (c >= NEWBIE_BOOST.fromAt && c < NEWBIE_BOOST.toAt) return { mult: NEWBIE_BOOST.mult, until: c + NEWBIE_BOOST.durationSec };
  if (c >= NEWBIE_BOOST_NOW.fromAt) return { mult: NEWBIE_BOOST_NOW.mult, until: c + NEWBIE_BOOST_NOW.durationSec };
  return null;
}
// Активный буст для клиента: {mult, until} или null.
export function newbieBoost(player) {
  const w = newbieBoostWindow(player);
  if (!w || Math.floor(Date.now() / 1000) >= w.until || hasCompletedHydra(player)) return null;
  return w;
}
// Средний множитель буста на отрезке [from, to]: если буст кончился посреди отрезка
// (игрок был оффлайн) — множитель только за ту часть, что была до окончания.
function newbieBoostMult(player, from, to) {
  const w = newbieBoostWindow(player);
  if (!w || from >= w.until) return 1;
  if (to <= from) return w.mult;
  const frac = Math.min(1, (w.until - from) / (to - from));
  return 1 + (w.mult - 1) * frac;
}

// Accrue eggs produced by all of a player's basilisks since lastCollectedAt.
// Offline-aware, capped to OFFLINE_PROD_CAP_HOURS. Mutates + persists player.
export function collectEggs(player) {
  const now = Math.floor(Date.now() / 1000);
  const last = player.lastCollectedAt || now;
  let elapsedH = (now - last) / 3600;
  if (elapsedH <= 0) return { player, gained: 0 };
  elapsedH = Math.min(elapsedH, OFFLINE_PROD_CAP_HOURS);

  // Те же правила добычи, что и раньше, но с разбивкой по василискам: она нужна кормлению.
  const { units, hydraRate } = eggUnits(player, now - elapsedH * 3600, now);
  // HYDRA-STOP: после отсечки hydraEggsPerHour уже без 300/ч; досчитываем фикс за отрезок до неё.
  const hUntil = hydraIncomeUntil();
  const hFrom = now - elapsedH * 3600;
  const flatTailH = (hUntil && now >= hUntil && hFrom < hUntil) ? (hUntil - hFrom) / 3600 : 0;
  let perHour = hydraRate;
  for (const u of units) perHour += u.rate;

  // Кормление (Олег 06.10.2026): с момента feedStartAt василиски несутся только на корме.
  // Гидра не ест (Legend едят с 19.10.2026). Отрезок до старта считаем по-старому, без корма.
  let producedRaw = perHour * elapsedH;
  let feedLeft = null;
  const startAt = feedStartAt();
  // Маленькие фермы кормятся с FEED_ALL_FROM (до этого у них была льгота).
  const feedFrom = startAt && isSmallFarm(units) ? Math.max(startAt, FEED_ALL_FROM) : startAt;
  if (feedFrom && now > feedFrom) {
    const fedH = Math.min(elapsedH, (now - feedFrom) / 3600);
    // Legend едят с LEGEND_FEED_FROM; отрезок до этого (офлайн) досчитываем по-старому:
    // Леги несутся без корма и без буста новичка.
    const preH = Math.min(fedH, Math.max(0, LEGEND_FEED_FROM - (now - fedH * 3600)) / 3600);
    let stock = player.feed;
    producedRaw = perHour * (elapsedH - fedH) + hydraRate * fedH;
    if (preH > 0) {
      const pre = allocateFeed(units.filter((u) => u.stage < HYDRA_FEED_STAGE), stock, preH);
      for (const u of units) if (u.stage >= HYDRA_FEED_STAGE) producedRaw += u.base * preH;
      producedRaw += pre.eggs;
      stock = pre.left;
    }
    const a = allocateFeed(units, stock, fedH - preH);
    producedRaw += a.eggs;
    feedLeft = {};
    for (const k of FEED_KINDS) feedLeft[k] = +a.left[k].toFixed(2);
  }

  // Carry the fractional remainder so a slow base rate (<1 egg/h) accrues
  // correctly instead of being floored away on every sync.
  if (flatTailH > 0) producedRaw += completedHydraCount(player) * HYDRA_COMPLETE_EGGS_PER_HOUR * seasonMult(player) * flatTailH;
  const produced = producedRaw + (player.eggsFraction || 0);
  const gained = Math.floor(produced);
  const eggsFraction = +(produced - gained).toFixed(4);

  // Nothing whole yet and it's just the frequent client poll — don't advance
  // lastCollectedAt (keep accumulating from the same anchor), avoids DB churn.
  if (gained <= 0 && (now - last) < 60) return { player, gained: 0 };

  const stats = { ...(player.stats || {}) };
  stats.eggsMined = (stats.eggsMined || 0) + gained;
  const updated = db.updatePlayer(player.id, {
    eggs: (player.eggs || 0) + gained,
    eggsFraction,
    // Копилка «пока тебя не было»: сбор идёт и без игрока (корм из Crownville, автопилот),
    // окно «С возвращением» должно показать всё с прошлого захода, а не хвост (Дрон 06.11.2026).
    awayEggs: (player.awayEggs || 0) + gained,
    lastCollectedAt: now,
    stats,
    ...(feedLeft ? { feed: feedLeft } : {}),
  });
  return { player: updated, gained };
}

// Олег 19.10.2026: с этого момента Legend тоже едят (см. feed.js).
const LEGEND_FEED_FROM = 1792433400; // 2026-10-19, момент деплоя

// Момент включения кормления (unix) из настройки feedStartAt; 0 = кормление выключено.
// Меняется живьём, без деплоя, как сезон.
function feedStartAt() {
  return Number(db.getSetting('feedStartAt', 0)) || 0;
}

// Реальная добыча по каждому василиску (яйца/час после всех срезов) и отдельно Гидра.
// Сумма равна прежнему perHour из collectEggs. from/to нужны для буста новичка.
function eggUnits(player, from, to) {
  const season = seasonMult(player);
  const units = [];
  if (hasCompletedHydra(player)) {
    // Гидра 10: фикс-ставка + обычный фарм василисков ниже Legend I; Legend несут 0.
    for (const b of player.basilisks || []) {
      if (b.stage < HYDRA_FEED_STAGE) units.push({ stage: b.stage, rate: eggsPerHour(b.stage) * season });
    }
    return { units, hydraRate: hydraEggsPerHour(player) * season };
  }
  // Буст новичка ×10 — всем василискам: с 19.10.2026 Legend тоже едят (Олег: «буст оставить,
  // Леги кормить»), так что буст оплачивается кормом. Недостроенная Гидра не ест и не бустится.
  const base = nonHydraFarmMult() * season;
  const mult = base * newbieBoostMult(player, from, to);
  for (const b of player.basilisks || []) units.push({ stage: b.stage, rate: eggsPerHour(b.stage) * mult, base: eggsPerHour(b.stage) * base });
  return { units, hydraRate: hydraEggsPerHour(player) * base };
}

// Сводка для окна корма: запас, полный рацион в час и на сколько часов хватит.
export function feedStatus(player) {
  const now = Math.floor(Date.now() / 1000);
  const startAt = feedStartAt();
  const { units } = eggUnits(player, now, now);
  const need = fullNeedPerHour(units);
  const stock = {};
  for (const k of FEED_KINDS) { stock[k] = Math.floor((player.feed && player.feed[k]) || 0); need[k] = +need[k].toFixed(2); }
  const hour = allocateFeed(units, player.feed, 1);
  // Льгота маленьких ферм действует только до FEED_ALL_FROM, дальше кормят все.
  const exempt = hour.eaters > 0 && now < FEED_ALL_FROM && isSmallFarm(units);
  // Каких ресурсов не хватает даже на час полного рациона (подсказка в окне корма).
  const missing = exempt ? [] : FEED_KINDS.filter((k) => need[k] > 0 && stock[k] < need[k]);
  return {
    active: !!startAt && now >= startAt,
    startAt,
    stock,
    needPerHour: need,
    needPerDay: { food: Math.ceil(need.food * 24), wood: Math.ceil(need.wood * 24), ore: Math.ceil(need.ore * 24) },
    eaters: hour.eaters,
    fedNow: exempt ? hour.eaters : hour.fedUnits,
    eggsPerHourFed: +(hour.freeRate + hour.fedRate + (exempt ? hour.hungryRate : 0)).toFixed(2),
    eggsPerHourLost: exempt ? 0 : +hour.hungryRate.toFixed(2),
    exempt,
    freeLimitPerDay: FEED_FREE_PER_DAY,
    missing,
  };
}

export function productionPerHour(player) {
  // Кормление идёт: показываем то, что реально начисляется (голодные василиски несут 0),
  // иначе в кабинете и рейтинге висит старая добыча, хотя яйца уже не капают (Дрон 07.10.2026).
  const now = Math.floor(Date.now() / 1000);
  const startAt = feedStartAt();
  if (startAt && now >= startAt) {
    const { units, hydraRate } = eggUnits(player, now, now);
    if (now >= FEED_ALL_FROM || !isSmallFarm(units)) {
      const a = allocateFeed(units, player.feed, 1);
      return hydraRate + a.freeRate + a.fedRate;
    }
  }
  let perHour;
  if (hasCompletedHydra(player)) {
    // Completed Hydra: fixed rate + normal farm from bag basilisks below Legend I (Oleg 2026-08-09).
    perHour = hydraEggsPerHour(player) + subLegendBagEggsPerHour(player);
  } else {
    perHour = 0;
    for (const b of player.basilisks || []) perHour += eggsPerHour(b.stage);
    perHour += hydraEggsPerHour(player); // leveling legendary (III..IX) lays eggs too
    perHour *= nonHydraFarmMult(); // no completed Hydra → -50% (и ещё ×0.1 после конца ивента)
    const nb = newbieBoost(player);
    if (nb) perHour *= nb.mult; // буст новичков на 30 дней: ×10 (окно 15.09–15.10), ×2 с 16.10 (Oleg 2026-11-10)
  }
  return perHour * seasonMult(player); // сезон Crownville: весна 25% / лето 50% / осень 100%; зима — только Гидра 10 ×0.5 (Oleg 2026-09-20)
}

// Craft a fresh Common (stage 1) from raw eggs. Cost grows with global C.
// Each crafted common bumps C and grants craft quota.
export function craftCommon(player, count = 1) {
  const C = db.counterC();
  const unitCost = commonEggCost(C);

  // Nest cap: cannot hold more basilisks than nest capacity. Merge or expand
  // nests to free room. Clamp the requested count to free slots.
  const free = nestsFree(player);
  if (free <= 0) {
    return { error: 'no_free_nests', capacity: nestCapacity(player), used: nestsUsed(player) };
  }
  count = Math.min(count, free);

  const totalCost = unitCost * count;
  if ((player.eggs || 0) < totalCost) {
    return { error: 'not_enough_eggs', need: totalCost, have: player.eggs || 0, unitCost };
  }

  const now = Math.floor(Date.now() / 1000);
  let nextId = player.nextInstanceId || 1;
  const basilisks = [...(player.basilisks || [])];
  for (let i = 0; i < count; i++) {
    basilisks.push({ instanceId: nextId++, stage: 1, createdAt: now });
  }

  const stats = { ...(player.stats || {}) };
  stats.craftedTotal = (stats.craftedTotal || 0) + count;
  stats.maxStageReached = Math.max(stats.maxStageReached || 0, 1);

  const updated = db.updatePlayer(player.id, {
    eggs: player.eggs - totalCost,
    basilisks,
    nextInstanceId: nextId,
    craftedCommons: (player.craftedCommons || 0) + count,
    // Craft quota: crafting consumes eggs, which unlocks the right to
    // withdraw/list an equivalent amount of eggs (deck: ~1:1).
    craftQuota: +((player.craftQuota || 0) + totalCost * MARKET.quotaRatio).toFixed(0),
    stats,
  });
  const newC = db.incCounterC(count);
  return { player: updated, crafted: count, unitCost, totalCost, counterC: newC };
}

// 📌 Закрепление (PIN, Дрон 12.12.2026: «закрепить Adult 1 и 2, чтобы не соединялись,
// как Adult 3»). Adult III робот-автопилот не соединяет и так; закрепить можно всё,
// что он ещё сливает сам — стадии ниже Adult III. Закреплённый василиск (флаг `pin`
// на экземпляре) не соединяется НИКЕМ: ни автопилотом, ни «Слить всё», ни вручную.
// На доход и гнёзда не влияет. Открепляет сам игрок.
export const PIN_MAX_STAGE = ADULT_TOP_STAGE; // закрепить можно стадию строго ниже (Adult I/II и ниже)
export const isPinned = (b) => !!b.pin;

// Merge `ratio` same-stage basilisks into one of the next stage. Ratio is FIXED
// at 2->1 (CRAFT_RATIO_INC=0). instanceIds: the units to consume. Stages at or above
// MERGE_TOP_STAGE (Legend I and up) no longer merge upward (Oleg 30.11.2026: max Лега 1).
export function mergeUp(player, instanceIds) {
  const C = db.counterC();
  const ratio = craftRatio(C);
  if (!Array.isArray(instanceIds) || instanceIds.length !== ratio) {
    return { error: 'wrong_count', ratio };
  }

  const idSet = new Set(instanceIds);
  const chosen = (player.basilisks || []).filter(b => idSet.has(b.instanceId));
  if (chosen.length !== ratio) return { error: 'not_found', ratio };

  const stage = chosen[0].stage;
  if (chosen.some(b => b.stage !== stage)) return { error: 'mixed_stage', ratio };
  if (chosen.some(isPinned)) return { error: 'pinned', stage };   // 📌 закреплённый не соединяется
  if (stage >= MERGE_TOP_STAGE) return { error: 'merge_cap', stage, maxStage: MERGE_TOP_STAGE };

  const now = Math.floor(Date.now() / 1000);
  let nextId = player.nextInstanceId || 1;
  const remaining = (player.basilisks || []).filter(b => !idSet.has(b.instanceId));
  const newStage = stage + 1;
  remaining.push({ instanceId: nextId++, stage: newStage, createdAt: now });

  const reachedPlatinum = stageToTier(newStage) === 3;
  const stats = { ...(player.stats || {}) };
  stats.maxStageReached = Math.max(stats.maxStageReached || 0, newStage);
  const updated = db.updatePlayer(player.id, {
    basilisks: remaining,
    nextInstanceId: nextId,
    stats,
    ...(reachedPlatinum ? { reachedPlatinumAt: player.reachedPlatinumAt || now } : {}),
  });
  return { player: updated, newStage, ratio, label: stageLabel(newStage), reachedPlatinum };
}

// 📌 Закрепить (pinned=true) или открепить одного василиска. Без изменений балансов:
// меняется только флаг у экземпляра. PIN: закреплённый не соединяется (см. isPinned).
export function pinBasilisk(player, instanceId, pinned) {
  const id = Number(instanceId);
  const basilisks = player.basilisks || [];
  const target = basilisks.find(b => b.instanceId === id);
  if (!target) return { error: 'not_found' };
  if (target.stage >= PIN_MAX_STAGE) return { error: 'not_pinnable', stage: target.stage, maxStage: PIN_MAX_STAGE };
  const next = basilisks.map(b => {
    if (b.instanceId !== id) return b;
    if (!pinned) { const { pin, ...rest } = b; return rest; }
    return { ...b, pin: 1 };
  });
  const updated = db.updatePlayer(player.id, { basilisks: next });
  return { player: updated, pinned: !!pinned, instanceId: id, stage: target.stage };
}

// Feed ONE max legendary (stage HYDRA_FEED_STAGE) into the player's legendary. It LEVELS UP:
// the first feed sets the base at level HYDRA_BASE_LEVEL (III = 3), each further feed +1 level,
// up to HYDRA_MAX_LEVEL (X = 10 = the Hydra). Lives in `player.hydra` (NOT in `player.basilisks`),
// so it produces no eggs and holds no nest slot; the consumed legendary is removed from
// `basilisks`, freeing its slot. At level X it is complete and can claim the top NFT.
export function feedHydra(player, legendInstanceId) {
  const id = Number(legendInstanceId);
  const hydra = player.hydra || null;
  const curLevel = hydra ? (hydra.level || HYDRA_BASE_LEVEL) : 0;
  if (hydra && curLevel >= HYDRA_MAX_LEVEL) return { error: 'hydra_complete' };

  // Feed rule (owner/Дмитрий 2026-07-12): START the Hydra with a Legendary III (the expensive apex,
  // = 4 merged Legend I) → that sets base level III; then GROW it by feeding only Legendary I (the
  // cheap base legendary), one per +1 level, up to X. This gates the build behind one Legend-III
  // entry cost (kills the "start with a cheap Legend I → instant Legend-III income" exploit) while
  // keeping levelling affordable. Legend I = stage TOP_STAGE-2 (10), Legend III = TOP_STAGE (12).
  const target = (player.basilisks || []).find(b => b.instanceId === id);
  if (!target) return { error: 'not_found' };
  const isFirst = curLevel === 0;
  if (isFirst && target.stage !== TOP_STAGE) return { error: 'need_legend3' };
  if (!isFirst && target.stage !== (TOP_STAGE - 2)) return { error: 'need_legend1' };

  const now = Math.floor(Date.now() / 1000);
  const remaining = (player.basilisks || []).filter(b => b.instanceId !== id);
  const level = hydra ? curLevel + 1 : HYDRA_BASE_LEVEL; // first feed = base level III
  const complete = level >= HYDRA_MAX_LEVEL;
  const newHydra = {
    level, complete,
    startedAt: (hydra && hydra.startedAt) || now,
    claimCode: (hydra && hydra.claimCode) || null,
    claimedAt: (hydra && hydra.claimedAt) || 0,
  };
  const updated = db.updatePlayer(player.id, { basilisks: remaining, hydra: newHydra });
  return { player: updated, hydra: newHydra, level, complete, maxLevel: HYDRA_MAX_LEVEL };
}

// Split a Legendary II/III basilisk BACK DOWN into its Legend I components — the
// exact inverse of mergeUp (Oleg 2026-08-09: "разделить Lega2/3 обратно на Lega1").
// Merge is 2->1, so a Lega II = 2 Lega I and a Lega III = 4 Lega I; the split
// returns precisely that many Legend I (stage HYDRA_FEED_STAGE). Legend I itself is
// the floor and anything below Legend tier is not part of this feature. The source
// unit's own nest slot is freed, then the resulting Legend I take its place — so we
// need enough free nests for the extra units (count - 1). Income-neutral: 2^(s-1)
// commons in == 2^(s-1) commons out, just re-expressed as Legend I.
export function splitBasilisk(player, instanceId) {
  const id = Number(instanceId);
  const ratio = craftRatio(db.counterC()); // 2 (frozen) — merge ratio = split factor
  const target = (player.basilisks || []).find(b => b.instanceId === id);
  if (!target) return { error: 'not_found' };

  // Splittable range (Oleg 2026-08-25 tightening):
  //  • Legendary II/III (stage 11,12): split back down to Legend I — everyone can,
  //    "только от Лега 2 и выше".
  //  • Legendary I (stage 10 = HYDRA_FEED_STAGE): split ONE level into 2× Adult III
  //    (stage 9) — ONLY players who already built a Hydra 10 (`hydraMaxed`). Others
  //    can't split a Legend I ("остальные разрезать не могут").
  //  • below Legend tier: not part of this feature.
  let destStage, parts;
  if (target.stage > HYDRA_FEED_STAGE && target.stage <= TOP_STAGE) {
    destStage = HYDRA_FEED_STAGE;                              // Legend II/III -> Legend I
    parts = Math.pow(ratio, target.stage - HYDRA_FEED_STAGE);  // Legend I that went in
  } else if (target.stage === HYDRA_FEED_STAGE) {
    if (!hydraMaxed(player)) return { error: 'not_splittable', stage: target.stage, needHydra: true };
    destStage = HYDRA_FEED_STAGE - 1;                          // Legend I -> Adult III (stage 9)
    parts = ratio;                                             // inverse of one merge (2->1)
  } else {
    return { error: 'not_splittable', stage: target.stage };
  }

  // Board room: the source slot is freed first, so we need (parts - 1) free nests.
  if (parts - 1 > nestsFree(player)) {
    return { error: 'no_free_nests', need: parts, free: nestsFree(player), capacity: nestCapacity(player) };
  }

  const now = Math.floor(Date.now() / 1000);
  let nextId = player.nextInstanceId || 1;
  const remaining = (player.basilisks || []).filter(b => b.instanceId !== id);
  for (let i = 0; i < parts; i++) remaining.push({ instanceId: nextId++, stage: destStage, createdAt: now });
  const updated = db.updatePlayer(player.id, { basilisks: remaining, nextInstanceId: nextId });
  return { player: updated, parts, stage: destStage, label: stageLabel(destStage), fromStage: target.stage };
}

// Split an IN-PROGRESS Hydra (levels IV..IX) back into Legend I units — the inverse
// of feedHydra (Oleg 2026-08-09: "Гидра4-9"). A Hydra at level N consumed one
// Legendary III to reach the base level III (= 4 Legend I) plus one Legendary I per
// level above III, so it yields (N + 1) Legend I. A base-III Hydra and a completed
// Hydra (level X, which can claim the top NFT) are NOT splittable. The Hydra holds
// no nest slot, so all (N + 1) Legend I need free nests.
export function splitHydra(player) {
  const h = player.hydra || null;
  const level = h ? (h.level || 0) : 0;
  if (!h || !level) return { error: 'no_hydra' };
  if (h.complete || level >= HYDRA_MAX_LEVEL) return { error: 'hydra_complete' };
  if (level <= HYDRA_BASE_LEVEL) return { error: 'not_splittable', level }; // only IV..IX

  const parts = level + 1; // 4 (starting Legend III) + (level - 3) Legend I fed
  if (parts > nestsFree(player)) {
    return { error: 'no_free_nests', need: parts, free: nestsFree(player), capacity: nestCapacity(player) };
  }

  const now = Math.floor(Date.now() / 1000);
  let nextId = player.nextInstanceId || 1;
  const basilisks = [...(player.basilisks || [])];
  for (let i = 0; i < parts; i++) basilisks.push({ instanceId: nextId++, stage: HYDRA_FEED_STAGE, createdAt: now });
  const updated = db.updatePlayer(player.id, { basilisks, nextInstanceId: nextId, hydra: null });
  return { player: updated, parts, level, stage: HYDRA_FEED_STAGE, label: stageLabel(HYDRA_FEED_STAGE) };
}

// Merge EVERY ready stack in one shot, cascading bottom-up: 9 commons -> 3
// silvers -> 1 gold in a single call. Pure convenience over mergeUp (income-
// neutral, nests untouched). Powers both the free "Слить всё" button and the
// paid auto-merge. Returns how many merges happened + if Platinum was reached.
// `capStage` (default MERGE_TOP_STAGE = Legend I, Oleg 30.11.2026) is the highest
// stage a merge may PRODUCE: only stacks below it are merged, so the cascade stops
// once it reaches the cap. The paid autopilot passes ADULT_TOP_STAGE (Oleg 2026-08-25).
export function mergeAll(player, capStage = MERGE_TOP_STAGE) {
  const ratio = craftRatio(db.counterC());
  let merges = 0;
  let reachedPlatinum = false;
  // Bounded loop (each pass strictly reduces unit count) — never spins forever.
  for (let guard = 0; guard < 10000; guard++) {
    const counts = {};
    // 📌 Закреплённые не считаются и не выбираются — слияние их не трогает (иначе
    // mergeUp вернул бы 'pinned' и оборвал бы каскад для остальных).
    const loose = (player.basilisks || []).filter(b => !isPinned(b));
    for (const b of loose) counts[b.stage] = (counts[b.stage] || 0) + 1;
    // Lowest stage that can still merge — process low->high so results cascade up.
    const stage = Object.keys(counts)
      .map(Number)
      .filter(s => s < capStage && counts[s] >= ratio)
      .sort((a, b) => a - b)[0];
    if (stage == null) break;
    const ids = loose.filter(b => b.stage === stage).slice(0, ratio).map(b => b.instanceId);
    const r = mergeUp(player, ids);
    if (r.error) break;
    player = r.player;
    merges++;
    reachedPlatinum = reachedPlatinum || !!r.reachedPlatinum;
  }
  return { player, merges, reachedPlatinum };
}

// Whether a paid auto-merge subscription is currently active.
export function autoMergeActive(player) {
  return (player.autoMergeUntil || 0) > Math.floor(Date.now() / 1000);
}

// Full idle autopilot for paid subscribers (Oleg's ask): while active, the auto
// not only MERGES ready stacks but also CRAFTS fresh Commons from accumulated
// eggs into free nests — then merges (which frees slots) — repeating until eggs
// run below one craft or the board can no longer progress. End result: eggs the
// basilisks mined turn themselves into higher tiers hands-free.
//
// Note: this deliberately converts (nearly) all spare eggs into basilisks. If we
// later want to leave a sellable egg reserve for subscribers, gate the craft step
// on a configurable floor here.
// Oleg 2026-11-18: «когда включаешь робота, автоматически покупаются гнёзда» —
// the autopilot must NOT spend eggs on nest slots anymore (it drained big egg
// stacks into the steep 1.35× slot ramp). Nests are bought by hand only.
const AUTOPILOT_BUYS_NESTS = false;
export function autoProgress(player) {
  let crafted = 0, merges = 0, expanded = 0, reachedPlatinum = false;
  // The paid autopilot NEVER auto-assembles Legendaries anymore — it caps every
  // player's auto-merges at Adult III (Oleg 2026-08-25: "в авто мердже выше Адулт 3
  // не собираются, Василиск Лега 1 только вручную"). Legend I must be built by hand
  // via "Слить всё"/manual merge (both capped at Legend I = MERGE_TOP_STAGE, Oleg
  // 30.11.2026). Applies to all players, not just the post-Hydra ones (which was
  // the earlier 2026-08-21 rule).
  const capStage = ADULT_TOP_STAGE;
  // Each pass either spends eggs (craft) or reduces unit count (merge); both are
  // strictly bounded, so the guard just protects against unforeseen states.
  for (let guard = 0; guard < 100000; guard++) {
    let progressed = false;

    // 0) Expand nests EARLY while eggs are plentiful (Alex wedge 2026-07-03:
    //    a 2000-egg buyer had all eggs drained into 40-egg crafts before the
    //    expansion step ever ran, ending wedged: 6 unpaired singles, 0 free
    //    slots, 140 eggs < 600 slot cost). Buying the slot BEFORE crafting —
    //    but only with a 2-craft buffer on top of the slot price — keeps big
    //    egg purchases growing the board instead of painting it into a corner.
    if (AUTOPILOT_BUYS_NESTS && nestsFree(player) <= 1) {
      const slotCost = nestExpandCost(nestCapacity(player));
      const unitCost = commonEggCost(db.counterC());
      if (slotCost !== null && (player.eggs || 0) >= slotCost + unitCost * 2) {
        const r = expandNests(player);
        if (!r.error) { player = r.player; expanded++; progressed = true; }
      }
    }

    // 1) Fill free nests with fresh Commons while we can afford them.
    const free = nestsFree(player);
    if (free > 0) {
      const unitCost = commonEggCost(db.counterC());
      const affordable = unitCost > 0 ? Math.floor((player.eggs || 0) / unitCost) : 0;
      const n = Math.min(free, affordable);
      if (n > 0) {
        const r = craftCommon(player, n);
        if (!r.error) { player = r.player; crafted += r.crafted; progressed = true; }
      }
    }

    // 2) Cascade-merge every ready stack (frees slots for the next pass).
    const m = mergeAll(player, capStage);
    if (m.merges > 0) {
      player = m.player;
      merges += m.merges;
      reachedPlatinum = reachedPlatinum || m.reachedPlatinum;
      progressed = true;
    }

    // 3) Board full and nothing merges? Auto-buy the next nest slot once the
    //    eggs cover it (Pasha's ask 2026-07-03: a month-long subscriber away on
    //    a trip must not stall at the cap). Free-slots guard: expansion only
    //    helps when the board is actually the bottleneck — otherwise a craft
    //    quota/edge case could drain all eggs into slots.
    if (AUTOPILOT_BUYS_NESTS && !progressed && nestsFree(player) === 0) {
      const cost = nestExpandCost(nestCapacity(player));
      if (cost !== null && (player.eggs || 0) >= cost) {
        const r = expandNests(player);
        if (!r.error) { player = r.player; expanded++; progressed = true; }
      }
    }

    if (!progressed) break;
  }
  return { player, crafted, merges, expanded, reachedPlatinum };
}

// Buy one extra nest slot with eggs. Cost ramps with current capacity.
export function expandNests(player) {
  const cap = nestCapacity(player);
  const cost = nestExpandCost(cap);
  if (cost === null) return { error: 'nests_maxed', capacity: cap };
  if ((player.eggs || 0) < cost) {
    return { error: 'not_enough_eggs', need: cost, have: Math.floor(player.eggs || 0) };
  }
  const updated = db.updatePlayer(player.id, {
    eggs: player.eggs - cost,
    nests: cap + 1,
  });
  return { player: updated, capacity: cap + 1, cost, nextCost: nestExpandCost(cap + 1) };
}

// Snapshot of dynamic economy state for the client header.
export function economySnapshot() {
  const C = db.counterC();
  const st = getEventState();
  return {
    counterC: C,
    craftRatio: craftRatio(C),
    prodGrowthPerStage: EGG_PROD_GROWTH_PER_STAGE,
    baseProdPerHour: EGG_BASE_PROD_PER_HOUR,
    farmMult: NON_HYDRA_FARM_MULT, // no-Hydra farm halving (owner 2026-08-04) — codex shows the rate players actually get
    // Codex «на сейчас» (Oleg 2026-10-03): реальные множители без Гидры 10 (вкл. пост-ивентный ×0.1 и сезон)
    // и ставки владельцев Гидры 10 — чтобы справка показывала то, что игроки получают фактически.
    farmMultNow: nonHydraFarmMult(),
    newbieBoostMult: NEWBIE_BOOST_NOW.mult, // буст новичков (сейчас ×2) — отдельная строка в codex (Oleg 2026-11-10)
    seasonMultNoHydra: currentSeason() === 'winter' ? 1 : SEASON_MULT[currentSeason()],
    hydraPerHour: hydraFlatOn(Math.floor(Date.now() / 1000)) ? HYDRA_COMPLETE_EGGS_PER_HOUR : 0,
    hydraIncomeUntil: hydraIncomeUntil(),
    hydraFeedStage: HYDRA_FEED_STAGE,
    mergeTopStage: MERGE_TOP_STAGE, // выше этой стадии слияний нет (Лега 1 — максимум)
    pinMaxStage: PIN_MAX_STAGE,     // 📌 закрепить можно стадию ниже (Adult I/II и ниже); Adult III и выше робот не соединяет
    season: currentSeason(), // сезон Crownville: spring|summer|autumn|winter
    seasonMult: seasonMult(), // headline-множитель сезона (весна .25 / лето .5 / осень 1; зима — Гидра 10 ×0.5)
    seasonCut: seasonMult() < 1, // добыча урезана сезоном → красный баннер (зимой — только владельцам Гидры 10, см. winterHydraOnly)
    winterHydraOnly: currentSeason() === 'winter', // зимой срез добычи ТОЛЬКО у Гидры 10 → баннер гейтим по hydraBuilt>0 (Oleg 2026-09-20)
    seasonUpcoming: seasonUpcoming(), // анонс отложенного среза: {season,at,mult} или null → баннер «скоро весна» (Oleg 2026-09-20)
    winterMult: seasonMult(), // legacy-поле для старых клиентов (теперь = сезонный множитель)
    winter: false, // старый зимний баннер (гейтился по Гидре 10) заменён общим сезонным — выключен
    stepCount: STEP_COUNT,
    tierNames: TIER_NAMES,
    commonEggCost: commonEggCost(C),
    mintPricePerEgg: mintPricePerEgg(C),
    market: { floorPerEgg: marketFloorPerEgg(), feePct: MARKET.feePct, minLot: MARKET.minLot, quotaRatio: MARKET.quotaRatio, floorRises: false },
    basiliskMarket: { feePct: BASILISK_MARKET.feePct, eggMaxStage: BASILISK_MARKET.eggMaxStage },
    withdraw: { minTon: WITHDRAW.minTon, maxTon: WITHDRAW.maxTon, feePct: WITHDRAW.feePct, gasFee: WITHDRAW.gasFee, autoLimit: WITHDRAW.autoWithdrawLimit },
    // Вывод в CROWN (владелец 26.09.2026): те же правила, своя валюта и пороги.
    withdrawCrown: { minCrown: WITHDRAW_CROWN.minCrown, maxCrown: WITHDRAW_CROWN.maxCrown, feePct: WITHDRAW_CROWN.feePct, autoLimit: WITHDRAW_CROWN.autoWithdrawLimit },
    // TON-закат (Олег 2026-09-21): дедлайн авто-пересчёта оставшихся TON в CROWN + курс.
    tonSunsetAt: Number(db.getSetting('tonSunsetAt', 0)) || 0,
    crownRate: Number(db.getSetting('crownRate', 0)) || 0,
    sw1212: swState(),   // PKG-1212: {at, on, scalesMarket, eggAdsAutoCancel}
    starsMarket: { enabled: STARS_MARKET.enabled, tonPerStar: STARS_MARKET.tonPerStar },   // PAY-TON-STARS
    chatUrl: CHAT_URL,
    event: {
      phase: st.phase,
      startAt: st.startAt,
      endAt: st.endAt,
      seasonEndAt: st.seasonEndAt,
      hydraCutAt: st.hydraCutAt,
      hydraCut: st.hydraCut,
      serverNow: st.serverNow,
      finale: st.finale,
    },
  };
}

// Public view of a player's basilisks grouped by stage (for UI).
export function basiliskSummary(player) {
  const groups = {};
  for (const b of player.basilisks || []) {
    groups[b.stage] = groups[b.stage] || { stage: b.stage, tier: stageToTier(b.stage), level: stageToLevel(b.stage), label: stageLabel(b.stage), count: 0, ids: [], pinned: [] };
    groups[b.stage].count++;
    groups[b.stage].ids.push(b.instanceId);
    if (isPinned(b)) groups[b.stage].pinned.push(b.instanceId);   // 📌 какие из них закреплены
  }
  return Object.values(groups).sort((a, b) => a.stage - b.stage);
}
