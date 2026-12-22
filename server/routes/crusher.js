// CRUSHER: «Дробилка» / «Изумрудные жернова» (Олег 26.11 + диздок 01.12.2026). Сервер — авторитет.
// Движок и все числа — server/crusher/crusherEngine.mjs + economy_config.json (тот же файл у клиента).
//
// Партия:  POST /start {eggs, reqId, payWith}  → engine.startRun: яйца и ТОПЛИВО (дерево+руда по облику; или чешуйками +30%)
//          POST /finish {sessionId, replay}     → engine.settleRun: за яйцо max(50, авто игрока по «Мастеру» на старте, поймано) ≤ 100 (CRUSHER-YIELD80)
//          Не закончена за active.abandonAfterSec → settleAbandoned (пол = max(50, авто игрока)) при следующем запросе и фоном.
// Авто:    POST /hopper/load {count}, /hopper/unload, /collect — офлайн-помол engine.tick (серверное время), жжёт топливо.
// Облики:  POST /rebuild {payWith} — перестройка (дерево, руда, чешуйки) · Прокачка: POST /upgrade {branch, payWith}
// Сборка:  POST /assemble {count} (102 → 1 золотое)
// Дерево и руда — players.data.feed.wood / feed.ore: те же, что приходят из Crownville 1.0 на корм василисков.
// Перед тратой ресурсов закрываем прошедшее время фермы старым запасом (collectEggs, как в /feed-credit),
// а feed пишем ДЕЛЬТОЙ по актуальной записи — чужие поля feed (food и т.п.) не затираются.
// Каждое изменение — один синхронный db.updatePlayer (между чтением и записью нет await → гонок нет).
// CRUSHER-FUEL (Олег 02.12.2026): у дробилки своя «Топка» — players.data.crusher.fuel {wood, ore}. Все траты дробилки
// (топливо партии, авто-помол, прокачка, перестройка) — только из топки; рацион (feed) ест только ферма василисков.
// POST /stoke {wood, ore, reqId} — «Подкинуть в топку»: из рациона в топку, только в одну сторону (wood/ore: целое или 'all').
// Повтор по reqId / sessionId возвращает прежний итог, ничего не меняя. Чешуйки не продаются и не передаются.
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import db from '../db.js';
import { swState } from '../sw1212.js';   // PKG-1212
import { coinsOf, coinsPatch } from '../coins.js';   // COINS-2212
import { scalesOpen, scalesUntil, oldScalesOf } from '../scales-off.js';
// COINS-2212 (Олег 22.12.2026): вместо чешуек падают монетки, 1 монетка = 0,01 CROWN, сразу на баланс CROWN.
// Внутри движка поле goldScales — это CROWN игрока в монетках (coinsOf); цены «scales» — тоже монетки.
// Старые чешуйки (players.goldScales) — только для /assemble до scalesUntil(), потом переводятся в CROWN (scales-off.js).
import { collectEggs } from '../economy.js';
import { CrusherEngine } from '../crusher/crusherEngine.mjs';

const router = express.Router();
const CFG = JSON.parse(fs.readFileSync(new URL('../crusher/economy_config.json', import.meta.url), 'utf8'));
export const engine = new CrusherEngine(CFG);

const MAX_EGGS = CFG.caps.maxEggsPerRun;
// CRUSHER_ABANDON_SEC — только для песочницы (проверка брошенной партии); на проде не задан.
const ABANDON_MS = 1000 * Math.max(30, Number(process.env.CRUSHER_ABANDON_SEC) || CFG.active.abandonAfterSec);
// Партия длится 42 с + slow-mo 3/0.3 = 52 с реального времени. Быстрее — реплей не принимается (пол).
const MIN_RUN_MS = 1000 * Math.max(0, Number(process.env.CRUSHER_MIN_RUN_SEC ?? 48));
const REQ_KEEP = 60, LOG_KEY = 'crusherLogCrown' /* COINS-2212: итоги в монетках; прежние, в чешуйках, — crusherLog */, LOG_KEEP = 1000, WEEK_KEY = 'crusherWeek', WEEK_KEEP = 200;
const REQ_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SID_RE = /^cr[0-9a-f]{16}$/;
const PAY = new Set(['resources', 'scales']);

const int = (v) => Math.max(0, Math.floor(Number(v) || 0));
const num = (v) => Math.max(0, Number(v) || 0);
function parseInt1(v, max) {
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) v = Number(v.trim());
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) return null;
  return v;
}
const payOf = (b) => { const v = b?.payWith ?? 'resources'; if (!PAY.has(v)) throw fail('bad_pay'); return v; };
// неделя по МСК, с понедельника
const weekNo = (ms) => Math.floor((ms + 3 * 3600000 + 3 * 86400000) / (7 * 86400000));

