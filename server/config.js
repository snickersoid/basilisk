// Basilisk event — economy & game configuration.
//
// All economic numbers are DRAFT and meant to be calibrated by the Stage-1
// simulation script (see roadmap Э1). They live here so the sim and the
// runtime read exactly the same knobs. Dynamic curves (craft ratio, common
// egg cost, game mint price) are functions of the GLOBAL counter `C` = total
// Common basilisks ever crafted, mirroring the "Money Mining / ДД" model.

// ---------------------------------------------------------------------------
// Tiers & crafting steps
// ---------------------------------------------------------------------------
// 4 tiers × 3 levels = 12 functional craft steps (s = 1..12).
// Tier: 0 Common, 1 Silver, 2 Gold, 3 Platinum. Level: 1..3 within a tier.
export const STEP_COUNT = 12;
export const TIER_NAMES = ['Baby', 'Teen', 'Adult', 'Legend'];
export const TIER_EMOJI = ['🥚', '🥈', '🥇', '💠'];
export const TOP_STAGE = STEP_COUNT; // Platinum III = apex

export function stageToTier(stage) {
  return Math.floor((stage - 1) / 3); // 0..3
}
export function stageToLevel(stage) {
  return ((stage - 1) % 3) + 1; // 1..3
}
export function stageLabel(stage) {
  const tier = stageToTier(stage);
  const level = stageToLevel(stage);
  const roman = ['I', 'II', 'III'][level - 1];
  return `${TIER_NAMES[tier]} ${roman}`;
}

// ---------------------------------------------------------------------------
// Egg emission (production)
// ---------------------------------------------------------------------------
// Common (stage 1) mines slowly; each tier-up multiplies a basilisk's output by
// EGG_PROD_GROWTH_PER_STAGE. Merge is 2->1 (CRAFT_RATIO_BASE), but growth is
// INTENTIONALLY > ratio (2.2 > 2) so a merge is income-POSITIVE, not neutral:
// 2 units producing X each become 1 unit producing 2.2X — that's +10% total
// output AND a freed slot. Rationale (Oleg/founder feedback 2026-07-02): with
// growth == ratio the only benefit of crafting/merging was saving slots, which
// felt pointless ("до крафта и после крафта добыча не меняется"). Rewarding each
// merge with +10% makes climbing tiers the core progression driver. Growth is now
// DECOUPLED from CRAFT_RATIO_BASE (they no longer need to be equal). Numbers stay
// readable: apex Legend III = (1/3)·2.2^11 ≈ 1948 eggs/h. Per-player emission is
// still bounded by the nest cap (NESTS).
// Base is throttled to 1/3 egg/h so the FREE path to high tiers takes real days
// (Oleg/Дрон 2026-07-01: ~15h to Adult felt too fast / devalued eggs) — buying
// eggs with TON stays the "pay to skip the wait" fast-track. Fractional accrual
// is carried (see collectEggs), so nothing is lost.
export const EGG_BASE_PROD_PER_HOUR = 1 / 3;   // Baby I ≈ 1 egg / 3h (throttled from 1/h)
export const EGG_PROD_GROWTH_PER_STAGE = 2.2;  // > ratio (2): each tier-up = +10% output (income-POSITIVE merges)
export const OFFLINE_PROD_CAP_HOURS = 24;      // cap accrual when player is away
// "Welcome back" offline-earnings popup only fires after a real absence — short
// gaps are just the 20s client poll / quick re-opens, no popup for those.
export const OFFLINE_REPORT_MIN_SEC = 600;     // 10 min away before we surface the popup

export function eggsPerHour(stage) {
  return EGG_BASE_PROD_PER_HOUR * Math.pow(EGG_PROD_GROWTH_PER_STAGE, stage - 1);
}

