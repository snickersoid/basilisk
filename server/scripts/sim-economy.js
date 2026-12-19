// LEGACY sim (pre-nests). Does NOT model the per-player nest cap, so it will
// under-report progression (shows ~0 Platinum). Kept only for reference of the
// old global-C-only dynamics. The authoritative balance check is now
// scripts/sim-calibrate.js (`npm run sim`). Run this one via `npm run sim:legacy`.

import {
  eggsPerHour, commonEggCost, craftRatio, mintPricePerEgg, ECONOMY,
} from '../config.js';

const DAYS = Number(process.env.SIM_DAYS || 30);
const POP = Number(process.env.SIM_POP || 2000);     // active players
const WHALE_PCT = 0.05;                                // share buying eggs from game
const HOURS = DAYS * 24;

// Global counter C is shared; we simulate per-day aggregate crafting.
let C = 0;

// Each player tracks eggs and a "wallet" of basilisk counts per stage 1..12.
function newPlayer(isWhale) {
  return { eggs: 120, stages: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, 0])), isWhale, tonSpent: 0 };
}

const players = Array.from({ length: POP }, (_, i) => newPlayer(i < POP * WHALE_PCT));
// Free starter basilisks.
for (const p of players) p.stages[1] = 2;

function tryClimb(p) {
  // Greedy: merge as high as possible given current ratio.
  const ratio = craftRatio(C);
  for (let s = 11; s >= 1; s--) {
    while (p.stages[s] >= ratio) {
      p.stages[s] -= ratio;
      p.stages[s + 1] += 1;
    }
  }
}

for (let h = 0; h < HOURS; h++) {
  for (const p of players) {
    // Production.
    let prod = 0;
    for (let s = 1; s <= 12; s++) prod += p.stages[s] * eggsPerHour(s);
    p.eggs += prod;

    // Whales also buy eggs from the game each hour (budget-limited).
    if (p.isWhale && p.tonSpent < 50) {
      const price = mintPricePerEgg(C);
      const buy = 2000;
      p.eggs += buy;
      p.tonSpent += buy * price;
    }

    // Craft commons from eggs, then climb.
    const cost = commonEggCost(C);
    const canCraft = Math.floor(p.eggs / cost);
    if (canCraft > 0) {
      p.stages[1] += canCraft;
      p.eggs -= canCraft * cost;
      C += canCraft;
    }
    tryClimb(p);
  }
}

let platinum = 0, gold = 0, silver = 0;
for (const p of players) {
  for (let s = 10; s <= 12; s++) platinum += p.stages[s];
  for (let s = 7; s <= 9; s++) gold += p.stages[s];
  for (let s = 4; s <= 6; s++) silver += p.stages[s];
}

console.log('=== Basilisk economy sim ===');
console.log(`days=${DAYS} pop=${POP} whales=${Math.floor(POP * WHALE_PCT)}`);
console.log(`final C (commons crafted): ${C.toLocaleString()}`);
console.log(`final craft ratio: ${craftRatio(C)} | common cost: ${commonEggCost(C)} eggs | mint price: ${mintPricePerEgg(C)} TON/egg`);
console.log(`Platinum: ${platinum} | Gold: ${gold} | Silver: ${silver}`);
console.log('--- knobs ---');
console.log(JSON.stringify({
  CRAFT_RATIO_STEP_C: ECONOMY.CRAFT_RATIO_STEP_C,
  COMMON_EGG_COST_SCALE_C: ECONOMY.COMMON_EGG_COST_SCALE_C,
  MINT_PRICE_SCALE_C: ECONOMY.MINT_PRICE_SCALE_C,
}, null, 2));
console.log('Tune *_STEP_C / *_SCALE_C in config.js so Platinum ~= 10.');