// ───────────── журнал ─────────────
function logOp(rec) {
  const L = db.getSetting(LOG_KEY, null) || {};
  const t = { runs: 0, runEggs: 0, runScales: 0, runBurned: 0, abandoned: 0, rejected: 0,
    hopperLoaded: 0, hopperUnloaded: 0, autoEggs: 0, autoScales: 0, autoBurned: 0, collected: 0,
    upgradeSpent: 0, upgrades: 0, assembledEggs: 0, assembleSpent: 0,
    upgradeWood: 0, upgradeOre: 0, rebuilds: 0, rebuildWood: 0, rebuildOre: 0, rebuildScales: 0,
    fuelWood: 0, fuelOre: 0, fuelScales: 0, autoFuelWood: 0, autoFuelOre: 0, outOfFuelStops: 0, stokes: 0, stokeWood: 0, stokeOre: 0, migrations: 0, migrationWood: 0, migrationOre: 0 /* CRUSHER-FUEL */, ...(L.totals || {}) };
  if (rec.op === 'run') {
    t.runs++; t.runEggs += rec.eggs; t.runScales += rec.scales; t.runBurned += rec.burned;
    if (rec.abandoned) t.abandoned++;
    if (rec.reason) t.rejected++;
  } else if (rec.op === 'start') { t.fuelWood += rec.fuel?.wood || 0; t.fuelOre += rec.fuel?.ore || 0; t.fuelScales += rec.fuel?.scales || 0; }
  else if (rec.op === 'load') t.hopperLoaded += rec.count;
  else if (rec.op === 'unload') t.hopperUnloaded += rec.count;
  else if (rec.op === 'collect') t.collected += rec.got;
  else if (rec.op === 'upgrade') { t.upgradeSpent += rec.price.scales; t.upgradeWood += rec.price.wood; t.upgradeOre += rec.price.ore; t.upgrades++; }
  else if (rec.op === 'rebuild') { t.rebuilds++; t.rebuildWood += rec.price.wood; t.rebuildOre += rec.price.ore; t.rebuildScales += rec.price.scales; }
  else if (rec.op === 'assemble') { t.assembledEggs += rec.count; t.assembleSpent += rec.cost; }
  else if (rec.op === 'stoke') {   // CRUSHER-FUEL: migration — мягкий переход под бункер (тоже перенос из рациона)
    t.stokes++; t.stokeWood += rec.wood || 0; t.stokeOre += rec.ore || 0;
    if (rec.migration) { t.migrations++; t.migrationWood += rec.wood || 0; t.migrationOre += rec.ore || 0; }
  }
  if (rec.ground) { t.autoEggs += rec.ground; t.autoScales = Math.round((t.autoScales + rec.groundScales) * 100) / 100; t.autoBurned += rec.groundBurned; }
  if (rec.autoWood || rec.autoOre) { t.autoFuelWood += rec.autoWood || 0; t.autoFuelOre += rec.autoOre || 0; }
  if (rec.outOfFuel) t.outOfFuelStops++;
  const ops = rec.op === 'tick' ? (L.ops || []) : [...(Array.isArray(L.ops) ? L.ops : []), rec].slice(-LOG_KEEP);
  db.setSetting(LOG_KEY, { totals: t, ops, updatedAt: Math.floor(Date.now() / 1000) });
}

// ───────────── недельный рекорд (только титул) ─────────────
function weekBook(now) {
  const w = weekNo(now);
  const b = db.getSetting(WEEK_KEY, null);
  return b && b.week === w ? b : { week: w, best: {} };
}
function weekSubmit(p, score, caught, now) {
  const b = weekBook(now);
  const cur = b.best[p.id];
  if (cur && cur.score >= score) return false;
  b.best[p.id] = { score, caught, at: Math.floor(now / 1000), name: String(p.username || '').slice(0, 32) };
  const ids = Object.keys(b.best);
  if (ids.length > WEEK_KEEP) ids.sort((x, y) => b.best[y].score - b.best[x].score).slice(WEEK_KEEP).forEach((k) => delete b.best[k]);
  db.setSetting(WEEK_KEY, b);
  return true;
}
function weekView(id, now) {
  const b = weekBook(now);
  const rows = Object.entries(b.best).map(([pid, r]) => ({ pid, ...r })).sort((a, c) => c.score - a.score || a.at - c.at);
  const idx = rows.findIndex((r) => r.pid === String(id));
  const hide = (pid) => '…' + String(pid).slice(-3);
  return {
    top: rows.slice(0, 10).map((r, i) => ({ place: i + 1, name: r.name || hide(r.pid), score: r.score, caught: r.caught, me: r.pid === String(id) })),
    me: idx >= 0 ? { place: idx + 1, score: rows[idx].score } : null,
  };
}