// ---------------------------------------------------------------------------
// Crafting — base costs and DYNAMIC growth with global counter C
// ---------------------------------------------------------------------------
// 1) Crafting a Common from raw eggs.
// Relaunch rebalance (Oleg 2026-07-02): a Legendary must be a real investment,
// NOT ~26 TON. Legend I = 2^9 = 512 Baby (2->1 across 9 steps). We target
// ~100 TON per Legend via the mint price, so the whole climb feels earned and
// free-farmers can't reach parity with payers "на шару". Eggs-per-Legend =
// 512 * COMMON_EGG_COST_BASE; at 40 that's 20,480 eggs, and 20,480 * 0.005 TON
// (MINT_PRICE_BASE_TON) ≈ 102 TON to buy the eggs for one Legendary from the
// game. The higher egg cost also stretches the FREE path ~1.6× (early game still
// snappy: 120 starter eggs = 3 Babies), so mining to Legend takes real days.
// Owner/Oleg pivot 2026-07-05 ("цена василиска 1-го уровня должна расти в яйцах
// от количества в системе"): the price to acquire a Baby (stage-1) basilisk now
// CLIMBS with the global counter C (total commons ever crafted) — the classic
// "DD / Money Mining" appreciating-asset curve. The game SHOP sells Babies for
// eggs at exactly this price (see routes/shop; the Farm craft uses it too, so
// the cost is consistent everywhere). Early basilisks were cheap → holders'
// basilisks appreciate as the population grows. Gentle curve: +~10% of base per
// SCALE commons; capped so it never runs away.
export const COMMON_EGG_COST_BASE = 40;
export const COMMON_EGG_COST_SCALE_C = 20000; // +100% of base per 20k commons crafted
export const COMMON_EGG_COST_MAX = 400;       // safety ceiling (eggs per Baby)

// Owner/Oleg 2026-08-09 ("зафиксируем 100 яиц за беби без повышения цен"): the
// BABY (first-tier / stage-1) craft price is FIXED at a flat 100 eggs and no
// longer climbs with the global counter C. The appreciating-asset curve is
// frozen at this price — buying/crafting a Baby always costs exactly 100 eggs.
export const COMMON_EGG_COST_FIXED = 100;
export function commonEggCost(_counterC) {
  return COMMON_EGG_COST_FIXED;
}

// 2) Tier-up craft ratio (N same-stage units -> 1 next-stage unit).
// FIXED at 2->1 (Catizen-style: intuitive, faster, no "waiting for a 3rd").
// Apex Platinum-III = 2^11 = 2048 commons-worth; numbers stay human-readable and
// eggs don't devalue. Ratio growth is DISABLED (INC=0). Rarity is controlled by
// the per-player nest cap (see NESTS), not by inflating the ratio. Kept BELOW
// EGG_PROD_GROWTH_PER_STAGE (2 < 2.2) on purpose so each 2->1 merge is a net
// +10% production gain (income-POSITIVE) — the reward for climbing tiers.
export const CRAFT_RATIO_BASE = 2;
export const CRAFT_RATIO_STEP_C = 100000000;  // ratio growth frozen; common-egg-cost growth is the throttle
export const CRAFT_RATIO_INC = 0;             // ...the ratio grows by 1
export const CRAFT_RATIO_MAX = 12;            // safety ceiling

export function craftRatio(counterC) {
  const steps = Math.floor(counterC / CRAFT_RATIO_STEP_C);
  return Math.min(CRAFT_RATIO_MAX, CRAFT_RATIO_BASE + steps * CRAFT_RATIO_INC);
}

// ---------------------------------------------------------------------------
// Game egg mint price (buying eggs FROM the game, alternative to P2P)
// ---------------------------------------------------------------------------
// Cheap at start (early buyers win), rises with C. TON per egg.
// Relaunch rebalance (Oleg 2026-07-02): base lifted 0.002 -> 0.005 so buying the
// eggs for one Legendary (512 Baby * 40 eggs = 20,480 eggs) costs ~100 TON at
// event start. Early buyers still win (price ramps with C from this base).
export const MINT_PRICE_BASE_TON = 0.005;
export const MINT_PRICE_SCALE_C = 20000;      // price doubles every SCALE commons
export const MINT_PRICE_MAX_TON = 0.08;

export function mintPricePerEgg(counterC) {
  const price = MINT_PRICE_BASE_TON * (1 + counterC / MINT_PRICE_SCALE_C);
  return Math.min(MINT_PRICE_MAX_TON, +price.toFixed(6));
}

