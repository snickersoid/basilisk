// One-off: fully reset the GAME PROGRESS of the two founder accounts (owner <ADMIN_TG_ID> + Oleg
// <ADMIN_TG_ID>) in Basilisk to a fresh new-player state. Mirrors routes/admin.js reset-progress
// (keepReferralGraph, no balance wipe) but for ONLY these two ids, and ALSO clears the Hydra.
// Keeps: tons, stars, wallets, referral graph. Wipes: basilisks, eggs, hydra, stats, nests, tasks.
//
// Run: docker cp ... then `docker exec basilisk-server node scripts/reset-founders-2026-07-13.js`
// then `docker restart basilisk-server` so the app reloads the fresh state from DB.
import db from '../db.js';
import { ONBOARDING } from '../config.js';

const IDS = ['<ADMIN_TG_ID>', '<ADMIN_TG_ID>'];

async function main() {
  await db.init();
  const now = Math.floor(Date.now() / 1000);
  let done = 0;
  for (const id of IDS) {
    const p = db.getPlayer(id);
    if (!p) { console.log('skip (not found):', id); continue; }
    const basilisks = [];
    for (let i = 0; i < ONBOARDING.startBasilisks; i++) basilisks.push({ instanceId: i + 1, stage: 1, createdAt: now });
    const stats = { ...(p.stats || {}) };
    stats.eggsMined = 0; stats.craftedTotal = 0; stats.maxStageReached = 1;
    db.updatePlayer(id, {
      eggs: ONBOARDING.startEggs, eggsFraction: 0,
      basilisks, nextInstanceId: basilisks.length + 1,
      nests: ONBOARDING.startNests,
      craftQuota: 0, craftedCommons: 0,
      autoMergeUntil: 0, autoPilotPaused: false, autoPilotPausedAt: 0,
      lastCollectedAt: now, reachedPlatinumAt: 0,
      stats,
      tasksDone: [], taskChecks: {}, tasksDoneAt: {},
      hydra: null, // clear all Hydra progress
    });
    const after = db.getPlayer(id);
    console.log('reset', id, '=> eggs=' + after.eggs, 'basilisks=' + (after.basilisks || []).length, 'hydra=' + JSON.stringify(after.hydra), 'tonsKept=' + (after.tons || 0));
    done++;
  }
  console.log('DONE reset', done, 'founder accounts');
  await new Promise(r => setTimeout(r, 800));
  process.exit(0);
}
main().catch(e => { console.error('FATAL', e); process.exit(1); });
