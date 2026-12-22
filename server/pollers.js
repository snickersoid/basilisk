import db from './db.js';
import { coinsPatch } from './coins.js';   // COINS-2212
import { creditReferralFromTaskEarn } from './referral.js';   // TAXI-REF
import { pollDeposits } from './deposits.js';
import { getEventConfig } from './lifecycle.js';
import { snapshotRankingOnce } from './ranking.js';
import { collectEggs, autoProgress, autoMergeActive } from './economy.js';
import { isChatMember, retainChatId, isBotAdminOfChat } from './events.js';
import { contractSweep } from './routes/tasks.js';
import { retryStuckWithdrawals } from './auto-payout.js';
import { refreshCrownRate } from './routes/crownpay.js';
import { tonSunsetSweep } from './routes/farm.js';
import { sweepStaleBids } from './routes/market.js';
import { postGoldenMarketToChat } from './chat-feed.js';
import { hydraGoldenTick, goldenMarketStats } from './routes/golden.js';
import { subRecheckTick } from './sub-recheck.js';

const ORDER_TTL_SEC = Number(process.env.ORDER_TTL_SEC || 0); // 0 = no expiry

function expireOrders() {
  if (!ORDER_TTL_SEC) return;
  const now = Math.floor(Date.now() / 1000);
  for (const o of db.listActiveOrders()) {
    if (now - o.createdAt > ORDER_TTL_SEC) {
      db.updateOrder(o.id, { status: 'expired', expiredAt: now });
      const seller = db.getPlayer(o.sellerId);
      if (seller) db.updatePlayer(seller.id, {
        eggs: (seller.eggs || 0) + o.amount,
        craftQuota: (seller.craftQuota || 0) + o.amount,
      });
    }
  }
}

function eventLifecycle() {
  const cfg = getEventConfig();
  const now = Math.floor(Date.now() / 1000);
  let phase = cfg.phase;

  // prep -> live -> frozen, driven by configured timestamps.
  if (cfg.startAt && now >= cfg.startAt && phase === 'prep') phase = 'live';
  if (cfg.endAt && now >= cfg.endAt && (phase === 'live' || phase === 'prep')) phase = 'frozen';

  if (phase !== cfg.phase) {
    db.setSetting('event', { ...(db.getSetting('event', null) || {}), startAt: cfg.startAt, endAt: cfg.endAt, phase });
    console.log(`[lifecycle] phase -> ${phase}`);
  }

  // On (and after) freeze, make sure the final ranking snapshot exists. Runs
  // once thanks to the rewardsComputedAt guard inside snapshotRankingOnce.
  if (phase === 'frozen' || phase === 'rewards' || phase === 'closed') {
    snapshotRankingOnce();
  }
}

// Paid-autopilot server tick (Pasha's ask 2026-07-03): a subscriber away for
// weeks must keep progressing with the app CLOSED. Without this, /state was the
// only driver, so an absent player hit the 24h offline-production cap and the
// board froze at the nest limit. Collecting every few minutes both defeats the
// offline cap (paid perk) and lets autoProgress craft/merge/buy slots en route.
function autopilotTick() {
  for (const p of db.listPlayers()) {
    if (!autoMergeActive(p) || p.autoPilotPaused) continue;
    const { player } = collectEggs(p);
    const r = autoProgress(player);
    if (r.crafted || r.merges || r.expanded) {
      console.log(`[autopilot] ${player.id}: crafted=${r.crafted} merges=${r.merges} nests+${r.expanded}`);
    }
  }
}

// Daily retention payout (Oleg 2026-08-23: "отслеживай людей в канале … и
// выплачивай если они там остаются на каждые 00.00 часов каждого дня").
// For OWNER retention tasks (type:'retain', no adStatus), pay the reward EGGS to
// every ENROLLED player who is STILL a member of the channel, once per calendar
// day (~00:00). Enrollment = the player claimed the task once (id in tasksDone).
// The payout runs only for tasks we can REALLY verify — our bot is admin of a
// resolvable channel — otherwise membership is unreadable and nothing is paid.
// User-placed ads (adStatus) and TON-reward tasks are excluded on purpose: this
// moves EGGS only, never TON. The per-player/day guard (retainPaid[taskId]==dayNo)
// makes it restart-safe: even if the box was down at 00:00, it pays on next tick
// and never twice the same day (the /claim that enrolls also stamps today).
async function retentionTick() {
  const dayNo = Math.floor(Date.now() / 86400000);   // UTC day index = per-day guard
  const tasks = db.listTasks().filter(t =>
    t.active !== false && t.type === 'retain' && !t.adStatus &&
    (t.rewardCurrency || 'eggs') !== 'tons'
  );
  for (const task of tasks) {
    const chat = retainChatId(task);
    if (!chat) continue;                                 // unresolvable channel → can't verify
    if (!(await isBotAdminOfChat(chat))) continue;       // bot not admin → can't read membership
    const isScl = task.rewardCurrency === 'scales';   // ADS-SCALES: служебное удержание в золотых чешуйках
    const reward = Math.floor(Number(isScl ? (task.dailyRewardScales ?? task.rewardScales) : (task.dailyRewardEggs ?? task.rewardEggs)) || 0);
    if (reward <= 0) continue;
    for (const p of db.listPlayers()) {
      if (p.banned) continue;
      if (!(p.tasksDone || []).includes(task.id)) continue;   // only players who took the task
      if ((p.retainPaid || {})[task.id] === dayNo) continue;   // already paid today
      let member;
      try { member = await isChatMember(chat, p.id); }
      catch { continue; }                                     // transient API error → retry next tick
      if (!member) continue;                                  // left the channel → no reward today
      const fresh = db.getPlayer(p.id) || p;                  // re-read: loop is long, avoid stale write
      db.updatePlayer(p.id, {
        ...(isScl ? coinsPatch(fresh, reward) : { eggs: (fresh.eggs || 0) + reward }),
        retainPaid: { ...(fresh.retainPaid || {}), [task.id]: dayNo },
      });
      creditReferralFromTaskEarn(p.id, isScl ? reward / 100 : reward, isScl);   // TAXI-REF retain daily
      console.log(`[retain] +${reward} ${isScl ? 'scales' : 'eggs'} → ${p.id} stayed on ${chat} (task ${task.id}, day ${dayNo})`);
    }
  }
}

