import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import { HYDRA_BASE_LEVEL, HYDRA_MAX_LEVEL, HYDRA_BASE_STAGE, HYDRA_FEED_STAGE } from '../config.js';
import { feedHydra, splitHydra, collectEggs } from '../economy.js';
import { publicPlayer } from './farm.js';

const router = express.Router();

// PUBLIC ROLLOUT (owner 2026-07-12, after owner+Oleg live test passed: "выкатывай функционал
// гидры для всех желающих на всех игроков ... им не надо никаких гидро начислять"): open to
// EVERY player. Building a Hydra grants NO eggs and NO bonus by design — the only reward is the
// limited (BASILISK_HYDRA_CAP) top-NFT claim. Public by default; set BASILISK_HYDRA_PUBLIC=false
// to close it again. The old id allowlist stays as an extra always-on path (owner/Oleg etc.).
const HYDRA_ALLOW = new Set((process.env.BASILISK_HYDRA_ALLOW || '').split(',').map(s => s.trim()).filter(Boolean));
const HYDRA_PUBLIC = process.env.BASILISK_HYDRA_PUBLIC !== 'false';
function hydraOpen(telegramId) { return HYDRA_PUBLIC || HYDRA_ALLOW.has(String(telegramId)); }
// Edition cap = number of top-NFT prizes for reaching Гидра ур.10. Owner/Oleg 2026-08-15:
// добавить ещё 2 приза → ТОП 22 (было 20). Oleg 2026-08-23: тираж продлён до 36 (было 22).
// Oleg 2026-09-03: тираж БОЛЬШЕ НЕ ОГРАНИЧЕН — Гидру 10 (топ-NFT) можно сминтить сколько
// угодно ВСЕГО, но строго ПО ОДНОЙ на аккаунт (гарантируется тем, что у игрока может быть
// лишь одна гидра + идемпотентный claim ниже). cap<=0 => безлимит. Чтобы вернуть
// ограниченный тираж — задай BASILISK_HYDRA_CAP=<n>.
const HYDRA_EDITION_CAP = Math.max(0, parseInt(process.env.BASILISK_HYDRA_CAP || '0', 10));
const HYDRA_EDITION_UNLIMITED = HYDRA_EDITION_CAP <= 0;
// Oleg 2026-11-02: МАКСИМУМ Гидр 10 на человека (было 5; в тот же день подняли до 10 —
// гонка: первые 2 до 10 Гидр получают ТОП-карты). Начать новую Гидру нельзя, если на
// аккаунте уже собрано 10 (архив). Уже собранные сверх лимита не отбираются.
// Oleg 2026-11-02 (уточнение): для ВСЕХ максимум 5; до 10 идут только 2 лидера гонки
// (у обоих было по 8 на момент решения). Остальные с 5 больше собирать не могут.
export const HYDRA_MAX_PER_ACCOUNT = 5;
const HYDRA_RACE_MAX = 10;
const HYDRA_RACE_LEADERS = new Set(['5351850379', '7220299344']);
function hydraMaxFor(p) {
  return p && HYDRA_RACE_LEADERS.has(String(p.id)) ? HYDRA_RACE_MAX : HYDRA_MAX_PER_ACCOUNT;
}

