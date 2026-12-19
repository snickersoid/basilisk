import { notifyPlayer } from './notify.js';
// Кампания «Steal a Goober» (владелец 02.11.2026): задания за CROWN на подписки/соцсети.
// Правила: один Telegram-id и один кошелёк на получателя, аккаунт старше 3 дней с василиском,
// не в бане, потолок кампании, награда блокируется на вывод 7 дней (gooberLocks).
import db from './db.js';
import { Address } from '@ton/core';

export const GOOBER_CAP = 10200;
export const GOOBER_LOCK_DAYS = 7;
export const GOOBER_MIN_AGE_DAYS = 3;
export const CROWNX_CAP = 9000;
export const isCrownx = t => !!t && t.campaign === 'crownx';
export const isGoober = t => !!t && (t.campaign === 'goober' || t.campaign === 'crownx');

export function normWallet(a) {
  const s = String(a || '').trim();
  if (!s) return '';
  try { return Address.parse(s).toRawString().toLowerCase(); } catch { return s.toLowerCase(); }
}

function reward(t) { return Number(t.rewardTons) || 0; }

// Занятые места (выполнено + ждёт проверки) и сколько CROWN уже обещано по кампании.
// Автоматические задания считаются по tasksDone игроков, ручные (manualProof) по заявкам.
export function gooberUsage(campaign = 'goober') {
  const tasks = db.listTasks().filter(t => isGoober(t) && (t.campaign || 'goober') === campaign);
  const used = {};
  for (const t of tasks) {
    used[t.id] = t.manualProof ? (t.proofs || []).filter(p => p.status === 'pending' || p.status === 'approved').length : 0;
  }
  for (const p of db.listPlayers()) {
    for (const id of p.tasksDone || []) {
      const t = db.data.partnerTasks[id];
      if (isGoober(t) && !t.manualProof && (t.campaign || 'goober') === campaign) used[id] = (used[id] || 0) + 1;
    }
  }
  let spent = 0;
  for (const t of tasks) spent += (used[t.id] || 0) * reward(t);
  const cap = campaign === 'crownx' ? (Number(db.getSetting('crownxCap', CROWNX_CAP)) || CROWNX_CAP) : (Number(db.getSetting('gooberCap', GOOBER_CAP)) || GOOBER_CAP);
  return { used, spent: +spent.toFixed(2), cap };
}

const MSG = {
  young: 'Нужен аккаунт старше 3 дней / Account must be 3+ days old',
  nobsk: 'Нужен хотя бы один василиск / You need at least 1 basilisk',
  banned: 'Недоступно для этого аккаунта / Not available for this account',
  nowallet: 'Сначала привяжите кошелёк в разделе кошелька / Link your wallet first',
  wallet: 'Этот кошелёк уже участвует в задании / This wallet already took part',
  walletchg: 'Кошелёк изменён после первого задания / Wallet changed since your first task',
  full: 'Места закончились / No spots left',
  cap: 'Лимит кампании исчерпан / Campaign limit reached',
};

// Проверка допуска игрока. Синхронная: вызывать прямо перед выдачей.
export function gooberGuard(player, task, opts = {}) {
  if (!player || player.banned || player.withdrawBlocked) return { ok: false, error: MSG.banned };
  const now = Math.floor(Date.now() / 1000);
  if (now - (player.createdAt || now) < GOOBER_MIN_AGE_DAYS * 86400) return { ok: false, error: MSG.young };
  const hasBsk = (player.basilisks || []).length > 0 || !!(player.hydra && player.hydra.level);
  if (!hasBsk) return { ok: false, error: MSG.nobsk };
  if (!player.walletAddress) return { ok: false, error: MSG.nowallet };
  const w = normWallet(player.walletAddress);
  if (player.gooberWallet && player.gooberWallet !== w) return { ok: false, error: MSG.walletchg };
  for (const o of db.listPlayers()) {
    if (String(o.id) !== String(player.id) && o.gooberWallet === w) return { ok: false, error: MSG.wallet };
  }
  if (opts.skipCapacity) return { ok: true, wallet: w };
  const u = gooberUsage(task.campaign || 'goober');
  if (task.seats && (u.used[task.id] || 0) >= task.seats) return { ok: false, error: MSG.full };
  if (u.spent + reward(task) > u.cap + 1e-9) return { ok: false, error: MSG.cap };
  return { ok: true, wallet: w };
}