// ───────────── состояние игрока ─────────────
const reqs = (p) => (Array.isArray(p.crusherReqs) ? p.crusherReqs : []);
const remember = (p, entry) => [...reqs(p), entry].slice(-REQ_KEEP);
const findReq = (p, key) => reqs(p).find((x) => x && x.id === key) || null;
// срез для движка: балансы, дробилка и только wood/ore из feed
const slice = (p) => ({ goldenEggs: int(p.goldenEggs), goldScales: coinsOf(p) /* COINS-2212 */, crusher: p.crusher || null,
  feed: { wood: num(p.feed?.wood), ore: num(p.feed?.ore) } });
// дельта дерева/руды, записанная поверх АКТУАЛЬНОГО feed игрока (food и прочее не трогаем)
function feedPatch(id, before, after) {
  const dw = +(num(before.wood) - num(after?.wood ?? before.wood)).toFixed(2), dor = +(num(before.ore) - num(after?.ore ?? before.ore)).toFixed(2);
  if (!dw && !dor) return {};
  const cur = db.getPlayer(id)?.feed || {};
  return { feed: { ...cur, wood: Math.max(0, +(num(cur.wood) - dw).toFixed(2)), ore: Math.max(0, +(num(cur.ore) - dor).toFixed(2)) } };
}
// ферма: закрыть прошедшее время старым запасом корма, прежде чем дробилка тронет дерево/руду
function settleFarm(p) {
  if (!p || !p.feed) return p;
  try { return collectEggs(p).player || db.getPlayer(p.id); } catch (e) { console.error('[crusher] collectEggs', e.message); return db.getPlayer(p.id); }
}

// Досчитать офлайн-помол до now (visit=true): жжёт топливо из feed, кончилось — встаёт.
function synced(p, now) {
  const sl0 = slice(p);
  const base = p.crusher || engine.newState(now);
  const t = engine.tick(base, now, { visit: true });   // CRUSHER-FUEL: жжёт топку (crusher.fuel), рацион не трогает
  const master = engine.stat('master', t.state.levels.master);
  return { sl: { ...sl0, crusher: { ...t.state, totalEggs: int(base.totalEggs) + t.ground } /* CRUSHER-RATING */, feed: sl0.feed }, feed0: sl0.feed,
    ground: t.ground, groundScales: t.ground * master, groundBurned: t.burned, autoWood: t.fuelWood, autoOre: t.fuelOre, outOfFuel: t.outOfFuel };
}

// CRUSHER-YIELD80: уровень «Мастера» на старте партии (run.master, пишет сервер в /start). У партий, начатых до выкладки
// (поля нет), — текущий уровень с сервера. Клиенту не доверяем.
const runMaster = (run, c) => (Number.isInteger(run?.master) && run.master >= 1 ? run.master : (int(c?.levels?.master) || 1));
// Закрыть брошенную партию (пол). Синхронно, одной записью.
function closeAbandoned(p, now) {
  const run = p.crusherRun;
  const res = engine.settleAbandoned(run.eggs, runMaster(run, p.crusher));   // CRUSHER-YIELD80: пол = max(50, авто игрока)
  const upd = db.updatePlayer(p.id, {
    ...coinsPatch(p, res.scales), crusherRun: null,
    ...(p.crusher && typeof p.crusher === 'object' ? { crusher: { ...p.crusher, totalEggs: int(p.crusher.totalEggs) + int(run.eggs) } } : {}),   // CRUSHER-RATING
    crusherReqs: remember(p, { id: run.id, op: 'finish', res: { caught: 0, useful: 100, r: 0, perEgg: res.perEgg, scales: res.scales, burned: res.burned, score: 0, maxCombo: 0, eggs: run.eggs, abandoned: true, floor: res.floor, floorBy: res.floorBy }, at: now }),
  });
  logOp({ op: 'run', id: String(p.id), sid: run.id, eggs: run.eggs, scales: res.scales, burned: res.burned, abandoned: true, sec: Math.round((now - run.startedAt) / 1000), at: Math.floor(now / 1000) });
  console.log(`[crusher] ${p.id} брошенная партия ${run.id}: ${run.eggs} яиц → +${res.scales} монеток (пол)`);
  return upd;
}
// CRUSHER-FUEL, мягкий переход (Олег 02.12.2026): при первом обращении к Дробилке после выкладки у дробилки без поля fuel
// переносим из рациона в топку ровно fuelPerEgg(облик) × яйца в бункере (не больше, чем в рационе) — авто не встаёт.
// Один раз (crusher.fuelMigrated). Ферма закрыта старым запасом до переноса; одна синхронная запись, рацион — дельтой.
function migrateFuel(p, now) {
  if (!p || !p.crusher || typeof p.crusher !== 'object' || p.crusher.fuelMigrated) return p;
  p = settleFarm(p);
  const sl0 = slice(p);
  const m = engine.migrateFuel(sl0);
  if (m.pl === sl0) return p;
  const upd = db.updatePlayer(p.id, { crusher: m.pl.crusher, ...feedPatch(p.id, sl0.feed, m.pl.feed) });
  if (m.moved && (m.moved.wood || m.moved.ore)) {
    logOp({ op: 'stoke', id: String(p.id), wood: m.moved.wood, ore: m.moved.ore, migration: true, hopper: int(p.crusher.hopper), at: Math.floor(now / 1000) });
    console.log(`[crusher] ${p.id} переход на топку: ${m.moved.wood} дерева + ${m.moved.ore} руды из рациона под ${int(p.crusher.hopper)} яиц в бункере`);
  }
  return upd || db.getPlayer(p.id);
}
function expire(p, now) {
  if (p && p.crusherRun && now - p.crusherRun.startedAt >= ABANDON_MS) return closeAbandoned(p, now);
  return p;
}
export function crusherSweep() {
  const now = Date.now();
  let n = 0;
  for (const p of db.listPlayers()) if (p && p.crusherRun && now - p.crusherRun.startedAt >= ABANDON_MS) { closeAbandoned(db.getPlayer(p.id), now); n++; }
  return n;
}
setInterval(() => { try { crusherSweep(); } catch (e) { console.error('[crusher] sweep', e.message); } }, 30_000).unref?.();