// ---------------------------------------------------------------------------
// Market (pure P2P + quotas, no buyback by us)
// ---------------------------------------------------------------------------
export const MARKET = {
  // 10% market fee to the event treasury/game wallet (owner 2026-07-04). The
  // internal "buy eggs from the game" (mint) shop was removed the same day —
  // ALL egg trading now flows through P2P, and this fee is how the game earns.
  // Buyer pays the full TON; seller receives 90%; 10% goes to the game.
  feePct: 0.10,
  minLot: 2000,              // min eggs per listing/withdraw lot (Олег 18.10.2026: было 500)
  // Craft quota: to list N eggs you must have crafted (N / quotaRatio) eggs-worth
  // into basilisks. Owner/Oleg 2026-08-09 ("если хочу выставить 1000 яиц — крафт
  // на 2000"): quotaRatio 0.5 == you must craft 2× the amount you want to list.
  quotaRatio: 0.5,
  lifo: true,                // "last lot bought first" — sort createdAt DESC

  // --- Egg floor: free market ABOVE a hard minimum (owner 2026-07-05) ---
  // Economy pivot to the "DD Dragons / Money Mining" model: the EGG is a cheap,
  // stable soft-currency; the appreciating asset is the BASILISK (traded on its
  // own market, see BASILISK_MARKET). So the daily floor RATCHET is retired —
  // egg price is now market-driven, but can never fall below `floorMin` (owner:
  // "рыночные отношения, но падать не ниже 0.001"). Only NEW listings are gated.
  floorMin: 0.000002,        // EGGPRICE-1212 Олег 13.12.2026: было 0.00005; TON/egg — hard minimum (Oleg 2026-10-18: floor ×2 down, 0.0001→0.00005; 2026-10-01: floor ×2 down, 0.0002→0.0001; 2026-09-20: 0.0003→0.0002; was 0.0004/0.0005); price floats freely above
};

// Current market price floor for eggs (TON/egg). Static hard minimum — the daily
// ratchet was retired 2026-07-05 in favour of a free market above `floorMin`.
export function marketFloorPerEgg() {
  return MARKET.floorMin;
}

// ---------------------------------------------------------------------------
// Basilisk market (P2P trading of the BASILISKS themselves, priced in EGGS)
// ---------------------------------------------------------------------------
// Owner/Oleg pivot 2026-07-05 ("цена василиска должна расти в яйцах"): the
// appreciating asset is the basilisk, not the egg. Players list a basilisk for
// a price in EGGS; buyers pay eggs, sellers receive 90%, a 10% fee is taken in
// eggs (referral cashback comes OUT of that fee, remainder is removed from
// circulation — deflationary, supports egg value). A basilisk occupies a nest
// slot, so buying requires a free slot; listing escrows the basilisk (frees the
// seller's slot, stops its production until sold/cancelled).
// Basilisks can be sold for EGGS or for TON (owner/Oleg 2026-07-05: "дорогих
// василисков продавать за тоны"). The 10% fee is taken in the SAME currency as
// the sale; referral cashback comes out of that fee (eggs -> eggs, TON -> TON).
// In the "DD Dragons" reference the game made a fortune purely on this 10%.
// Egg vs TON split (owner/Oleg 2026-07-05, 2nd pass): selling EXPENSIVE basilisks
// for eggs creates a closed egg-only loop — players farm eggs, craft/buy high-tier
// basilisks, resell them for eggs with a markup, and NEVER bring TON in. That
// starves the economy of real money and tanks the egg price. Fix: only CHEAP
// basilisks (Baby+Teen, stage <= eggMaxStage) may be listed for EGGS; the valuable
// ones (Adult 🥇 + Legend 💠, stage > eggMaxStage) are TON-ONLY. This forces TON
// inflow at the top of the ladder and keeps money circulating (every resale pays
// the 10% fee again — "деньги на одном месте стоять не будут").
export const BASILISK_MARKET = {
  feePct: 0.10,              // 10% fee, in the sale currency (eggs or TON)
  currencies: ['eggs', 'ton'],
  eggMaxStage: 6,            // eggs allowed only up to Teen III; Adult+ = TON only
  minTon: 0.025,             // absolute floor for a TON-priced basilisk (Oleg 2026-10-01: ×2 down, was 0.05)
  floorMult: 0.5,            // basilisk anti-dump floor multiplier (Oleg 2026-10-01: «флор на василисков ×2» down)
  // Anti-gray-market price CEILING (owner/Oleg 2026-08-21: "запрет на выставление
  // ордеров с запредельно высокими ценами, цены среднерыночные чтоб были — серый
  // рынок давим"). Listings can't be priced astronomically: a fake sky-high ask is
  // how off-platform / OTC "gray" deals hide inside the order book. The cap keeps
  // every listing in a mid-market band = max(floor × listCapFloorMult, recent median
  // real sale × listCapMedianMult): a healthy room above the create-cost floor at
  // cold start, and up to 3× the recent median once a stage actually trades.
  listCapFloorMult: 10,      // cold-start ceiling = 10× the anti-dump floor
  listCapMedianMult: 3,      // once trading: ceiling = 3× recent median REAL sale
};

