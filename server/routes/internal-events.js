import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import { setCrownvilleStatus } from '../events.js';
import { HYDRA_FEED_STAGE, NESTS } from '../config.js';
import { notifyPlayer } from '../notify.js';
import { xferRecvMsg } from '../xfer-i18n.js';
import { postDepositToChat } from '../chat-feed.js';
import { collectEggs } from '../economy.js';

// Internal postback receiver: Crownville (and future trusted partners) push a
// player's main-game action snapshot here so Basilisk can verify tasks like
// "deposited in Crownville" / "townhall lvl 5" without polling.
//
// Auth: shared secret in `X-Event-Secret` (constant-time compare), mirroring
// the existing internal referral endpoint. HTTPS + strong secret is the gate.
export const internalEventsRouter = express.Router();

const SECRET = process.env.EVENT_BRIDGE_SECRET || process.env.EVENT_MINT_SECRET || process.env.INTERNAL_SECRET || '';

function authedSecret(req) {
  if (!SECRET) return false;
  const got = String(req.headers['x-event-secret'] || '');
  if (got.length !== SECRET.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(SECRET));
  } catch {
    return false;
  }
}

// Map a discrete event into a partial snapshot patch (for callers that prefer
// firing single events instead of a full snapshot).
function eventToStatus(event, value) {
  const v = Number(value || 0);
  switch (event) {
    case 'account':  return { exists: true };
    case 'deposit':  return { exists: true, depositTotalTon: v };
    case 'townhall': return { exists: true, townhallLevel: v };
    case 'battle':   return { exists: true, battlesTotal: v };
    case 'building': return { exists: true, buildingsCount: v };
    case 'purchase': return { exists: true, purchaseCount: v };
    default:         return null;
  }
}

// POST /api/internal/track
// Body: { userId, status: {...} }  — full/partial action snapshot (preferred)
//   or: { userId, event, value }   — single event
internalEventsRouter.post('/track', (req, res) => {
  if (!authedSecret(req)) return res.status(403).json({ error: 'forbidden' });

  const userId = String(req.body?.userId || '');
  if (!userId) return res.status(400).json({ error: 'userId_required' });

  let status = (req.body?.status && typeof req.body.status === 'object') ? req.body.status : null;
  if (!status && req.body?.event) status = eventToStatus(String(req.body.event), req.body.value);
  if (!status) return res.status(400).json({ error: 'status_or_event_required' });

  // Only persist if the Basilisk player already exists. Players who only play
  // Crownville have no Basilisk record yet; the pull fallback hydrates the
  // snapshot the moment they open the event and try to claim a task.
  const player = db.getPlayer(userId);
  if (!player) return res.json({ ok: true, stored: false });

  setCrownvilleStatus(userId, status, 'postback');
  res.json({ ok: true, stored: true });
});

// ── Cross-game account linking (Crownville → Basilisk receiver side) ──────────
// The player generates a one-time code in the Basilisk client (POST /api/link/code)
// and types it in Crownville → «Связать Basilisk». Crownville then calls this
// endpoint server-to-server to prove both accounts are the same person and to
// register the mapping we use to route fair-wheel egg drops.
//
// POST /api/internal/link/redeem  { code, crownvilleId }
internalEventsRouter.post('/link/redeem', (req, res) => {
  if (!authedSecret(req)) return res.status(403).json({ error: 'forbidden' });

  const code = String(req.body?.code || '').trim().toUpperCase();
  const crownvilleId = String(req.body?.crownvilleId || req.body?.crownId || req.body?.userId || '').trim();
  if (!code) return res.status(400).json({ error: 'code_required' });
  if (!crownvilleId) return res.status(400).json({ error: 'crownvilleId_required' });

  const now = Math.floor(Date.now() / 1000);
  const codes = db.getSetting('crownLinkCodes', {}) || {};
  const entry = codes[code];
  if (!entry || (entry.exp || 0) < now) return res.status(404).json({ error: 'code_invalid_or_expired' });

  const basiliskId = String(entry.basiliskId);
  // Consume the code so it can't be replayed.
  delete codes[code];
  db.setSetting('crownLinkCodes', codes);

  // Reverse map (basilisk → crown) read by GET /api/link/status.
  const rev = db.getSetting('crownLink', {}) || {};
  rev[basiliskId] = { crownvilleId, linkedAt: now };
  db.setSetting('crownLink', rev);

  // Forward map (crown → basilisk) used to route egg drops. Drop any prior
  // basilisk account this Crownville id was linked to (one-to-one).
  const fwd = db.getSetting('crownLinkByCrown', {}) || {};
  fwd[crownvilleId] = basiliskId;
  db.setSetting('crownLinkByCrown', fwd);

  console.log(`[crown-link] crownville ${crownvilleId} ↔ basilisk ${basiliskId}`);
  res.json({ ok: true, basiliskId });
});