const both = (fn) => ({ resources: fn('resources'), scales: fn('scales') });
function view(p, sl, now, extra = {}) {
  const c = sl.crusher, L = c.levels, tier = engine.tierOf(c), cap = engine.capOf(c), nt = engine.nextTier(c);
  const up = {};
  for (const b of ['speed', 'hopper', 'master']) {
    const cost = engine.nextCost(b, L[b]);
    const capped = L[b] >= cap && cost != null;
    up[b] = { level: L[b], value: engine.stat(b, L[b]), next: cost == null ? null : engine.stat(b, L[b] + 1), cost, capped,
      res: CFG.branchResources?.[b]?.res || null, price: cost == null ? null : both((pw) => engine.upgradePrice(b, L[b], pw)) };
  }
  const eta = engine.eta(c, now);
  const run = p.crusherRun;
  const fpe = engine.fuelPerEgg(c);
  const fu = engine.fuelOf(c);   // CRUSHER-FUEL: «хватит на N яиц» — по топке
  const fuelEggs = Math.min(fpe.wood ? Math.floor(fu.wood / fpe.wood) : Infinity, fpe.ore ? Math.floor(fu.ore / fpe.ore) : Infinity);
  return {
    goldenEggs: sl.goldenEggs, goldScales: sl.goldScales, crownCoins: true, oldScales: scalesOpen() ? oldScalesOf(p) : 0, scalesUntil: scalesUntil() * 1000 /* COINS-2212 */, now, feed: { wood: Math.floor(sl.feed.wood), ore: Math.floor(sl.feed.ore) }, fuel: { wood: Math.floor(fu.wood), ore: Math.floor(fu.ore) } /* CRUSHER-FUEL */,
    run: run ? { sessionId: run.id, seed: run.seed, eggs: run.eggs, startedAt: run.startedAt, abandonAt: run.startedAt + ABANDON_MS, floor: engine.activeFloor(runMaster(run, c)) } : null,
    crusher: { tier, tierKey: CFG.tiers[tier - 1].key, cap, maxTier: CFG.tiers.length,
      nextTier: nt ? { id: nt.id, key: nt.key, cap: nt.cap, price: both((pw) => engine.rebuildPrice(c, pw)) } : null,
      fuelPerEgg: fpe, fuelEggs: Number.isFinite(fuelEggs) ? fuelEggs : null,
      totalEggs: int(c.totalEggs), crown: crownOf(c, now),   // CRUSHER-RATING
      hopper: c.hopper, hopperCap: engine.stat('hopper', L.hopper), pending: c.pending, carry: +c.carry.toFixed(4),
      speed: engine.stat('speed', L.speed), master: engine.stat('master', L.master), floor: engine.activeFloor(L.master) /* CRUSHER-YIELD80: пол ручной партии */, eta, upgrades: up,
      outOfFuel: !!(extra.outOfFuel || (c.hopper > 0 && fuelEggs < 1)), fuelBurned: { wood: extra.autoWood || 0, ore: extra.autoOre || 0 } },
    cfg: { nominalPerEgg: CFG.nominalPerEgg, floor: CFG.active.floor, span: CFG.active.span, assembleCost: CFG.assemble.totalCost,
      assembleFeePct: CFG.assemble.feePct, maxEggsPerRun: MAX_EGGS, offlineMaxHours: CFG.offline.maxHours, maxAutoYield: CFG.caps.maxAutoYield,
      premiumPct: Math.round(CFG.resourceSubstitutePremium * 100) },
    week: weekView(p.id, now),
    sw1212: swState(),   // PKG-1212 (своё время в секундах; now Дробилки — мс)
  };
}

