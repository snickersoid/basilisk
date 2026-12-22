// 7-day subscription hold (Олег 2026-10-28: «отслеживать 7 дней, возврат и яиц и
// кроун, дать чёткую инструкцию, что на канале нужно находиться не менее 7 дней»).
// Every few hours re-check players who claimed a one-time subscription task
// (`subscribe` = owner channels, `join` = ad-taxi channel ads) within the last
// SUB_STAY_DAYS. Whoever LEFT the channel loses the reward: we take back up to what
// they still hold (balance never goes negative), the task stays in tasksDone so it
// can't be re-farmed, and for ad-taxi the recovered amount goes back to the advertiser.
// Only claims made AFTER this rule went live are checked (setting `subRecheckFrom`).
// Membership unknown (API error / bot not admin) → nothing happens.
// Moves only internal game balances (eggs / player.crown) — no wallet TON.
import db from './db.js';
import { chatMemberState, retainChatId, tokenOf } from './events.js';
import { notifyPlayer } from './notify.js';
import { isFundAd, adPatch } from './coins.js';   // COINS-2212
import { scalesOffState } from './scales-off.js';

export const SUB_STAY_DAYS = 7;
// CROWN rewards are withdrawable: their clawback + advertiser refund stays OFF until
// the owner confirms. Egg rewards are clawed back right away.
const SUB_RECHECK_CROWN = false;

export function isSubTask(t) {
  return t && (t.type === 'subscribe' || t.type === 'join');
}

function chatsOf(task) {
  if (task.type === 'subscribe') {
    return Array.isArray(task.chatIds) && task.chatIds.length ? task.chatIds : (task.chatId ? [task.chatId] : []);
  }
  const c = retainChatId(task);
  return c ? [c] : [];
}

let running = false;

export async function subRecheckTick() {
  if (running) return;
  running = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    let from = Number(db.getSetting('subRecheckFrom', 0)) || 0;
    if (!from) { from = now; db.setSetting('subRecheckFrom', now); }
    const since = Math.max(from, now - SUB_STAY_DAYS * 86400);
    const tasks = {};
    for (const t of db.listTasks()) if (isSubTask(t)) tasks[t.id] = t;
    let revoked = 0;
    for (const p of db.listPlayers()) {
      const at = p.tasksDoneAt || {};
      for (const taskId of p.tasksDone || []) {
        const task = tasks[taskId];
        if (!task || !(at[taskId] >= since)) continue;
        if ((p.subRevoked || {})[taskId]) continue;
        const isCrown = task.rewardCurrency === 'tons';
        const isScl = task.rewardCurrency === 'scales';   // ADS-SCALES: чешуйки как яйца — списываем сразу
        if (isCrown && !SUB_RECHECK_CROWN) continue;
        // COINS-2212: награда после отмены чешуек пришла в CROWN — на неё то же правило, что на CROWN (списание выключено)
        if (isScl && !SUB_RECHECK_CROWN && at[taskId] >= (Number(scalesOffState()?.at) || Infinity)) continue;
        const chats = chatsOf(task);
        if (!chats.length) continue;
        let left = false;
        for (const chat of chats) {
          const st = await chatMemberState(chat, p.id, tokenOf(task));
          await new Promise(r => setTimeout(r, 60));            // stay under Bot API limits
          if (st === false) { left = true; break; }
        }
        if (!left) continue;

        const fresh = db.getPlayer(p.id);
        if (!fresh || (fresh.subRevoked || {})[taskId]) continue;
        const reward = isCrown ? (Number(task.rewardTons) || 0) : isScl ? Math.floor(Number(task.rewardScales) || 0) : Math.floor(Number(task.rewardEggs) || 0);
        const have = isCrown ? Math.max(0, fresh.crown || 0) : isScl ? Math.max(0, Math.floor(fresh.goldScales || 0)) : Math.max(0, Math.floor(fresh.eggs || 0));
        const take = isCrown ? +Math.min(reward, have).toFixed(2) : Math.min(reward, have);
        db.updatePlayer(fresh.id, {
          ...(isCrown ? { crown: +((fresh.crown || 0) - take).toFixed(2) } : isScl ? { goldScales: Math.floor(fresh.goldScales || 0) - take } : { eggs: (fresh.eggs || 0) - take }),
          subRevoked: { ...(fresh.subRevoked || {}), [taskId]: { at: now, take } },
          ...(task.campaign === "goober" ? { gooberLocks: (fresh.gooberLocks || []).filter(l => l.taskId !== taskId) } : {}),
        });
        const cur = isCrown ? 'CROWN' : isScl ? 'золотых чешуек' : 'яиц';
        notifyPlayer(fresh.id, `⛔ Вы отписались от канала по заданию «${task.title}» раньше ${SUB_STAY_DAYS} дней — награда списана: −${take} ${cur}. Повторно выполнить это задание нельзя.`);
        // Ad-taxi: the recovered amount goes back to the advertiser.
        if (task.createdBy && take > 0) {
          const adv = db.getPlayer(task.createdBy);
          if (adv) {
            db.updatePlayer(adv.id, isScl ? adPatch(adv, take, isFundAd(task)) : isCrown   // COINS-2212
              ? { crown: +((adv.crown || 0) + take).toFixed(2) }
              : (task.promoFunded ? { promoEggs: (adv.promoEggs || 0) + take } : { eggs: (adv.eggs || 0) + take }));   // PROMO-EGGS
            notifyPlayer(adv.id, `↩️ Исполнитель отписался от канала по вашей рекламе «${task.title}» раньше ${SUB_STAY_DAYS} дней — вам возвращено ${take} ${cur}.`);
          }
        }
        revoked++;
        console.log(`[sub-recheck] ${fresh.id} left ${chats.join(',')} (task ${taskId}): -${take} ${isCrown ? 'CROWN' : 'eggs'}${task.createdBy ? ` -> advertiser ${task.createdBy}` : ''}`);
      }
    }
    if (revoked) console.log(`[sub-recheck] revoked ${revoked} rewards`);
  } finally {
    running = false;
  }
}