// Resolve a drop's identifiers to a Basilisk player id. Crownville may address a
// drop by the linked crownvilleId (preferred) or directly by the shared Telegram
// id — both are supported so drops work with or without an explicit link.
function resolveBasiliskId(body) {
  const crownvilleId = String(body?.crownvilleId || body?.crownId || '').trim();
  if (crownvilleId) {
    const fwd = db.getSetting('crownLinkByCrown', {}) || {};
    if (fwd[crownvilleId]) return String(fwd[crownvilleId]);
  }
  // Telegram ids are shared across the ecosystem: a player's crownvilleId IS their
  // Telegram id, which is also their Basilisk id. So fall back to ANY raw id —
  // including crownvilleId itself — when no explicit link mapping exists. Without
  // the crownvilleId fallback, drops addressed only by crownvilleId for a player
  // who never ran the manual link flow were rejected (unlinked_or_missing_id) and
  // their eggs were lost. Accept the ecosystem's field-name variants too.
  const direct = String(
    body?.basiliskId || body?.userId || body?.tgId ||
    body?.telegramId || body?.telegram_id || body?.playerId ||
    body?.recipient || body?.to || crownvilleId || ''
  ).trim();
  return direct || null;
}

// ── Fair-wheel egg drop (Crownville → Basilisk) ──────────────────────────────
// Crownville's fair wheel drops eggs straight into the player's Basilisk farm.
// Idempotent by `dropId` so a retried postback never double-credits (real value).
//
// POST /api/internal/fair-eggs  { crownvilleId|userId, eggs, dropId? }
function handleEggDrop(req, res) {
  if (!authedSecret(req)) return res.status(403).json({ error: 'forbidden' });

  const eggs = Math.floor(Number(req.body?.eggs ?? req.body?.amount ?? req.body?.count ?? 0));
  if (!Number.isFinite(eggs) || eggs <= 0) return res.status(400).json({ error: 'bad_amount' });
  if (eggs > 1_000_000_000) return res.status(400).json({ error: 'amount_too_large' });

  const basiliskId = resolveBasiliskId(req.body);
  if (!basiliskId) return res.status(400).json({ error: 'unlinked_or_missing_id' });

  const dropId = String(req.body?.dropId || req.body?.id || req.body?.txId || req.body?.grantId || '').trim();

  // Anti-double-credit: skip if we've already processed this drop id.
  if (dropId) {
    const seen = db.getSetting('crownEggDrops', {}) || {};
    if (seen[dropId]) return res.json({ ok: true, credited: false, duplicate: true, basiliskId });
    seen[dropId] = Math.floor(Date.now() / 1000);
    // Keep the dedup map bounded — prune oldest once it grows large.
    const keys = Object.keys(seen);
    if (keys.length > 5000) {
      keys.sort((a, b) => seen[a] - seen[b]).slice(0, keys.length - 5000).forEach(k => delete seen[k]);
    }
    db.setSetting('crownEggDrops', seen);
  } else {
    console.warn(`[crown-eggs] drop for ${basiliskId} has no dropId — cannot dedupe`);
  }

  const player = db.getPlayer(basiliskId);
  // Crownville-only players have no Basilisk record yet. Don't drop their eggs —
  // HOLD them in `crownEggPending` so they land straight on the MAIN egg balance
  // the moment the player first opens Basilisk (flushed in db.createPlayer).
  // Owner/Oleg 2026-08-08: eggs from Crownville must always reach the main account.
  if (!player) {
    const pend = db.getSetting('crownEggPending', {}) || {};
    pend[basiliskId] = Math.floor(Number(pend[basiliskId] || 0)) + eggs;
    db.setSetting('crownEggPending', pend);
    console.log(`[crown-eggs] +${eggs} eggs HELD for unregistered basilisk ${basiliskId} (credits main balance on first load)`);
    return res.json({ ok: true, credited: false, held: true, basiliskId });
  }

  const stats = { ...(player.stats || {}) };
  stats.eggsFromCrownville = Number(stats.eggsFromCrownville || 0) + eggs;
  const updated = db.updatePlayer(basiliskId, {
    eggs: Math.floor(player.eggs || 0) + eggs,
    stats,
  });

  console.log(`[crown-eggs] +${eggs} eggs → basilisk ${basiliskId}${dropId ? ` (drop ${dropId})` : ''}`);
  res.json({ ok: true, credited: true, eggs, playerEggs: Math.floor(updated.eggs || 0), basiliskId });
}