// Общая обёртка: игрок, брошенная партия, ферма, офлайн-досчёт, идемпотентность по reqId.
function handle(op, fn) {
  return (req, res) => {
    const me = String(req.telegramId);
    const now = Date.now();
    let p = db.getPlayer(me);
    if (!p) return res.status(404).json({ error: 'player_not_found' });
    p = migrateFuel(expire(p, now), now);   // CRUSHER-FUEL: переход до tick
    const reqId = String(req.body?.reqId || '');
    if (!REQ_RE.test(reqId)) return res.status(400).json({ error: 'bad_req_id' });
    const old = findReq(p, reqId);
    if (old) {
      if (old.op !== op) return res.status(409).json({ error: 'req_id_reused' });
      const s = synced(p, now);
      return res.json({ ok: true, replay: true, ...(old.res || {}), ...view(p, s.sl, now) });
    }
    p = settleFarm(p);
    const s = synced(p, now);
    let out;
    try { out = fn(p, s.sl, now, req.body || {}); } catch (e) {
      const code = String(e.message || 'error').replace(/^invariant:.*/, 'invariant').replace(/^bad_eggs$/, 'bad_count').replace(/^not_enough_eggs$/, 'not_enough_golden');
      if (code === 'invariant') console.error(`[crusher] ${me} ${op}: ${e.message}`);
      return res.status(code === 'invariant' ? 500 : 400).json({ error: code, ...(e.extra || {}) });
    }
    const patch = { goldenEggs: out.sl.goldenEggs, ...coinsPatch(p, out.sl.goldScales - s.sl.goldScales) /* COINS-2212 */, crusher: out.sl.crusher, ...(out.patch || {}),
      ...feedPatch(me, s.feed0, out.sl.feed), crusherReqs: remember(p, { id: reqId, op, res: out.res || null, at: now }) };
    const upd = db.updatePlayer(me, patch);
    logOp({ op, id: me, ...(out.log || {}), ground: s.ground, groundScales: s.groundScales, groundBurned: s.groundBurned,
      autoWood: s.autoWood, autoOre: s.autoOre, outOfFuel: s.outOfFuel, at: Math.floor(now / 1000) });
    res.json({ ok: true, ...(out.res || {}), ...view(upd, out.sl, now, s) });
  };
}
const fail = (code, extra) => { const e = new Error(code); e.extra = extra; return e; };