// После выдачи: запомнить кошелёк, поставить блок на вывод, закрыть задание при заполнении.
export function gooberAfterGrant(player, task) {
  const now = Math.floor(Date.now() / 1000);
  const w = normWallet(player.walletAddress);
  const locks = [...(player.gooberLocks || []), { taskId: task.id, amt: reward(task), until: now + GOOBER_LOCK_DAYS * 86400 }];
  db.updatePlayer(player.id, { gooberWallet: w, gooberLocks: locks });
  const u = gooberUsage(task.campaign || 'goober');
  if (task.seats && (u.used[task.id] || 0) >= task.seats) {
    db.upsertTask(task.id, { ...db.data.partnerTasks[task.id], active: false, full: true });
  }
}

export function gooberLockedAmount(player) {
  return 0; // 02.11 решение владельца: награда сразу, без блока
  const now = Math.floor(Date.now() / 1000);
  return +(player.gooberLocks || []).filter(l => l.until > now).reduce((s, l) => s + (l.amt || 0), 0).toFixed(2);
}

// CROWN, который игрок может тратить/выводить (заблокированная награда кампании не считается).
export function gooberSpendable(player) {
  return +Math.max(0, (player.crown || 0) - gooberLockedAmount(player)).toFixed(2);
}

// Проверка участника Discord-сервера по нику (username). Возвращает { ok, id } или { ok:false, error }.
export async function discordMember(name) {
  const tok = process.env.DISCORD_GOOBER_TOKEN, gid = process.env.DISCORD_GOOBER_GUILD;
  const q = String(name || '').trim().replace(/^@/, '').toLowerCase();
  if (!tok || !gid) return { ok: false, error: 'verification_unavailable' };
  if (q.length < 2) return { ok: false, error: 'Укажите ник Discord / Enter your Discord username' };
  try {
    const r = await fetch(`https://discord.com/api/v10/guilds/${gid}/members/search?query=${encodeURIComponent(q)}&limit=10`, {
      headers: { Authorization: 'Bot ' + tok }, signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return { ok: false, error: 'verify_failed' };
    const arr = await r.json();
    const m = (arr || []).find(x => x.user && !x.user.bot && String(x.user.username).toLowerCase() === q);
    if (!m) return { ok: false, error: 'Вас нет на сервере Discord, вступите и укажите ник (username) / You are not on the Discord server: join and enter your username' };
    return { ok: true, id: String(m.user.id) };
  } catch { return { ok: false, error: 'verify_failed' }; }
}

// VK: ник/ссылка -> id пользователя -> groups.isMember. Возвращает { ok, id } или { ok:false, error }.
export async function vkMember(input) {
  const tok = process.env.VK_GOOBER_TOKEN, gid = process.env.VK_GOOBER_GROUP;
  if (!tok || !gid) return { ok: false, error: 'verification_unavailable' };
  let s = String(input || '').trim().replace(/^@/, '').replace(/^https?:\/\//i, '').replace(/^(m\.)?vk\.(com|ru)\//i, '').split(/[/?#]/)[0];
  if (!/^[A-Za-z0-9_.]{2,64}$/.test(s)) return { ok: false, error: 'Укажите ссылку или ник VK / Enter your VK link or username' };
  const call = async (m, q) => {
    const r = await fetch(`https://api.vk.com/method/${m}?${new URLSearchParams({ ...q, v: '5.199', access_token: tok })}`, { signal: AbortSignal.timeout(10000) });
    return r.json();
  };
  try {
    let uid;
    const idm = s.match(/^id(\d+)$/i);
    if (idm) uid = idm[1];
    else {
      const r = await call('utils.resolveScreenName', { screen_name: s });
      if (!r.response || r.response.type !== 'user') return { ok: false, error: 'Профиль VK не найден / VK profile not found' };
      uid = String(r.response.object_id);
    }
    const m = await call('groups.isMember', { group_id: gid, user_id: uid });
    if (m.error) return { ok: false, error: 'verify_failed' };
    if (Number(m.response) !== 1) return { ok: false, error: 'Вы не подписаны на сообщество VK / You are not subscribed to the VK community' };
    return { ok: true, id: uid };
  } catch { return { ok: false, error: 'verify_failed' }; }
}

// Автоодобрение (VK): те же действия, что в админском approve.
export function gooberAutoApprove(taskId, proofId) {
  const task = db.data.partnerTasks[taskId];
  const proofs = [...(task.proofs || [])];
  const i = proofs.findIndex(p => p.id === proofId);
  const proof = { ...proofs[i] }; const now = Math.floor(Date.now() / 1000);
  const doer = db.getPlayer(proof.playerId);
  const g = gooberGuard(doer, task, { skipCapacity: true });
  if (!g.ok) { proof.status = 'rejected'; proof.rejectReason = g.error; proofs[i] = proof; db.upsertTask(task.id, { ...task, proofs }); return g; }
  const amt = reward(task);
  proof.status = 'approved'; proof.decidedAt = now; proofs[i] = proof;
  db.upsertTask(task.id, { ...task, proofs });
  const fresh = db.updatePlayer(doer.id, { crown: +((doer.crown || 0) + amt).toFixed(2), tasksDone: [...(doer.tasksDone || []), task.id], tasksDoneAt: { ...(doer.tasksDoneAt || {}), [task.id]: now } });
  gooberAfterGrant(fresh, db.data.partnerTasks[task.id]);
  notifyPlayer(doer.id, `✅ Задание «${task.title}» выполнено: +${amt} CROWN. / Task done: +${amt} CROWN.`);
  return { ok: true };
}

// CROWN X (04.11.2026): подписка на @crowntoken_ton по списку подписчиков, который раз в ~20 мин
// собирает сервер 136 (только чтение сессией аккаунта CROWN) и кладёт в /app/crownx/followers.json.
import fs from 'fs';
const CX_FILE = process.env.CROWNX_FOLLOWERS || '/app/crownx/followers.json';
const CX_FRESH_SEC = 2 * 3600;
export function normXUser(raw) {
  const s = String(raw || '').trim().replace(/^https?:\/\/(www\.|mobile\.)?(x|twitter)\.com\//i, '').split(/[/?#]/)[0].replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(s) ? s.toLowerCase() : '';
}
// -> { state: 'found' | 'missing' | 'stale', ageSec }
export function crownxFollowing(user) {
  try {
    const d = JSON.parse(fs.readFileSync(CX_FILE, 'utf8'));
    const age = Math.floor(Date.now() / 1000) - (d.updatedAt || 0);
    if (age > CX_FRESH_SEC || !Array.isArray(d.handles)) return { state: 'stale', ageSec: age };
    return { state: d.handles.includes(user) ? 'found' : 'missing', ageSec: age };
  } catch { return { state: 'stale', ageSec: -1 }; }
}

// Автообработка ручных заявок (решение владельца 02.11): через 2 часа после подачи.
// Ник явно не существует (X/YouTube 404, TikTok statusCode 10221) -> отказ, иначе одобрение.
const AUTO_AFTER_SEC = 2 * 3600;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
async function profileExists(type, raw) {
  let s = String(raw || '').trim().replace(/^https?:\/\//i, '').split(/[?#]/)[0].replace(/\/+$/, '');
  s = s.split('/').pop().replace(/^@/, '');
  if (!/^[A-Za-z0-9_.-]{2,64}$/.test(s)) return false;
  try {
    if (type === 'goober_x') {
      const r = await fetch('https://x.com/' + encodeURIComponent(s), { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(12000) });
      return r.status === 404 ? false : true;
    }
    if (type === 'goober_youtube') {
      const url = /^UC[\w-]{22}$/.test(s) ? 'https://www.youtube.com/channel/' + s : 'https://www.youtube.com/@' + encodeURIComponent(s);
      const r = await fetch(url, { headers: { 'User-Agent': UA, Cookie: 'CONSENT=YES+1; SOCS=CAI' }, redirect: 'follow', signal: AbortSignal.timeout(12000) });
      return r.status === 404 ? false : true;
    }
    if (type === 'goober_tiktok') {
      const r = await fetch('https://www.tiktok.com/@' + encodeURIComponent(s), { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(12000) });
      const body = await r.text();
      return /"statusCode":10221/.test(body) || r.status === 404 ? false : true;
    }
  } catch { /* не удалось проверить: считаем существующим */ }
  return true;
}

let autoRunning = false;
export async function gooberAutoTick() {
  if (autoRunning) return;
  autoRunning = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    for (const t0 of db.listTasks().filter(x => isCrownx(x) && x.manualProof)) {
      for (const p0 of (t0.proofs || [])) {
        if (p0.status !== 'pending') continue;
        const c = crownxFollowing(normXUser(p0.username));
        const task = db.data.partnerTasks[t0.id];
        const cur = (task.proofs || []).find(p => p.id === p0.id);
        if (!cur || cur.status !== 'pending') continue;
        if (c.state === 'found') {
          const r = gooberAutoApprove(task.id, cur.id);
          if (!r.ok) notifyPlayer(cur.playerId, `❌ «${task.title}»: ${r.error}`);
          console.log(`[crownx-auto] ${cur.playerId} ${cur.username}: ${r.ok ? 'approved' : 'rejected'}`);
        } else if (c.state === 'missing' && now - (cur.createdAt || now) > 24 * 3600) {
          const proofs = (task.proofs || []).map(p => p.id === cur.id ? { ...p, status: 'rejected', decidedAt: now, rejectReason: 'подписка не найдена' } : p);
          db.upsertTask(task.id, { ...task, proofs, ...(task.full ? { active: true, full: false } : {}) });
          notifyPlayer(cur.playerId, `❌ Задание «${task.title}»: подписка @${cur.username} на @crowntoken_ton не найдена. Подпишитесь и отправьте заново. / Follow of @${cur.username} not found. Follow @crowntoken_ton and resubmit.`);
        }
      }
    }
    for (const t0 of db.listTasks().filter(x => x.campaign === 'goober' && x.manualProof && x.type !== 'goober_vk')) {
      for (const p0 of (t0.proofs || [])) {
        if (p0.status !== 'pending' || now - (p0.createdAt || now) < AUTO_AFTER_SEC) continue;
        const exists = t0.type === 'goober_discord' ? true : await profileExists(t0.type, p0.username);
        const task = db.data.partnerTasks[t0.id];
        const cur = (task.proofs || []).find(p => p.id === p0.id);
        if (!cur || cur.status !== 'pending') continue;
        if (exists) {
          const r = gooberAutoApprove(task.id, cur.id);
          if (!r.ok) notifyPlayer(cur.playerId, `❌ «${task.title}»: ${r.error}`);
        } else {
          const proofs = (task.proofs || []).map(p => p.id === cur.id ? { ...p, status: 'rejected', decidedAt: now, rejectReason: 'ник не найден' } : p);
          db.upsertTask(task.id, { ...task, proofs, ...(task.full ? { active: true, full: false } : {}) });
          notifyPlayer(cur.playerId, `❌ Задание «${task.title}»: аккаунт «${cur.username}» не найден. Проверьте ник и отправьте заявку заново. / Account "${cur.username}" was not found. Check the username and resubmit.`);
        }
        console.log(`[goober-auto] ${task.id} ${cur.playerId} ${cur.username}: ${exists ? 'approved' : 'rejected'}`);
      }
    }
  } catch (e) { console.warn('[goober-auto]', e?.message); }
  autoRunning = false;
}
setTimeout(() => { gooberAutoTick(); setInterval(gooberAutoTick, 5 * 60 * 1000).unref?.(); }, 45000).unref?.();
