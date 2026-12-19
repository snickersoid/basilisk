// Event lifecycle: prep -> live -> finale (frozen -> rewards -> closed).
//
// Source of truth is the `event` setting (admin-editable), with a fallback to
// env (EVENT_START_AT / EVENT_END_AT) and finally the config.js EVENT defaults.
// Timestamps are unix seconds; 0 means "unset / open-ended".
//
// IMPORTANT (owner directive): gameplay — crafting, buying, selling, merging —
// is ALWAYS available inside Basilisk and is NEVER frozen. The "finale" phases
// only mark the moment the ranking snapshot is taken and the legendary mint /
// prize distribution opens; players keep playing throughout.
import db from './db.js';
import { EVENT } from './config.js';

// Phases that represent the post-event finale (snapshot taken / mint + prizes
// open). These do NOT block gameplay — they only drive UI + mint gating.
const FINALE_PHASES = new Set(['frozen', 'rewards', 'closed']);

function envInt(name) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) ? v : null;
}

export function getEventConfig() {
  const stored = db.getSetting('event', null) || {};
  const startAt = Number(stored.startAt ?? envInt('EVENT_START_AT') ?? EVENT.startAt ?? 0) || 0;
  const endAt = Number(stored.endAt ?? envInt('EVENT_END_AT') ?? EVENT.endAt ?? 0) || 0;
  // Отдельный таймер СЕЗОНА/игры (длиннее конкурса) — чтобы игроки видели, что игра
  // не закрывается по завершении конкурса.
  const seasonEndAt = Number(stored.seasonEndAt ?? envInt('EVENT_SEASON_END_AT') ?? 0) || 0;
  // Отдельный момент «конца ивента» для пост-ивентового ×10 среза добычи у игроков без
  // Гидры 10 (Oleg 2026-09-03). НЕ завязан на phase/finale (там уже 'frozen' с прошлого
  // конкурса) — это точная дата, после которой срез включается. 0 = не задан, среза нет.
  const hydraCutAt = Number(stored.hydraCutAt ?? envInt('EVENT_HYDRA_CUT_AT') ?? 0) || 0;
  const phase = stored.phase || EVENT.phase || 'prep';
  return {
    startAt,
    endAt,
    seasonEndAt,
    hydraCutAt,
    phase,
    rewardsComputedAt: stored.rewardsComputedAt || 0,
    prizesPaidAt: stored.prizesPaidAt || 0,
  };
}

// Read-time effective phase: derives live/finale from timestamps as a safety
// net even if the 60s poller hasn't persisted the transition yet. Admin-set
// rewards/closed are never downgraded.
//
// `finale` is true once the event has ended (snapshot/mint/prizes time). It is
// purely informational — gameplay stays open regardless.
export function getEventState() {
  const cfg = getEventConfig();
  const now = Math.floor(Date.now() / 1000);
  let phase = cfg.phase;

  if (!FINALE_PHASES.has(phase)) {
    if (cfg.endAt && now >= cfg.endAt) phase = 'frozen';
    else if (cfg.startAt && now >= cfg.startAt && phase === 'prep') phase = 'live';
  }

  const finale = FINALE_PHASES.has(phase);
  return {
    phase,
    startAt: cfg.startAt,
    endAt: cfg.endAt,
    seasonEndAt: cfg.seasonEndAt,
    hydraCutAt: cfg.hydraCutAt,
    serverNow: now,
    finale,
    // Пост-ивентовый ×10 срез добычи для не-Гидры 10 включается, когда наступил hydraCutAt.
    hydraCut: cfg.hydraCutAt > 0 && now >= cfg.hydraCutAt,
    isLive: phase === 'live' || phase === 'prep',
    rewardsComputedAt: cfg.rewardsComputedAt,
    prizesPaidAt: cfg.prizesPaidAt,
  };
}