// ───────────── CRUSHER-RATING: «Лучшие дробилки» и корона «Мастер Жерновов» (02.12.2026) ─────────────
// GET /top — топ-20 + своё место. Порядок: облик ↓, сумма уровней веток ↓, перемолото яиц (crusher.totalEggs) ↓,
// раньше достигший выше (crusher.rankAt — время последней перестройки/прокачки; нет — ниже), затем id.
// Только игроки с data.crusher. Один SQL на весь список, кэш 60 с. Подпись — как в EGGS-TOP: имя из Telegram
// (eggsName) или замаскированный username «ab***»; id не показываем.
// Корона: раз в неделю (понедельник 00:00 МСК — та же weekNo, что сбрасывает crusherWeek) тройка лидеров получает
// crusher.crown = {place, week}; видна, пока week = текущая неделя. Только отметка: ни яиц, ни чешуек, ни CROWN.
// Первый запуск лишь запоминает неделю — первые короны в ближайший понедельник.
const TOP_N = 20, TOP_TTL = 60_000, CROWN_KEY = 'crusherCrown';
const TOP_SQL = `SELECT id, tier, sp, hp, ms, sp + hp + ms AS lv, eggs FROM (
  SELECT id,
    LEAST(5, GREATEST(1, COALESCE(floor((c->>'tier')::numeric), 1)))::int AS tier,
    COALESCE(floor((c->'levels'->>'speed')::numeric), 1)::int AS sp,
    COALESCE(floor((c->'levels'->>'hopper')::numeric), 1)::int AS hp,
    COALESCE(floor((c->'levels'->>'master')::numeric), 1)::int AS ms,
    COALESCE(floor((c->>'totalEggs')::numeric), 0)::bigint AS eggs,
    (c->>'rankAt')::numeric AS at
  FROM (SELECT id, data->'crusher' AS c FROM players
        WHERE jsonb_typeof(data->'crusher') = 'object' AND COALESCE(data->>'banned', 'false') <> 'true') p
) x ORDER BY tier DESC, lv DESC, eggs DESC, at ASC NULLS LAST, id ASC`;
let topLive = false;   // первый запрос пришёл → база загружена (listen идёт после db.init)
router.use((req, res, next) => { topLive = true; next(); });
const crownOf = (c, now) => { const k = c && c.crown; return k && k.week === weekNo(now) && [1, 2, 3].includes(k.place) ? k.place : 0; };
function topName(p) {
  if (p && p.eggsName) return String(p.eggsName).slice(0, 16);
  const u = String(p?.username || '').trim();
  return u ? u.slice(0, 2) + '***' : '';
}
async function rankRows() {
  const r = await db.pool.query(TOP_SQL);
  return r.rows.map((x) => ({ id: String(x.id), tier: x.tier, levels: { speed: x.sp, hopper: x.hp, master: x.ms }, lv: x.lv, eggs: Number(x.eggs) || 0 }));
}
let topCache = { at: 0, rows: [], idx: new Map() }, topLoading = null;
function topRows() {
  if (topCache.at && Date.now() - topCache.at < TOP_TTL) return Promise.resolve(topCache);
  if (!topLoading) {
    topLoading = rankRows().then((rows) => (topCache = { at: Date.now(), rows, idx: new Map(rows.map((r, i) => [r.id, i])) }))
      .finally(() => { topLoading = null; });
  }
  return topLoading;
}
let crownLoading = null;
function crownWeekly(now = Date.now()) {
  const w = weekNo(now), cur = db.getSetting(CROWN_KEY, null);
  if (cur && cur.week === w) return Promise.resolve(cur);
  if (!cur || !Number.isInteger(cur.week)) return Promise.resolve(db.setSetting(CROWN_KEY, { week: w, top: [], at: Math.floor(now / 1000), start: true }));
  if (crownLoading) return crownLoading;
  crownLoading = rankRows().then((rows) => {
    const again = db.getSetting(CROWN_KEY, null);
    if (again && again.week === w) return again;
    // снять прошлые короны (они и так гаснут по week — это чистка данных)
    for (const o of cur.top || []) { const p = db.getPlayer(o.id); if (p && p.crusher && p.crusher.crown) db.updatePlayer(o.id, { crusher: { ...p.crusher, crown: null } }); }
    const top = [];
    for (const r of rows) {
      if (top.length >= 3) break;
      if (r.tier <= 1 && r.lv <= 3 && r.eggs <= 0) continue;   // пустая дробилка корону не получает
      const p = db.getPlayer(r.id);
      if (!p || p.banned || !p.crusher || typeof p.crusher !== 'object') continue;
      const place = top.length + 1;
      db.updatePlayer(r.id, { crusher: { ...p.crusher, crown: { place, week: w } } });   // синхронно, без await между чтением и записью
      top.push({ id: r.id, place, tier: r.tier, lv: r.lv, eggs: r.eggs });
    }
    console.log(`[crusher] короны «Мастер Жерновов», неделя ${w}: ${top.map((o) => o.place + '→' + o.id).join(', ') || 'нет'}`);
    topCache.at = 0;
    return db.setSetting(CROWN_KEY, { week: w, top, at: Math.floor(Date.now() / 1000) });
  }).finally(() => { crownLoading = null; });
  return crownLoading;
}
setInterval(() => { if (topLive) crownWeekly().catch((e) => console.error('[crusher] crown', e.message)); }, 60_000).unref?.();

router.get('/top', async (req, res) => {
  const me = String(req.telegramId), now = Date.now();
  try {
    await crownWeekly(now).catch((e) => console.error('[crusher] crown', e.message));
    const c = await topRows();
    const row = (r, i) => { const p = db.getPlayer(r.id);
      return { place: i + 1, name: topName(p), tier: r.tier, levels: r.levels, eggs: r.eggs, crown: crownOf(p?.crusher, now), me: r.id === me || undefined }; };
    const i = c.idx.get(me);
    const w = weekNo(now);
    res.json({ ok: true, total: c.rows.length, top: c.rows.slice(0, TOP_N).map(row), me: i == null ? null : row(c.rows[i], i),
      now, nextCrownAt: (w + 1) * 7 * 86400000 - 3 * 86400000 - 3 * 3600000 });
  } catch (e) {
    console.error('[crusher] top', e.message);
    res.status(500).json({ error: 'top_failed' });
  }
});
// ───────────── /CRUSHER-RATING ─────────────

router.get('/', (req, res) => {
  const now = Date.now();
  let p = db.getPlayer(String(req.telegramId));
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  p = migrateFuel(settleFarm(expire(p, now)), now);   // CRUSHER-FUEL: переход до tick
  const s = synced(p, now);
  // GET = заход игрока: фиксируем досчитанный помол, сожжённое топливо и lastVisit (12 ч считаются отсюда)
  p = db.updatePlayer(p.id, { crusher: s.sl.crusher, ...feedPatch(p.id, s.feed0, s.sl.feed) });
  if (s.ground || s.autoWood || s.autoOre) logOp({ op: 'tick', ground: s.ground, groundScales: s.groundScales, groundBurned: s.groundBurned, autoWood: s.autoWood, autoOre: s.autoOre, outOfFuel: s.outOfFuel });
  res.json(view(p, s.sl, now, s));
});