// May a basilisk of `stage` be listed for the given currency on P2P?
export function basiliskListCurrencyAllowed(stage, currency) {
  if (currency === 'ton') return true;         // TON always allowed
  return stage <= BASILISK_MARKET.eggMaxStage;  // eggs only for cheap tiers
}

// Minimum listing price (eggs) for a basilisk of `stage`. Anchored to the
// egg-equivalent it costs to CREATE that basilisk: 2^(stage-1) commons, each at
// the CURRENT Baby price `eggCost` (which climbs with C — see commonEggCost). So
// the anti-dump floor for basilisks RISES together with the shop price ("цена
// василиска в яйцах растёт"). Callers pass commonEggCost(counterC); defaults to
// base for contexts without the counter. The market finds the real price above.
export function basiliskEggFloor(stage, eggCost = COMMON_EGG_COST_BASE) {
  const commons = Math.pow(CRAFT_RATIO_BASE, stage - 1); // 2^(stage-1)
  return Math.max(1, Math.round(commons * eggCost * BASILISK_MARKET.floorMult));
}

// Minimum listing price in TON for a basilisk of `stage`. Anchored to its
// egg-floor valued at the minimum egg price (MARKET.floorMin), so the TON floor
// tracks the egg floor. Never below BASILISK_MARKET.minTon.
// EGGPRICE-1212: минимум Василисков считается от прежней цены яйца, чтобы не подешевел вместе с яйцами.
export const BASILISK_FLOOR_EGG_TON = 0.00005;
export function basiliskTonFloor(stage, eggCost = COMMON_EGG_COST_BASE) {
  // Priced off the UN-multiplied egg-equivalent × the (already halved) egg floor, so the
  // TON floor drops exactly ×2 too (not ×4 from halving both egg floor and floorMult).
  const commons = Math.pow(CRAFT_RATIO_BASE, stage - 1);
  const ton = Math.max(1, Math.round(commons * eggCost)) * BASILISK_FLOOR_EGG_TON;
  return +Math.max(BASILISK_MARKET.minTon, ton).toFixed(4);
}

// ---------------------------------------------------------------------------
// Golden shop — game-run PRIMARY sale of Adult-tier basilisks for TON
// ---------------------------------------------------------------------------
// Owner/Oleg 2026-07-05 ("сделай покупку золотых василисков... 10-15-20 тонн,
// кто не хочет фармить/ждать/покупать слот — просто зайдёт, закинет бабки и
// купит"): the GAME mints a golden (Adult 🥇) basilisk and sells it straight for
// TON. Prices are ROUND, all-in numbers (10 / 15 / 20 TON) so the offer reads
// clean and guarantees TON inflow — the price does NOT need to track the tiny
// egg-floor here (that made it ~5 TON, too cheap; Oleg wants a real money sink).
// The 10% commission is taken OUT of the round price: referral cashback comes
// from it, the rest is game revenue (treasuryTon). Every future resale on P2P
// pays the fee again, so money keeps circulating. Stages 7/8/9 = Adult I/II/III.
// Prices START round (10/15/20) and RISE with every golden sold (owner/Oleg
// 2026-07-05: "добавь механику роста, как в ДД"). Each game-sale of a golden
// bumps the price by `growthPerSale` of base, so early buyers win and the sink
// keeps getting more valuable (a bought golden also appreciates for its holder).
// Capped at `maxMult`× base. Price is kept in WHOLE TON so it always reads clean.
// 2026-07-11 (owner: "цена в магазине примерно на уровне рынка... нет цели заработать на
// магазине... если василисков нет на рынке, всегда купить по средней"): the golden shop tracked
// the live P2P market per stage (median of recent TON sales).
// 2026-07-12 (owner FINAL decision: "убирай магазин василисков вообще, только p2p торговля,
// чтобы мы ничего не продавали, только игроки торговали между собой"): the golden shop is
// DISABLED. The game sells NOTHING — all basilisk trade is player-to-player on the P2P market.
// The price-tracking machinery below (goldenMarketRef / currentGoldenPrice / marketMargin) is
// kept but dead while `enabled: false`; the /golden + /buy-golden routes short-circuit and the
// client hides the shop section (both gate on the `enabled` flag returned by /golden).
export const GOLDEN_SHOP = {
  enabled: false,
  feePct: 0.10,                    // 10% commission taken OUT of the all-in price (funds referral)
  prices: { 7: 10, 8: 15, 9: 20 }, // TON — COLD-START fallback only (until a stage has market data)
  growthPerSale: 0.01,             // (legacy, unused) old sold-growth rate
  maxMult: 4,                      // (legacy, unused) old cap
  marketMargin: 0.10,              // shop = market median × (1 - 0.10) = 10% BELOW P2P (cheaper)
  recalcSec: 1800,                 // recompute at most every 30 min (cached in settings)
  maxDrift: 0.15,                  // price moves at most ±15% per recompute (smooth, no jumps)
  saleWindowSec: 30 * 24 * 3600,   // consider P2P sales from the last 30 days
  minSales: 2,                     // >=2 recent sales -> track them; else keep base/last (ignore asks)
};
export const GOLDEN_STAGES = Object.keys(GOLDEN_SHOP.prices).map(Number);

