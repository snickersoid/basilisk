// Nest-aware economy simulation — imports the REAL config.js knobs, so this is
// the authoritative balance check for the nest design. Models:
//   - per-player nest cap (start 6 -> max 30), expansion paid in eggs
//   - production = sum of held basilisks' eggsPerHour (capped by nests)
//   - craft commons into FREE nests only
//   - greedy merge ratio->1 (frees slots)
//   - whales buy eggs from the game within a TON budget (so TON => faster nests)
//
// Targets: grinder reaches the highest tier they can in ~30 days; apex (Platinum
// III) stays a handful; whales clearly ahead of free grinders.
//
// Run: node scripts/sim-calibrate.js

import {
  eggsPerHour, commonEggCost, craftRatio, mintPricePerEgg,
  nestExpandCost, NESTS, STEP_COUNT, stageToTier,
} from '../config.js';

const DAYS = Number(process.env.SIM_DAYS || 30);
const POP = Number(process.env.SIM_POP || 2000);
const WHALE_PCT = 0.05;
const WHALE_TON = 50;             // TON budget per whale
const GRIND_HOURS_PER_DAY = 14;   // a grinder isn't online 24/7
const HOURS = DAYS * 24;

let C = 0;

function newP(isWhale) {
  return {
    eggs: 120, isWhale, tonSpent: 0,
    nests: NESTS.start,
    stages: Object.fromEntries(Array.from({ length: STEP_COUNT }, (_, i) => [i + 1, 0])),
    topStage: 1, platAt: -1,
  };
}
const used = (p) => Object.values(p.stages).reduce((a, b) => a + b, 0);

const players = Array.from({ length: POP }, (_, i) => newP(i < POP * WHALE_PCT));
for (const p of players) p.stages[1] = 2;

function climb(p) {
  const ratio = craftRatio(C);
  for (let s = STEP_COUNT - 1; s >= 1; s--) {
    while (p.stages[s] >= ratio) {
      p.stages[s] -= ratio; p.stages[s + 1] += 1;
      if (s + 1 > p.topStage) p.topStage = s + 1;
    }
  }
}

for (let h = 0; h < HOURS; h++) {
  for (const p of players) {
    // Production (offline-ish: grinders effectively active part of the day).
    let prod = 0;
    for (let s = 1; s <= STEP_COUNT; s++) prod += p.stages[s] * eggsPerHour(s);
    p.eggs += prod * (p.isWhale ? 1 : GRIND_HOURS_PER_DAY / 24);

    // Whales top up eggs from the game within budget (TON -> eggs -> nests).
    if (p.isWhale && p.tonSpent < WHALE_TON) {
      const price = mintPricePerEgg(C);
      const buy = 4000; p.eggs += buy; p.tonSpent += buy * price;
    }

    const cost = commonEggCost(C);
    // Rational player grows capacity when egg income outpaces free slots:
    // if they could craft more commons than they have room for, buy a nest.
    let exp = nestExpandCost(p.nests);
    while (exp !== null && p.eggs >= exp &&
           Math.floor((p.eggs - exp) / cost) > Math.max(0, p.nests - used(p))) {
      p.eggs -= exp; p.nests += 1; exp = nestExpandCost(p.nests);
    }

    // Craft commons into free nests.
    const free = Math.max(0, p.nests - used(p));
    const make = Math.min(free, Math.floor(p.eggs / cost));
    if (make > 0) { p.stages[1] += make; p.eggs -= make * cost; C += make; }

    climb(p);
    if (p.platAt < 0 && stageToTier(p.topStage) === 3) p.platAt = h;
  }
}

let platinum = 0, gold = 0, silver = 0, apex = 0;
const gTop = [], wTop = [], gPlatDays = [], wReach = [];
for (const p of players) {
  for (let s = 1; s <= STEP_COUNT; s++) {
    const t = stageToTier(s);
    if (t === 3) platinum += p.stages[s];
    else if (t === 2) gold += p.stages[s];
    else if (t === 1) silver += p.stages[s];
  }
  apex += p.stages[STEP_COUNT];
  (p.isWhale ? wTop : gTop).push(p.topStage);
  if (!p.isWhale && p.platAt >= 0) gPlatDays.push(p.platAt / 24);
  if (p.isWhale && p.platAt >= 0) wReach.push(1);
}
const avg = (a) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length) : 0;
const tierName = ['Common', 'Silver', 'Gold', 'Platinum'];

console.log(`=== Basilisk nest-aware sim (${DAYS}d, pop ${POP}, ${Math.round(POP * WHALE_PCT)} whales) ===`);
console.log(`config: ratio ${craftRatio(0)}->1 (final ${craftRatio(C)}), prodGrowth, nests ${NESTS.start}->${NESTS.max}`);
console.log(`final C: ${C.toLocaleString()} | common cost: ${commonEggCost(C)} eggs | mint price: ${mintPricePerEgg(C)} TON/egg`);
console.log(`avg top tier — grinder: ${tierName[stageToTier(Math.round(avg(gTop)))]} (stage ${avg(gTop).toFixed(1)}) | whale: ${tierName[stageToTier(Math.round(avg(wTop)))]} (stage ${avg(wTop).toFixed(1)})`);
console.log(`grinders reaching Platinum: ${gPlatDays.length} (avg day ${gPlatDays.length ? avg(gPlatDays).toFixed(1) : '—'}) | whales: ${wReach.length}/${Math.round(POP * WHALE_PCT)}`);
console.log(`UNITS — Silver: ${silver} | Gold: ${gold} | Platinum: ${platinum} | apex (Plat-III): ${apex}`);