internalEventsRouter.post('/fair-eggs', handleEggDrop);
internalEventsRouter.post('/eggs', handleEggDrop); // alias
// Ecosystem-convention aliases: the outbound Basilisk→Crownville route is named
// `grant-eggs` on Crownville's side, so their sender back to us may mirror that
// name / prefix. Answer all of them so an inbound path mismatch can't silently
// 404 (the exact failure mode that broke the outbound direction: /eggs vs
// /grant-eggs). All resolve to the same idempotent handler.
internalEventsRouter.post('/grant-eggs', handleEggDrop);
internalEventsRouter.post('/basilisk/grant-eggs', handleEggDrop);
internalEventsRouter.post('/basilisk/eggs', handleEggDrop);
internalEventsRouter.post('/basilisk/fair-eggs', handleEggDrop);

// ── Lega 1 return (Crownville → Basilisk) ────────────────────────────────────
// The RECEIVER side of the Lega 1 bridge — the reverse of the outbound sender in
// routes/xgame.js (`POST /api/xgame/transfer-basilisk`). A player pulls their
// Legend I basilisk ("Лега 1", stage HYDRA_FEED_STAGE) back OUT of Crownville's
// HydraNFT forge slot and it lands back in their Basilisk bag. The reward is
// ALWAYS the unit itself (a game asset) — NEVER TON. Crownville debits the unit
// on its side and calls this endpoint server-to-server (shared X-Event-Secret),
// mirroring how it grants us fair-wheel eggs.
//
// Two real-value guarantees, mirroring the egg receiver:
//   • Idempotent by `grantId` (setting `crownBasiliskReturns`) so a retried
//     postback can NEVER mint a second basilisk.
//   • Lossless against the nest cap: if the player's nests are full (or they
//     have no Basilisk record yet), the unit is HELD in `crownBasiliskPending`
//     and flushed into their bag the moment a slot frees (see
//     flushPendingBasilisks, called on every authenticated load). We never drop
//     a returned unit and never exceed the player's nest capacity.
const LEGA1_STAGE = HYDRA_FEED_STAGE; // stage 10 = Legend I ("Лега 1")

function recordBasiliskReturn(id, rec) {
  const all = db.getSetting('crownBasiliskReturns', {}) || {};
  all[id] = { ...(all[id] || {}), ...rec };
  const keys = Object.keys(all);
  if (keys.length > 5000) {
    keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, keys.length - 5000).forEach(k => delete all[k]);
  }
  db.setSetting('crownBasiliskReturns', all);
}