router.post('/start', handle('start', (p, sl, now, body) => {
  if (p.crusherRun) throw fail('run_active');
  const eggs = parseInt1(body.eggs ?? body.count, MAX_EGGS);
  if (eggs == null) throw fail('bad_count', { max: MAX_EGGS });
  if (eggs > sl.goldenEggs) throw fail('not_enough_golden', { have: sl.goldenEggs, need: eggs });
  const payWith = payOf(body);
  const { player, fuel } = engine.startRun(sl, eggs, now, payWith);   // яйца + топливо жерновов
  const run = { id: 'cr' + crypto.randomBytes(8).toString('hex'), seed: crypto.randomInt(1, 2 ** 32 - 1), eggs, startedAt: now,
    master: int(sl.crusher?.levels?.master) || 1 };   // CRUSHER-YIELD80: «Мастер» на старте — пол партии
  console.log(`[crusher] ${p.id} партия ${run.id}: ${eggs} яиц, топливо ${fuel.wood} дерева + ${fuel.ore} руды + ${fuel.scales} монеток`);
  return { sl: player, patch: { crusherRun: run }, res: { sessionId: run.id, fuelPaid: fuel /* CRUSHER-FUEL: fuel в ответе — топка */ }, log: { sid: run.id, eggs, fuel, payWith } };
}));

router.post('/finish', (req, res) => {
  const me = String(req.telegramId);
  const now = Date.now();
  let p = db.getPlayer(me);
  if (!p) return res.status(404).json({ error: 'player_not_found' });
  const sid = String(req.body?.sessionId || '');
  if (!SID_RE.test(sid)) return res.status(400).json({ error: 'bad_session' });
  p = migrateFuel(expire(p, now), now);   // CRUSHER-FUEL: переход до tick
  const done = findReq(p, sid);
  if (done && done.op === 'finish') { const s = synced(p, now); return res.json({ ok: true, replay: true, ...done.res, ...view(p, s.sl, now) }); }
  const run = p.crusherRun;
  if (!run || run.id !== sid) return res.status(404).json({ error: 'session_not_found' });
  p = settleFarm(p);
  const replay = Array.isArray(req.body?.replay) ? req.body.replay : null;
  const fast = now - run.startedAt < MIN_RUN_MS;
  const r = engine.settleRun(run.seed, run.eggs, fast ? null : replay, runMaster(run, p.crusher));   // CRUSHER-YIELD80
  const reason = fast ? 'too_fast' : (r.ok ? undefined : r.reason);
  const result = { caught: r.ok ? r.caught : 0, useful: r.useful, r: r.ok ? +r.r.toFixed(4) : 0, perEgg: r.perEgg, scales: r.scales, burned: r.burned,
    score: r.ok ? r.score : 0, maxCombo: r.ok ? r.maxCombo : 0, eggs: run.eggs, floor: r.floor, floorBy: r.floorBy, ...(reason ? { rejected: reason } : {}) };
  const s = synced(p, now);
  const record = r.ok && result.score > 0 ? weekSubmit(p, result.score, result.caught, now) : false;
  result.weekRecord = record;
  const upd = db.updatePlayer(me, { ...coinsPatch(p, r.scales) /* COINS-2212 */, crusher: { ...s.sl.crusher, totalEggs: int(s.sl.crusher.totalEggs) + int(run.eggs) } /* CRUSHER-RATING */, crusherRun: null, ...feedPatch(me, s.feed0, s.sl.feed),
    crusherReqs: remember(p, { id: sid, op: 'finish', res: result, at: now }) });
  logOp({ op: 'run', id: me, sid, eggs: run.eggs, caught: result.caught, scales: r.scales, burned: r.burned, score: result.score, reason,
    sec: Math.round((now - run.startedAt) / 1000), ground: s.ground, groundScales: s.groundScales, groundBurned: s.groundBurned, autoWood: s.autoWood, autoOre: s.autoOre, at: Math.floor(now / 1000) });
  console.log(`[crusher] ${me} партия ${sid}: поймано ${result.caught}/100, ${run.eggs}×${r.perEgg} = +${r.scales} монеток${reason ? ' (' + reason + ')' : ''}`);
  res.json({ ok: true, ...result, ...view(upd, { ...s.sl, crusher: upd.crusher || s.sl.crusher /* CRUSHER-RATING */, goldScales: s.sl.goldScales + r.scales }, now, s) });
});