// All-in TON price the game charges for a golden basilisk of `stage`, given how
// many goldens the shop has sold so far. Rounded to whole TON.
export function goldenPrice(stage, soldCount = 0) {
  const base = GOLDEN_SHOP.prices[stage];
  if (base == null) return null;
  const mult = Math.min(GOLDEN_SHOP.maxMult, 1 + Math.max(0, soldCount) * GOLDEN_SHOP.growthPerSale);
  return Math.max(base, Math.round(base * mult));
}

// ---------------------------------------------------------------------------
// Withdrawals (egg -> TON), mirrors Crownville safety model
// ---------------------------------------------------------------------------
// Owner 2026-07-05: min lowered 5 -> 0.1 TON so players can "прощупать" the
// payout (withdraw a little, confirm it lands, then invest more) — a common
// trust-building ask. A 5% withdrawal commission is taken from the amount (game
// revenue, tracked in treasuryTon); the player receives amount - fee - gas.
// Вывод в CROWN (владелец 26.09.2026). Пороги подобраны по курсу ~128 CROWN
// за 1 TON, чтобы правила совпадали с привычными TON-лимитами: минимум ~0.1 TON,
// автовыплата до ~4 TON, суточный потолок как раньше. Газ платит игра.
export const WITHDRAW_CROWN = {
  minCrown: 15,              // минимум на вывод
  maxCrown: 60000,
  feePct: 0.05,              // та же комиссия 5%, уходит в treasuryCrown
  gasTon: 0.06,              // сколько TON прикладываем к переводу жетонов
  cooldownSec: 60,
  autoWithdrawLimit: 4000,   // 21.10.2026 владелец: автоматом, пока сумма выводов игрока за сутки (с этой заявкой) не больше 4000 CROWN; дальше к админу
  dailyLimitPerUser: 25000,
};

export const WITHDRAW = {
  minTon: 0.1,               // min withdrawal, TON
  maxTon: 500,
  gasFee: 0.01,
  feePct: 0.05,              // 5% withdrawal commission (game revenue)
  cooldownSec: 60,
  autoWithdrawLimit: 5,     // строго меньше этого уходит автоматом, остальное к админу
  dailyLimitPerUser: 200,
};

// ---------------------------------------------------------------------------
// Nests — per-player capacity (THE emission throttle)
// ---------------------------------------------------------------------------
// Each basilisk (any stage) occupies one nest slot. A player can hold at most
// `nests` basilisks at once, so production is capped PER PLAYER independent of
// the population — this is what keeps Platinum rare in a stable, predictable
// way (unlike global-C curves, which are population-dependent and chaotic).
//
// Merging frees slots (ratio->1), so climbing is also how you make room.
// Expanding capacity costs eggs and the price ramps, so reaching the max is a
// real investment — whales who buy eggs with TON expand (and thus grind) faster.
// Catizen-style compact board: a SMALL slot count keeps everything on one
// screen and makes mining genuinely slow (the board is the production ceiling).
// 12 total slots mirrors Catizen; you must merge aggressively or pay to grind.
export const NESTS = {
  start: 6,
  max: 24,           // raised 12->24 (owner 2026-07-11): room to farm up to a Hydra (10 Legend III)
  costBase: 600,     // eggs to buy the 7th nest
  costGrowth: 1.35,  // steep ramp — each expansion a real investment
};