// Add `count` Lega 1 units to a player, up to free nest slots; HOLD the rest in
// `crownBasiliskPending` (also used when the player has no Basilisk record yet).
function grantOrHoldLega1(basiliskId, count) {
  const now = Math.floor(Date.now() / 1000);
  const player = db.getPlayer(basiliskId);
  if (!player) {
    const pend = db.getSetting('crownBasiliskPending', {}) || {};
    pend[basiliskId] = Math.floor(Number(pend[basiliskId] || 0)) + count;
    db.setSetting('crownBasiliskPending', pend);
    return { credited: 0, held: count, player: null };
  }
  const cap = Math.floor(Number(player.nests || NESTS.start));
  const free = Math.max(0, cap - (player.basilisks || []).length);
  const grant = Math.min(count, free);
  const hold = count - grant;
  let updated = player;
  if (grant > 0) {
    let nextId = player.nextInstanceId || 1;
    const basilisks = [...(player.basilisks || [])];
    for (let i = 0; i < grant; i++) basilisks.push({ instanceId: nextId++, stage: LEGA1_STAGE, createdAt: now });
    const stats = { ...(player.stats || {}) };
    stats.basilisksFromCrownville = Number(stats.basilisksFromCrownville || 0) + grant;
    updated = db.updatePlayer(basiliskId, { basilisks, nextInstanceId: nextId, stats });
  }
  if (hold > 0) {
    const pend = db.getSetting('crownBasiliskPending', {}) || {};
    pend[basiliskId] = Math.floor(Number(pend[basiliskId] || 0)) + hold;
    db.setSetting('crownBasiliskPending', pend);
  }
  return { credited: grant, held: hold, player: updated };
}

// Flush any Lega 1 units held for a player into their bag once a nest slot is
// free. Cheap no-op when nothing is pending (in-memory settings lookup). Called
// on every authenticated player load (middleware/telegram.js) so a returned unit
// lands as soon as the player makes room — no Crownville re-send needed.
export function flushPendingBasilisks(playerId) {
  const id = String(playerId);
  const pend = db.getSetting('crownBasiliskPending', {}) || {};
  const held = Math.floor(Number(pend[id] || 0));
  if (held <= 0) return 0;
  const player = db.getPlayer(id);
  if (!player) return 0;
  const cap = Math.floor(Number(player.nests || NESTS.start));
  const free = Math.max(0, cap - (player.basilisks || []).length);
  const grant = Math.min(held, free);
  if (grant <= 0) return 0;
  const now = Math.floor(Date.now() / 1000);
  let nextId = player.nextInstanceId || 1;
  const basilisks = [...(player.basilisks || [])];
  for (let i = 0; i < grant; i++) basilisks.push({ instanceId: nextId++, stage: LEGA1_STAGE, createdAt: now });
  const stats = { ...(player.stats || {}) };
  stats.basilisksFromCrownville = Number(stats.basilisksFromCrownville || 0) + grant;
  db.updatePlayer(id, { basilisks, nextInstanceId: nextId, stats });
  const rem = held - grant;
  if (rem > 0) pend[id] = rem; else delete pend[id];
  db.setSetting('crownBasiliskPending', pend);
  console.log(`[crown-basilisk] flushed ${grant} held Lega1 → basilisk ${id}${rem ? ` (${rem} still held, nests full)` : ''}`);
  return grant;
}