function genClaimCode() {
  return 'HYD-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}
function claimedCount() {
  return (db.getSetting('hydraClaims', []) || []).length;
}
function playerHydra(p) {
  return (p && p.hydra) || { level: 0, complete: false, claimCode: null, claimedAt: 0 };
}
// How many finished Гидра-10 this account has built total: archived (claimed →
// slot freed for the next) + the current one if it's already complete (Oleg 2026-09-05).
function builtCount(p, h) {
  const archived = (p && p.hydraArchive && p.hydraArchive.length) || 0;
  return archived + ((h && (h.complete || (h.level || 0) >= HYDRA_MAX_LEVEL)) ? 1 : 0);
}
// Move a finished Hydra into the archive and clear the active slot so the player
// can start building the NEXT one. Returns the new archive length.
function archiveAndReset(player, finished, now) {
  const archive = [ ...((player && player.hydraArchive) || []) ];
  archive.push({ level: HYDRA_MAX_LEVEL, claimCode: finished.claimCode || null, claimedAt: finished.claimedAt || 0, at: now });
  db.updatePlayer(player.id, { hydra: null, hydraArchive: archive });
  return archive.length;
}

// Progress + edition state. level 0 = not started; III(3)…IX(9) = "Легендарный"; X(10) = Гидра.
router.get('/status', (req, res) => {
  const player = db.getPlayer(req.telegramId);
  const h = playerHydra(player);
  const claimed = claimedCount();
  const archive = (player && player.hydraArchive) || [];
  const built = builtCount(player, h);
  const lastClaimCode = archive.length ? (archive[archive.length - 1].claimCode || null) : (h.claimCode || null);
  // Edition deadline (unix seconds; 0 = open-ended). Stored as a live DB setting so
  // the owner can move it without a redeploy; env override wins if present. Drives the
  // community "Гидра 10" countdown banner (Oleg 2026-08-27).
  const deadline = Number(db.getSetting('hydraDeadline', 0)) || Number(process.env.BASILISK_HYDRA_DEADLINE || 0) || 0;
  res.json({
    enabled: hydraOpen(req.telegramId),
    level: h.level || 0,
    baseLevel: HYDRA_BASE_LEVEL,
    maxLevel: HYDRA_MAX_LEVEL,
    baseStage: HYDRA_BASE_STAGE,
    feedStage: HYDRA_FEED_STAGE,
    complete: !!h.complete,
    claimCode: h.claimCode || null,
    builtCount: built,          // finished Гидра-10 collected on this account (Oleg 2026-09-05)
    maxPerAccount: hydraMaxFor(player),
    // Сборка закрыта, но НЕдостроенную (level>0) не прячем: она несёт яйца, IV..IX можно разобрать (26.11.2026).
    maxReached: !(h.level > 0) && (craftClosed() || archive.length >= hydraMaxFor(player)),
    craftClosed: craftClosed(),
    lastClaimCode,              // code of the most recently claimed top-NFT
    edition: {
      cap: HYDRA_EDITION_CAP,
      unlimited: HYDRA_EDITION_UNLIMITED,
      claimed,
      left: HYDRA_EDITION_UNLIMITED ? null : Math.max(0, HYDRA_EDITION_CAP - claimed),
      deadline,
    },
  });
});

// HYDRA-CRAFT-CLOSE (Олег 24.11.2026): сборка Гидры 10 закрыта всем — ни начать, ни докормить.
// Живой флаг в settings 'hydraCraftClosed' (true/false), без деплоя. Разбор (split IV..IX) открыт,
// чтобы недостроенные можно было вернуть в Legend I.
function craftClosed() { return db.getSetting('hydraCraftClosed', false) === true; }

// Feed one max legendary → +1 level. Body: { instanceId }.
router.post('/feed', (req, res) => {
  if (!hydraOpen(req.telegramId)) return res.status(503).json({ error: 'hydra_disabled' });
  if (craftClosed()) return res.status(400).json({ error: 'hydra_craft_closed' });
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  const archived = (player.hydraArchive && player.hydraArchive.length) || 0;
  if (!(player.hydra && player.hydra.level) && archived >= hydraMaxFor(player)) {
    return res.status(400).json({ error: 'hydra_max_reached', max: hydraMaxFor(player) });
  }
  const r = feedHydra(player, req.body?.instanceId);
  if (r.error) return res.status(400).json(r);
  res.json({ ok: true, level: r.level, complete: r.complete, maxLevel: HYDRA_MAX_LEVEL, player: publicPlayer(r.player) });
});

// Split an in-progress Hydra (levels IV..IX) back into Legend I units — inverse of
// feed (Oleg 2026-08-09). Base-III and completed (X) Hydras cannot be split; needs
// free nests for all resulting Legend I. Collect eggs first (board comp changes prod).
router.post('/split', (req, res) => {
  if (!hydraOpen(req.telegramId)) return res.status(503).json({ error: 'hydra_disabled' });
  let player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });
  ({ player } = collectEggs(player));
  const r = splitHydra(player);
  if (r.error) return res.status(400).json(r);
  res.json({ ok: true, parts: r.parts, level: r.level, label: r.label, player: publicPlayer(r.player) });
});

// Claim the top NFT once the legendary reaches level X (Hydra). Idempotent; edition-capped.
router.post('/claim', (req, res) => {
  if (!hydraOpen(req.telegramId)) return res.status(503).json({ error: 'hydra_disabled' });
  const player = db.getPlayer(req.telegramId);
  if (!player) return res.status(404).json({ error: 'player_not_found' });

  const h = playerHydra(player);
  if (!h.complete) return res.status(400).json({ error: 'hydra_incomplete', level: h.level || 0, maxLevel: HYDRA_MAX_LEVEL });
  const now = Math.floor(Date.now() / 1000);

  // Already-claimed Hydra (fresh mint below OR a legacy pre-2026-09-05 completed one):
  // its NFT was already granted, so just archive it and free the slot to build the
  // next Гидра-10 (Oleg 2026-09-05: «собрать много Гидра 10 на 1 аккаунте»).
  if (h.claimCode) {
    const built = archiveAndReset(player, h, now);
    return res.json({ ok: true, status: 'completed', claimCode: h.claimCode, builtCount: built, canBuildMore: true });
  }

  const ledger = db.getSetting('hydraClaims', []) || [];
  if (!HYDRA_EDITION_UNLIMITED && ledger.length >= HYDRA_EDITION_CAP) {
    return res.status(409).json({ error: 'edition_full', cap: HYDRA_EDITION_CAP, claimed: ledger.length });
  }

  const claimCode = genClaimCode();
  ledger.push({ telegramId: player.id, claimCode, at: now });
  db.setSetting('hydraClaims', ledger);
  // Mint + archive in one step: record the top-NFT, then free the slot for the next Hydra.
  const built = archiveAndReset(player, { ...h, claimCode, claimedAt: now }, now);

  res.json({ ok: true, status: 'completed', claimCode, builtCount: built, canBuildMore: true, editionLeft: HYDRA_EDITION_UNLIMITED ? null : Math.max(0, HYDRA_EDITION_CAP - ledger.length) });
});

export default router;