export function nestExpandCost(currentNests) {
  if (currentNests >= NESTS.max) return null; // maxed out
  const over = Math.max(0, currentNests - NESTS.start);
  return Math.round(NESTS.costBase * Math.pow(NESTS.costGrowth, over));
}

// ---------------------------------------------------------------------------
// Auto-merge — paid quality-of-life (Catizen "Авто")
// ---------------------------------------------------------------------------
// While active, the server auto-combines every ready stack on each sync, so the
// player never has to merge by hand. Оплата в CROWN (Олег 2026-10-16: TON-закат,
// всё в CROWN): цена в `ton` ниже — только БАЗА для пересчёта, игрок платит
// round(ton × crownRate) CROWN по живому курсу (см. farm.js). Telegram Stars —
// второй способ оплаты.
// Each plan can be bought with internal TON OR Telegram Stars (XTR). Stars
// amounts are whole numbers (Telegram requirement). Tune freely.
// Prices cut 2026-07-02 (founder feedback: 0.5 TON/day didn't pay off at current
// production). Cheaper daily entry + steeper bulk discount to make longer plans
// the obvious value (30d ≈ 0.1 TON/day).
export const AUTO_MERGE = {
  plans: [
    { days: 1, ton: 0.2, stars: 20 },
    { days: 7, ton: 1, stars: 100 },
    { days: 30, ton: 3, stars: 250 },
  ],
};

export function autoMergePlan(days) {
  return AUTO_MERGE.plans.find(p => p.days === Number(days)) || null;
}

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------
export const ONBOARDING = {
  startEggs: 120,            // free starter eggs
  startBasilisks: 2,         // free Common I basilisks
  startNests: NESTS.start,
};

// ---------------------------------------------------------------------------
// Event lifecycle (timestamps in seconds; 0 = not set / open-ended)
// ---------------------------------------------------------------------------
export const EVENT = {
  startAt: 0,
  endAt: 0,                  // craft/buy freeze at finale
  phase: 'prep',             // prep | live | frozen | rewards | nft | closed
};

// Public community chat — shown on the pre-reg splash and used as a "join chat"
// task. Players who arrive via a referral link land on the same splash (Basilisk
// hero + their own referral link + this chat link) until the launch countdown ends.
export const CHAT_URL = 'https://t.me/chatbasilisk';

// ---------------------------------------------------------------------------
// Hydra — post-apex endgame (etap 1). 10 max legendaries merge into one Hydra:
// it produces NO eggs and takes NO nest slot (stored in player.hydra, outside
// player.basilisks), and a completed Hydra can claim a top NFT (off-band claim
// code, like legendaries — see routes/hydra.js). No permanent bonus (owner
// decision); the payoff is the freed slots + the NFT itself.
// ---------------------------------------------------------------------------
// The legendary basilisk LEVELS UP by being fed Legend III units. A Legend III IS level 3;
// each fed legendary = +1 level. First feed sets the base at level III (3), 7 more feeds reach
// X (10). Levels III–IX show as "Легендарный <roman>"; level X (10) is the Гидра (top form → NFT).
export const HYDRA_BASE_LEVEL = 3;             // start level (a Legend III IS level 3)
export const HYDRA_MAX_LEVEL = 10;             // level X — the Hydra
export const HYDRA_BASE_STAGE = TOP_STAGE;     // Legend III (stage 12) — consumed to START, becomes "Легендарный III"
export const HYDRA_FEED_STAGE = TOP_STAGE - 2; // Legend I (stage 10) — each one fed = +1 level (7 → X)
export const HYDRA_POST_EDITION = 'none';      // reward after the NFT edition is exhausted — TBD