router.post('/hopper/load', handle('load', (p, sl, now, body) => {
  const cap = engine.stat('hopper', sl.crusher.levels.hopper);
  const count = parseInt1(body.count, cap);
  if (count == null) throw fail('bad_count', { max: cap });
  if (count > sl.goldenEggs) throw fail('not_enough_golden', { have: sl.goldenEggs, need: count });
  if (sl.crusher.hopper + count > cap) throw fail('hopper_full', { free: cap - sl.crusher.hopper });
  const { player } = engine.loadHopper(sl, count, now);
  return { sl: player, res: { loaded: count }, log: { count } };
}));

router.post('/hopper/unload', handle('unload', (p, sl, now) => {
  const n = sl.crusher.hopper;
  const { player } = engine.unloadHopper(sl, now);
  return { sl: player, res: { unloaded: n }, log: { count: n } };
}));

router.post('/collect', handle('collect', (p, sl, now) => {
  const { player, got } = engine.collect(sl, now);
  return { sl: player, res: { got }, log: { got } };
}));

router.post('/upgrade', handle('upgrade', (p, sl, now, body) => {
  const branch = String(body.branch || '');
  if (!['speed', 'hopper', 'master'].includes(branch)) throw fail('bad_branch');
  const payWith = payOf(body);
  const { player, price } = engine.upgrade(sl, branch, now, payWith);
  player.crusher = { ...player.crusher, rankAt: now };   // CRUSHER-RATING: для равных мест — кто раньше
  const level = player.crusher.levels[branch];
  return { sl: player, res: { branch, price, cost: price.scales, level }, log: { branch, price, level, payWith } };
}));

router.post('/rebuild', handle('rebuild', (p, sl, now, body) => {
  const payWith = payOf(body);
  const { player, cost } = engine.rebuild(sl, now, payWith);
  player.crusher = { ...player.crusher, rankAt: now };   // CRUSHER-RATING
  const tier = player.crusher.tier;
  console.log(`[crusher] ${p.id} перестроил дробилку → облик ${tier} (${cost.wood} дерева, ${cost.ore} руды, ${cost.scales} монеток)`);
  return { sl: player, res: { tier, price: cost }, log: { tier, price: cost, payWith } };
}));

// CRUSHER-FUEL: «Подкинуть в топку» — из рациона (feed) в топку дробилки (crusher.fuel). Только туда, обратно нельзя.
// wood/ore — целое ≥ 0 или 'all' (вся целая часть рациона на момент запроса). Ферма закрыта старым запасом до переноса
// (handle → settleFarm), рацион пишется дельтой поверх актуальной записи (feedPatch). Повтор reqId ничего не переносит второй раз.
const stokeAmt = (v, have) => {
  if (v === 'all') return Math.floor(have);
  if (v == null || v === '') return 0;
  if (typeof v === 'string' && /^\d{1,15}$/.test(v.trim())) v = Number(v.trim());
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
};
router.post('/stoke', handle('stoke', (p, sl, now, body) => {
  const wood = stokeAmt(body.wood, sl.feed.wood), ore = stokeAmt(body.ore, sl.feed.ore);
  if (wood == null || ore == null) throw fail('bad_amount');
  if (wood + ore < 1) throw fail(sl.feed.wood < 1 && sl.feed.ore < 1 ? 'feed_empty' : 'bad_amount');
  if (wood > Math.floor(sl.feed.wood)) throw fail('not_enough_feed_wood', { have: Math.floor(sl.feed.wood), need: wood });
  if (ore > Math.floor(sl.feed.ore)) throw fail('not_enough_feed_ore', { have: Math.floor(sl.feed.ore), need: ore });
  const { player, moved } = engine.stoke(sl, wood, ore, now);
  console.log(`[crusher] ${p.id} подкинул в топку ${wood} дерева + ${ore} руды`);
  return { sl: player, res: { stoked: moved }, log: { wood, ore } };
}));

router.post('/assemble', handle('assemble', (p, sl, now, body) => {
  const count = parseInt1(body.count, MAX_EGGS);
  if (count == null) throw fail('bad_count', { max: MAX_EGGS });
  // COINS-2212: только из СТАРЫХ чешуек и только до scalesUntil(); за CROWN яйцо не собирается (это обошло бы лимит лаборатории)
  if (!scalesOpen()) throw fail('assemble_closed');
  const need = count * CFG.assemble.totalCost, have = oldScalesOf(p);
  if (need > have) throw fail('not_enough_scales', { have, need });
  const { player, cost } = engine.assemble({ ...sl, goldScales: have }, count);
  return { sl: { ...player, goldScales: sl.goldScales }, patch: { goldScales: have - cost }, res: { assembled: count, cost }, log: { count, cost } };
}));

export default router;