// Сводка рынка ЗОЛОТЫХ яиц в общий чат (Олег 13.12.2026: зелёные больше не показываем):
// график последних 60 сделок, цена покупки и продажи. 4 раза в сутки: слоты по 6 ч UTC
// (03/09/15/21 МСК); номер слота храним в настройке, чтобы рестарт/деплой не слал
// дубль. Только чтение рынка — балансы не трогает.
async function eggMarketChatTick() {
  const slotNo = Math.floor(Date.now() / (6 * 3600000));
  if (Number(db.getSetting('eggChartPostedSlot6h', 0)) === slotNo) return;
  const s = goldenMarketStats();
  if (s.prices.length < 2) return;
  db.setSetting('eggChartPostedSlot6h', slotNo);                // до отправки: сбой Telegram ≠ спам каждую минуту
  const ok = await postGoldenMarketToChat(s);
  console.log(`[golden-chart] 6h post ${ok ? 'sent' : 'FAILED'}: ask=${s.ask} bid=${s.bid} trades=${s.prices.length}`);
}

export function startPollers() {
  // Deposit detection — every 30s.
  setInterval(() => { pollDeposits().catch(e => console.error('[poll] deposits:', e.message)); }, 30000);
  // Order expiry + event lifecycle + contract-task deadlines — every 60s.
  // contractSweep: expire overdue doer reports & auto-approve reports the advertiser
  // let sit past 24h (moves only pre-escrowed internal balance — no wallet TON).
  setInterval(() => { try { expireOrders(); eventLifecycle(); contractSweep(); } catch (e) { console.error('[poll] maint:', e.message); } }, 60000);
  // Buy orders that sank below the floor at the live CROWN rate → cancel + refund escrow.
  setInterval(() => { try { sweepStaleBids(); } catch (e) { console.error('[poll] bid-floor:', e.message); } }, 60000);
  // Paid-autopilot idle progression — every 5 min.
  setInterval(() => { try { autopilotTick(); } catch (e) { console.error('[poll] autopilot:', e.message); } }, 300000);
  // Daily channel-retention payout — every 15 min (pays once/day after 00:00).
  setInterval(() => { retentionTick().catch(e => console.error('[poll] retention:', e.message)); }, 900000);
  // Добор зависших выплат: раз в 5 минут, со сверкой по блокчейну перед отправкой.
  setInterval(() => { retryStuckWithdrawals().catch(e => console.error('[poll] retry-payout:', e.message)); }, 300000);
  setTimeout(() => { retryStuckWithdrawals().catch(() => {}); }, 90000);
  // CROWN rate refresh — every 60s (+ once at boot) so market CROWN pricing stays
  // fresh for everyone, not only when a CrownPay-enabled user opens the app.
  refreshCrownRate().catch(() => {});
  setInterval(() => { refreshCrownRate().catch(e => console.error('[poll] crown-rate:', e.message)); }, 60000);
  // TON-закат: массовый пересчёт остатков TON → CROWN у ВСЕХ (не только заходящих) —
  // при старте (после подтяжки курса) и раз в 10 мин (ловит случайные поздние TON-зачисления).
  setTimeout(() => { try { tonSunsetSweep(); } catch (e) { console.error('[poll] ton-sunset:', e.message); } }, 15000);
  setInterval(() => { try { tonSunsetSweep(); } catch (e) { console.error('[poll] ton-sunset:', e.message); } }, 600000);
  // Сводка рынка яиц в чат — 4 раза в сутки (проверяем каждую минуту смену 6-ч слота).
  setInterval(() => { eggMarketChatTick().catch(e => console.error('[poll] egg-chart:', e.message)); }, 60000);
  // Золотые яйца от Гидр — раз в сутки (МСК), проверяем каждые 10 мин + при старте.
  setTimeout(() => { try { hydraGoldenTick(); } catch (e) { console.error('[poll] hydra-golden:', e.message); } }, 20000);
  setInterval(() => { try { hydraGoldenTick(); } catch (e) { console.error('[poll] hydra-golden:', e.message); } }, 600000);
  // 7-дневное удержание подписки: отписался раньше — награда списывается (каждые 3 часа).
  setTimeout(() => { subRecheckTick().catch(e => console.error('[poll] sub-recheck:', e.message)); }, 300000);
  setInterval(() => { subRecheckTick().catch(e => console.error('[poll] sub-recheck:', e.message)); }, 3 * 3600000);
  console.log('[pollers] started: deposits(30s), maintenance+contract(60s), autopilot(5m), retention(15m), crown-rate(60s)');
}