// Auto-merge (paid autopilot) cap for players who already finished the Hydra
// (reached Гидра ур.10 / complete). Oleg 2026-08-21: once a player has built a
// Hydra 10 they no longer need Legendaries auto-assembled — the autopilot must
// stop merging ABOVE Adult III (stage 9) and just farm eggs at the Adult tier.
// It only caps the AUTO path; manual "Слить всё"/merge go up to MERGE_TOP_STAGE.
export const ADULT_TOP_STAGE = 9;              // Adult III — cap for the post-Hydra autopilot

// Manual merge cap. Oleg 30.11.2026: «Гидр нет теперь, собирать Лега 2 / Лега 3 не
// нужно — максимум Лега 1». mergeUp and the free «Слить всё» may PRODUCE at most
// Legend I (stage 10): two Legend I no longer combine into a Legend II, a Legend II
// no longer becomes a Legend III. Legend II/III already owned stay on the farm (they
// can still be split back down or sold). The paid autopilot keeps its lower cap above.
export const MERGE_TOP_STAGE = HYDRA_FEED_STAGE; // 10 = Legend I (Лега 1)

// Did this player already reach the top Hydra (level X / complete)? Counts a
// current complete Hydra OR any archived (already-claimed) one — Oleg 2026-09-05:
// a claimed Hydra frees its slot but the account still counts as Hydra-maxed.
export function hydraMaxed(player) {
  const h = player && player.hydra;
  const archived = (player && player.hydraArchive && player.hydraArchive.length) || 0;
  return archived > 0 || (!!h && ((h.level || 0) >= HYDRA_MAX_LEVEL || !!h.complete));
}

// Bundle for the sim script & API exposure.
export const ECONOMY = {
  STEP_COUNT, EGG_BASE_PROD_PER_HOUR, EGG_PROD_GROWTH_PER_STAGE,
  COMMON_EGG_COST_BASE, COMMON_EGG_COST_SCALE_C, COMMON_EGG_COST_MAX,
  CRAFT_RATIO_BASE, CRAFT_RATIO_STEP_C, CRAFT_RATIO_INC, CRAFT_RATIO_MAX,
  MINT_PRICE_BASE_TON, MINT_PRICE_SCALE_C, MINT_PRICE_MAX_TON,
  NESTS, MARKET, BASILISK_MARKET, GOLDEN_SHOP, WITHDRAW, ONBOARDING,
};

// PAY-TON-STARS (Олег 20.11.2026): пополнение в TON. TON приходит на депозит-кошелёк
// с комментарием = telegramId, поллер сразу зачисляет CROWN по живому курсу пула
// (setting crownRate) минус комиссия feePct (покрывает проскальзывание при выкупе CROWN).
export const TON_TOPUP = { enabled: true, feePct: 0.03, minTon: 0.5 };
// Покупка лотов P2P-рынка яиц за Telegram Stars (Олег 20.11.2026). Новые яйца не
// печатаются: покупатель платит звёзды игре, яйца лота уходят ему, продавец получает
// CROWN как при обычной продаже (игра платит CROWN, звёзды остаются игре).
// Цена в звёздах = TON-цена лота / tonPerStar (лоты хранятся в TON, так цена сама
// следует за курсом CROWN). holdSec — лот закреплён за покупателем, пока он платит.
export const STARS_MARKET = { enabled: true, tonPerStar: 0.012, holdSec: 900 };

// ADS-SCALES (Олег 01.12.2026): «Рекламное такси» за золотые чешуйки (players.goldScales из «Дробилки»)
// и «Приведи рекламодателя»: сбор 10% сверху бюджета; 5% награды каждого оплаченного выполнения —
// пригласившему рекламодателя (90 дней с его первого объявления за чешуйки), остальное сгорает.
export const ADS_SCALES = {
  // PKG-1212: курса чешуек нет — цену за действие назначает рекламодатель; 10–10 000 — только технические рамки
  minReward: 10, maxReward: 100000,    // COINS-2212: монеток (0,01 CROWN) за действие = 0,1–1000 CROWN
  feePct: 0.10,              // сбор сверху бюджета (ceil на выполнение)
  refPct: 0.05,              // доля пригласившему от награды выполнения (из сбора)
  refDays: 90,               // срок доли с первого объявления рекламодателя за чешуйки
  excluded: ['<ADMIN_TG_ID>', '<ADMIN_TG_ID>'],   // эти рекламодатели в доле не участвуют
  notifySec: 6 * 3600,       // уведомление пригласившему не чаще раза в 6 ч
};