// POST /api/internal/return-basilisk-unit  { crownvilleId|userId|telegramId, grantId, count? }
function handleBasiliskReturn(req, res) {
  if (!authedSecret(req)) return res.status(403).json({ error: 'forbidden' });

  const basiliskId = resolveBasiliskId(req.body);
  if (!basiliskId) return res.status(400).json({ error: 'unlinked_or_missing_id' });

  // Only Lega 1 (stage HYDRA_FEED_STAGE) crosses this bridge. Accept an optional
  // batch count; the outbound sender sends one unit at a time, so default is 1.
  let count = Math.floor(Number(req.body?.count ?? req.body?.qty ?? req.body?.units ?? 1));
  if (!Number.isFinite(count) || count <= 0) count = 1;
  if (count > 100) return res.status(400).json({ error: 'count_too_large', max: 100 });

  const grantId = String(req.body?.grantId || req.body?.transferId || req.body?.id || req.body?.txId || req.body?.dropId || '').trim();

  // Anti-double-mint: skip if we've already processed this grant id.
  if (grantId) {
    const seen = db.getSetting('crownBasiliskReturns', {}) || {};
    if (seen[grantId]) return res.json({ ok: true, credited: false, duplicate: true, replay: true, basiliskId });
  } else {
    console.warn(`[crown-basilisk] return for ${basiliskId} has no grantId — cannot dedupe`);
  }

  const { credited, held, player } = grantOrHoldLega1(basiliskId, count);

  // Record only after we've taken ownership (credited and/or held) — both are
  // lossless outcomes, so the grant id is safe to mark seen and never replay.
  if (grantId) {
    recordBasiliskReturn(grantId, { basiliskId, stage: LEGA1_STAGE, count, credited, held, at: Math.floor(Date.now() / 1000) });
  }

  console.log(`[crown-basilisk] return ${count}× Lega1 → basilisk ${basiliskId} (credited ${credited}, held ${held})${grantId ? ` (grant ${grantId})` : ''}`);
  res.json({
    ok: true,
    credited: credited > 0,
    granted: credited,
    held,
    stage: LEGA1_STAGE,
    basiliskId,
    ...(player ? { playerBasilisks: (player.basilisks || []).length } : { registered: false }),
  });
}

// Canonical route + ecosystem-convention aliases so an inbound path mismatch can
// never silently 404 (the exact failure that once broke the outbound egg bridge).
// Crownville's OWN unit receiver is named grant-basilisk-unit / basilisk/grant-unit,
// so a sender back to us may mirror that naming — answer all variants.
internalEventsRouter.post('/return-basilisk-unit', handleBasiliskReturn);
internalEventsRouter.post('/return-basilisk', handleBasiliskReturn);

// ─── TON transfer bridge: Crownville → Basilisk (Oleg 2026-08-11) ───
// Приём внутреннего перевода TON. Тот же секрет (authedSecret), идемпотентно по transferId.
function handleXferCredit(req, res) {
  if (!authedSecret(req)) return res.status(403).json({ error: 'forbidden' });
  const b = req.body || {};
  const tgid = String(b.telegramId ?? b.userId ?? b.basiliskId ?? '').trim();
  const transferId = String(b.transferId ?? b.grantId ?? b.id ?? '').trim();
  const rawAmount = Number(b.amount) || 0; // net TON к зачислению (как прислал Crownville)
  if (!tgid || !transferId || !(rawAmount > 0)) return res.status(400).json({ ok: false, error: 'missing_fields' });
  // Олег (2026-08-27): переводы из Crownville всегда округляем ВВЕРХ (в пользу игрока),
  // до сотых TON. Прибавка всегда < 0.01 TON («чуть большую сторону»). Округляем через
  // toFixed(6) до Math.ceil, чтобы плавающая точка не задирала ровные суммы (напр. 1.1 → 1.1, не 1.11).
  const amount = Math.ceil(Number((rawAmount * 100).toFixed(6))) / 100; // 2.49975 → 2.5
  const seen = db.getSetting('xferTonIn', {}) || {};
  if (seen[transferId]) return res.json({ ok: true, replay: true, balance: seen[transferId].balance });
  // Олег (2026-09-21): перекидка TON Basilisk↔Crownville ОСТАНОВЛЕНА. Новые входящие переводы
  // отклоняем 400 — отправитель на стороне Crownville (зеркальная логика) трактует 400 как reject
  // и возвращает TON игроку. Уже завершённые (seen) переводы отдаём как replay выше — без даблов.
  const XFER_STOPPED = true;
  if (XFER_STOPPED) return res.status(400).json({ ok: false, error: 'transfers_disabled' });
  const player = db.getPlayer(tgid);
  if (!player) return res.status(404).json({ ok: false, error: 'player_not_found' });
  const newBal = +(((player.tons || 0) + amount)).toFixed(6);
  db.updatePlayer(tgid, { tons: newBal });
  seen[transferId] = { tgid, amount, rawAmount, at: Math.floor(Date.now() / 1000), balance: newBal };
  db.setSetting('xferTonIn', seen);
  console.log('[xfer-ton-in] +' + amount + ' TON (raw ' + rawAmount + ') for ' + tgid + ' -> ' + newBal + ' transfer=' + transferId);
  try { const lang = b.lang || (db.getPlayer(tgid) && db.getPlayer(tgid).languageCode); notifyPlayer(tgid, xferRecvMsg(lang, { net: amount, from: 'Crownville' })); } catch (_) {}
  // Олег (2026-08-25): перевод TON из Crownville так же попадает в публичную ленту
  // пополнений чата Basilisk, как и обычный депозит (владельца — под ником).
  try { postDepositToChat(player, amount, { note: 'перевод из Crownville' }); } catch (_) {}
  res.json({ ok: true, balance: newBal });
}
internalEventsRouter.post('/xfer-credit', handleXferCredit);

// ─── Корм: приём ресурсов из Crownville (Олег 06.10.2026) ───
// Crownville списал у игрока еду, дерево и руду и зовёт нас. Копим их в player.feed.
// Тот же секрет, идемпотентно по transferId (список последних переводов у игрока).
const FEED_KINDS = ['food', 'wood', 'ore'];
const FEED_IN_KEEP = 60;
function handleFeedCredit(req, res) {
  if (!authedSecret(req)) return res.status(403).json({ error: 'forbidden' });
  const b = req.body || {};
  const tgid = String(b.telegramId ?? b.userId ?? '').trim();
  const transferId = String(b.transferId ?? '').trim();
  const pack = {};
  let total = 0;
  for (const k of FEED_KINDS) {
    const n = Number(b[k] || 0);
    if (!Number.isFinite(n) || n < 0) return res.status(400).json({ ok: false, error: 'bad_amount' });
    pack[k] = Math.floor(n);
    total += pack[k];
  }
  if (!tgid || !transferId || !(total > 0)) return res.status(400).json({ ok: false, error: 'missing_fields' });
  let player = db.getPlayer(tgid);
  if (!player) return res.status(404).json({ ok: false, error: 'player_not_found' });
  const seen = Array.isArray(player.feedIn) ? player.feedIn : [];
  if (seen.includes(transferId)) return res.json({ ok: true, replay: true, feed: player.feed || {} });
  // Сначала закрыть прошедшее время старым запасом: иначе новый корм задним числом
  // съедается за голодные офлайн-часы и пропадает за минуты (Дрон 15.10.2026).
  player = collectEggs(player).player || db.getPlayer(tgid);
  const feed = { ...(player.feed || {}) };
  for (const k of FEED_KINDS) feed[k] = (Number(feed[k]) || 0) + pack[k];
  db.updatePlayer(tgid, { feed, feedIn: [...seen, transferId].slice(-FEED_IN_KEEP) });
  console.log('[feed-in] ' + tgid + ' +еда ' + pack.food + ' +дерево ' + pack.wood + ' +руда ' + pack.ore + ' transfer=' + transferId);
  res.json({ ok: true, feed });
}
internalEventsRouter.post('/feed-credit', handleFeedCredit);
internalEventsRouter.post('/basilisk/return-unit', handleBasiliskReturn);
internalEventsRouter.post('/basilisk/return', handleBasiliskReturn);
internalEventsRouter.post('/grant-basilisk-unit', handleBasiliskReturn);
internalEventsRouter.post('/basilisk/grant-unit', handleBasiliskReturn);
internalEventsRouter.post('/basilisk-unit', handleBasiliskReturn);
