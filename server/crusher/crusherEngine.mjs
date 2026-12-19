// @ts-check
/**
 * CrusherEngine — общий движок «Дробилки» (Basilisk). Один файл для клиента (Vite) и сервера (Node 18+).
 * Сервер — авторитет: выход партии, офлайн-прогресс, покупки считает только он; клиент тем же кодом
 * рисует волну и предсказывает результат.
 *
 * Конфиг: ../config/economy_config.json (Gemini Pro, v3 + правки Claude, 01.12.2026).
 * Время в игре — игровые секунды (slow-mo клиент пересчитывает сам, в реплей пишет игровое время).
 */

/** @typedef {'scale'|'rune'|'slag'} ItemType */
/** @typedef {{id:number,type:ItemType,x:number,v:number,tSpawn:number,tCatch:number,w:number}} WaveItem */
/** @typedef {{speed:number,hopper:number,master:number}} Levels */
/**
 * @typedef {Object} CrusherState  — поле players.data.crusher
 * @property {Levels} levels      уровни веток, 1..30
 * @property {number} hopper      сколько золотых яиц лежит в бункере
 * @property {number} carry       дробная часть недомолотого яйца (0..1)
 * @property {number} pending     намолото авто-режимом и не забрано, чешуек
 * @property {number} lastTick    мс, до какого момента посчитан офлайн
 * @property {number} lastVisit   мс, последний заход игрока (от него 12 ч)
 * @property {number} [tier]      облик 1..5 (дерево, ржавое железо, бронза, камень, золото); нет поля = 1
 * @property {{wood:number,ore:number}} [fuel] CRUSHER-FUEL: «Топка» — своё дерево и руда дробилки (подкидываются из рациона); нет поля = 0/0
 */
/** @typedef {{wood?:number,ore?:number,food?:number}} Feed  — players.data.feed (ресурсы из Crownville 1.0) */
/** @typedef {{goldenEggs:number,goldScales:number,crusher:CrusherState,feed?:Feed}} PlayerSlice */
/** @typedef {{scales:number,wood:number,ore:number}} Price */
/** @typedef {'resources'|'scales'} PayWith */

const BRANCHES = /** @type {const} */ (['speed', 'hopper', 'master']);
const HOUR = 3600_000;

/** mulberry32 — тот же генератор на клиенте и сервере (бит в бит). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class CrusherEngine {
  /** @param {any} cfg economy_config.json */
  constructor(cfg) {
    this.cfg = cfg;
    const problems = CrusherEngine.checkConfig(cfg);
    if (problems.length) throw new Error('economy_config: ' + problems.join('; '));
  }

  // ───────────────────────── проверка баланса конфига ─────────────────────────
  /** Инварианты экономики. Пустой массив = конфиг безопасен. */
  static checkConfig(cfg) {
    const p = [];
    const nom = cfg.nominalPerEgg, a = cfg.active, caps = cfg.caps;
    if (a.floor + a.span > nom) p.push(`активный максимум ${a.floor + a.span} > номинала ${nom}`);
    if (a.floor < 0 || a.span < 0) p.push('отрицательный floor/span');
    // CRUSHER-YIELD50 (Олег 02.12.2026): mode 'caught' — сколько полезных поймал, столько чешуек, но не меньше пола
    if (a.mode != null && a.mode !== 'caught' && a.mode !== 'curve') p.push(`active.mode=${a.mode}`);
    if (a.mode === 'caught' && a.floor + a.span !== nom) p.push('caught: floor+span должно быть = номиналу (подсказка «от floor до floor+span»)');
    // CRUSHER-YIELD80 (Олег 02.12.2026): только 'caught'; пол партии = max(floor, авто-выход игрока) — руками не хуже авто
    if (a.mode !== 'caught') p.push(`active.mode=${a.mode}: нужен 'caught'`);
    if (a.floorFromAuto !== true) p.push('active.floorFromAuto должен быть true (руками не хуже авто)');
    if (cfg.assemble.totalCost <= nom) p.push(`сборка ${cfg.assemble.totalCost} ≤ номинала: цикл дробить-собирать в плюс`);
    if (Math.round(cfg.assemble.cost * (1 + cfg.assemble.feePct)) !== cfg.assemble.totalCost) p.push('assemble.totalCost ≠ cost·(1+fee)');
    for (const b of BRANCHES) {
      const br = cfg.branches[b];
      if (!br || br.values.length !== caps.maxLevel || br.costs.length !== caps.maxLevel) { p.push(`${b}: нужно ${caps.maxLevel} значений и цен`); continue; }
      if (br.costs[0] !== 0) p.push(`${b}: costs[0] должен быть 0`);
      for (let i = 1; i < br.values.length; i++) {
        if (!(br.values[i] > br.values[i - 1])) p.push(`${b}: values не растут на ур.${i + 1}`);
        if (!(br.costs[i] > 0) || !Number.isInteger(br.costs[i])) p.push(`${b}: плохая цена ур.${i + 1}`);
      }
    }
    const m = cfg.branches.master?.values || [];
    // CRUSHER-YIELD80: авто ≤ caps.maxAutoYield < номинал < сборка; пол партии (floorFor) ≥ авто и ≥ floor на каждом уровне «Мастера»
    if (!(m[0] > 0)) p.push('авто-выход должен быть > 0');
    if (m[m.length - 1] > caps.maxAutoYield) p.push('авто-выход выше caps.maxAutoYield');
    if (!(caps.maxAutoYield < nom)) p.push(`авто (${caps.maxAutoYield}) должно быть меньше номинала ${nom}`);
    m.forEach((v, i) => { const f = CrusherEngine.floorFor(cfg, i + 1); if (!(f >= v && f >= a.floor && f <= nom)) p.push(`пол партии ${f} на ур.${i + 1} (авто ${v})`); });
    if (!(caps.activeAvgYield >= a.floor && caps.activeAvgYield <= nom)) p.push('activeAvgYield вне [пол, номинал]');
    const useful = (cfg.game?.phases || []).reduce((s, ph) => s + ph.scales + ph.runes, 0);
    if (useful !== 100) p.push(`полезных частиц ${useful}, нужно 100`);
    const tiers = cfg.tiers || [];
    if (!tiers.length) p.push('нет tiers');
    tiers.forEach((t, i) => {
      if (t.id !== i + 1) p.push(`tiers[${i}].id`);
      if (i === 0 && t.cost != null) p.push('первый облик должен быть бесплатным');
      if (i > 0 && (!t.cost || !(t.cap > tiers[i - 1].cap))) p.push(`облик ${t.id}: нет цены или потолок не растёт`);
      if (i > 0 && t.cost && !(t.cost.scales > 0)) p.push(`облик ${t.id}: нужна хоть какая-то цена в чешуйках`);
    });
    if (tiers.length && tiers[tiers.length - 1].cap !== caps.maxLevel) p.push('потолок последнего облика ≠ maxLevel');
    if (!(cfg.resourceRate?.wood > 0 && cfg.resourceRate?.ore > 0)) p.push('нет resourceRate');
    if (!(cfg.resourceSubstitutePremium >= 0)) p.push('нет resourceSubstitutePremium');
    for (const [b, br] of Object.entries(cfg.branchResources || {})) {
      if (b === 'master' && br) p.push('master оплачивается только чешуйками');
      if (!br) continue;
      if (br.res !== 'wood' && br.res !== 'ore') p.push(`${b}: res`);
      if (br.costs?.length !== caps.maxLevel || br.costs[0] !== 0) p.push(`${b}: ресурсные цены`);
    }
    tiers.forEach(t => { const f = t.fuelPerEgg; if (!f || !(f.wood >= 0 && f.ore >= 0)) p.push(`облик ${t.id}: fuelPerEgg`); });
    return p;
  }

  /** Проверка состояния игрока: целые неотрицательные балансы, уровни в пределах. */
  checkPlayer(/** @type {PlayerSlice} */ pl) {
    const p = [];
    for (const k of ['goldenEggs', 'goldScales']) {
      const v = /** @type {any} */ (pl)[k];
      if (!Number.isInteger(v) || v < 0) p.push(`${k}=${v}`);
    }
    const c = pl.crusher;
    if (c) {
      for (const b of BRANCHES) if (!Number.isInteger(c.levels[b]) || c.levels[b] < 1 || c.levels[b] > this.cfg.caps.maxLevel) p.push(`level.${b}=${c.levels[b]}`);
      if (!Number.isInteger(c.hopper) || c.hopper < 0 || c.hopper > this.stat('hopper', c.levels.hopper)) p.push(`hopper=${c.hopper}`);
      if (!(Number.isFinite(c.pending) && c.pending >= 0)) p.push(`pending=${c.pending}`);   // дробное: авто-выход 40.0–80.0
      if (!(c.carry >= 0 && c.carry < 1)) p.push(`carry=${c.carry}`);
      const t = c.tier ?? 1;
      if (!Number.isInteger(t) || t < 1 || t > this.cfg.tiers.length) p.push(`tier=${t}`);
      // CRUSHER-FUEL: топка — конечные неотрицательные числа
      for (const k of ['wood', 'ore']) { const v = c.fuel?.[k]; if (v != null && !(Number.isFinite(v) && v >= 0)) p.push(`fuel.${k}=${v}`); }
    }
    for (const k of ['wood', 'ore']) {
      const v = pl.feed?.[k];
      if (v != null && !(Number.isFinite(v) && v >= 0)) p.push(`feed.${k}=${v}`);
    }
    return p;
  }

  // ───────────────────────────── активная игра ─────────────────────────────
  /**
   * CRUSHER-YIELD80: пол активной партии для уровня «Мастера» = max(active.floor, авто-выход этого уровня) —
   * руками никогда не хуже авто. Мусор в level → ур.1. Статический: им же проверяет конфиг checkConfig.
   */
  static floorFor(cfg, level) {
    const a = cfg.active, m = cfg.branches?.master?.values || [];
    const L = Math.min(m.length, Math.max(1, Math.floor(Number(level)) || 1));
    const auto = m[L - 1];
    return a.floorFromAuto && auto > a.floor ? auto : a.floor;
  }
  /** Авто-выход «Мастера» уровня level (мусор → ур.1). */
  autoYield(level) { return this.stat('master', Math.min(this.cfg.caps.maxLevel, Math.max(1, Math.floor(Number(level)) || 1))); }
  /** Пол активной партии игрока с «Мастером» level. */
  activeFloor(level) { return CrusherEngine.floorFor(this.cfg, level); }

  /** Выход на одно яйцо при доле пойманного r (0..1); masterLevel — «Мастер» игрока на старте партии (задаёт пол). */
  activeYieldPerEgg(r, masterLevel = 1) {
    const a = this.cfg.active;
    const rr = Math.min(1, Math.max(0, Number.isFinite(r) ? r : 0));
    // CRUSHER-YIELD80: поймал 93 → 93; поймал 25 → пол max(50, авто игрока): «Мастер» 1 → 50, «Мастер» 30 → 80; максимум — номинал
    if (a.mode === 'caught') return Math.min(this.cfg.nominalPerEgg, Math.max(this.activeFloor(masterLevel), Math.round(this.cfg.nominalPerEgg * rr * 1e6) / 1e6));
    // дробное значение (номинал 100: 80.0…100.0); целые чешуйки — только в итоге партии (settleRun)
    return Math.min(this.cfg.nominalPerEgg, a.floor + a.span * Math.pow(rr, a.power));
  }

  /** Детерминированная волна по seed. Порядок вызовов PRNG: на каждый объект x, v, jitter. */
  generateWave(seed) {
    const g = this.cfg.game, rnd = mulberry32(seed);
    /** @type {WaveItem[]} */ const items = [];
    let id = 0;
    for (const ph of g.phases) {
      const n = ph.scales + ph.runes + ph.slags;
      /** @type {ItemType[]} */ const types = new Array(n).fill('scale');
      const place = (count, type, shift) => {
        for (let k = 0; k < count; k++) {
          let pos = Math.floor(((k + shift) * n) / count) % n;
          while (types[pos] !== 'scale') pos = (pos + 1) % n;
          types[pos] = type;
        }
      };
      place(ph.runes, 'rune', 0.5);
      place(ph.slags, 'slag', 0.3);
      const step = (ph.endTime - ph.startTime) / n;
      for (let i = 0; i < n; i++) {
        const type = types[i];
        const w = type === 'scale' ? g.items.scaleWidth : type === 'rune' ? g.items.runeWidth : g.items.slagWidth;
        const x = w / 2 + rnd() * (g.width - w);
        const v = ph.minSpeed + rnd() * (ph.maxSpeed - ph.minSpeed);
        const jitter = (rnd() - 0.5) * ph.jitterSec;
        const tSpawn = Math.max(0, ph.startTime + (i + 0.5) * step + jitter);
        const tCatch = tSpawn + (g.bowl.yPosition - g.spawnY) / v;
        items.push({ id: id++, type, x, v, tSpawn, tCatch, w });
      }
    }
    return items;
  }

  /**
   * Пересчёт партии по реплею. replay — x чаши через каждые game.replayStepSec (с t=0).
   * Сервер вызывает с tolerance из конфига; клиент для показа может передать 0.
   * @returns {{ok:boolean, reason?:string, caught:number, useful:number, r:number, score:number, maxCombo:number, caughtIds:number[]}}
   */
  replay(seed, replay, tolerancePx = this.cfg.game.bowl.tolerancePx) {
    const g = this.cfg.game, mech = g.mechanics, step = g.replayStepSec;
    const empty = { caught: 0, useful: 100, r: 0, score: 0, maxCombo: 0, caughtIds: [] };
    if (!Array.isArray(replay)) return { ok: false, reason: 'no_replay', ...empty };
    const need = Math.floor(g.gameDuration / step);
    if (replay.length < need * 0.95 || replay.length > need * 1.1 + 10) return { ok: false, reason: 'replay_length', ...empty };
    const maxDx = g.bowl.maxSpeedPxPerSec * step * 1.05 + 1;
    for (let i = 0; i < replay.length; i++) {
      const x = replay[i];
      if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > g.width) return { ok: false, reason: 'replay_value', ...empty };
      if (i && Math.abs(x - replay[i - 1]) > maxDx) return { ok: false, reason: 'bowl_teleport', ...empty };
    }
    const bowlAt = (t) => {
      const f = t / step, i = Math.floor(f);
      if (i >= replay.length - 1) return replay[replay.length - 1];
      return replay[i] + (replay[i + 1] - replay[i]) * (f - i);
    };
    const items = this.generateWave(seed).sort((a, b) => a.tCatch - b.tCatch || a.id - b.id);
    let shrinkUntil = -1, magnetUntil = -1, caught = 0, useful = 0, score = 0, streak = 0, maxCombo = 0;
    const caughtIds = [];
    for (const it of items) {
      if (it.type !== 'slag') useful++;
      const bw = g.bowl.width * (it.tCatch < shrinkUntil ? 1 - mech.slagPenalty.bowlShrinkPercent : 1);
      let radius = bw / 2 + it.w / 2 + tolerancePx;
      if (it.type === 'scale' && it.tCatch < magnetUntil) radius = Math.max(radius, mech.magnetRadiusPx);
      const hit = Math.abs(it.x - bowlAt(it.tCatch)) <= radius;
      if (it.type === 'slag') {
        if (hit) { shrinkUntil = it.tCatch + mech.slagPenalty.durationSec; streak = 0; score = Math.max(0, score - mech.slagPenalty.scoreDrop); caughtIds.push(it.id); }
        continue;
      }
      if (!hit) { streak = 0; continue; }
      caught++; caughtIds.push(it.id);
      if (it.type === 'rune') magnetUntil = it.tCatch + mech.magnetDurationSec;
      const mult = Math.min(mech.combo.maxMultiplier, 1 + mech.combo.multiplierStep * streak);
      score += Math.round(mech.combo.baseScore * mult);
      streak++; maxCombo = Math.max(maxCombo, streak);
    }
    return { ok: true, caught, useful, r: useful ? caught / useful : 0, score, maxCombo, caughtIds };
  }

  /** CRUSHER-YIELD80: пол партии и чей он — 'auto' (авто игрока выше active.floor) или 'min'. */
  _floorInfo(masterLevel) { const floor = this.activeFloor(masterLevel); return { floor, floorBy: floor > this.cfg.active.floor ? 'auto' : 'min' }; }

  /**
   * Итог активной партии на N яиц (сервер). Брошенная/битая партия = пол.
   * CRUSHER-YIELD80: masterLevel — уровень «Мастера», зафиксированный сервером при старте партии (не от клиента).
   */
  settleRun(seed, eggs, replay, masterLevel = 1) {
    const n = Math.floor(eggs);
    if (!(n >= 1 && n <= this.cfg.caps.maxEggsPerRun)) throw new Error('bad_eggs');
    const res = this.replay(seed, replay);
    const exact = this.activeYieldPerEgg(res.ok ? res.r : 0, masterLevel);
    const scales = Math.floor(exact * n + 1e-9);
    return { ...res, perEgg: Math.round(exact * 10) / 10, scales, burned: this.cfg.nominalPerEgg * n - scales, ...this._floorInfo(masterLevel) };
  }

  /** Партия не завершена за abandonAfterSec — засчитать пол: max(50, авто игрока). */
  settleAbandoned(eggs, masterLevel = 1) {
    const exact = this.activeYieldPerEgg(0, masterLevel), scales = Math.floor(exact * eggs + 1e-9);
    return { perEgg: Math.round(exact * 10) / 10, scales, burned: this.cfg.nominalPerEgg * eggs - scales, ...this._floorInfo(masterLevel) };
  }

  // ─────────────────────────── прокачка и офлайн ───────────────────────────
  /** @param {'speed'|'hopper'|'master'} branch */
  stat(branch, level) { return this.cfg.branches[branch].values[level - 1]; }
  /** Цена перехода с level на level+1 (null — максимум). */
  nextCost(branch, level) { return level >= this.cfg.caps.maxLevel ? null : this.cfg.branches[branch].costs[level]; }

  /** @returns {CrusherState} */
  newState(now) { return { levels: { speed: 1, hopper: 1, master: 1 }, hopper: 0, carry: 0, pending: 0, lastTick: now, lastVisit: now, tier: 1, fuel: { wood: 0, ore: 0 }, fuelMigrated: true }; }   // CRUSHER-FUEL: топка пустая, переход не нужен

  // ─────────────────────────── облики и ресурсы ───────────────────────────
  tierOf(/** @type {CrusherState} */ s) { return Math.min(this.cfg.tiers.length, Math.max(1, s?.tier ?? 1)); }
  /** Потолок уровней веток для облика. */
  capOf(/** @type {CrusherState} */ s) { return this.cfg.tiers[this.tierOf(s) - 1].cap; }
  /** Описание следующего облика или null (максимум). */
  nextTier(/** @type {CrusherState} */ s) { return this.cfg.tiers[this.tierOf(s)] || null; }

  /** Ресурсы → чешуйки с надбавкой (оплата без Crownville 1.0). */
  substituteScales(wood, ore) {
    const r = this.cfg.resourceRate, k = 1 + this.cfg.resourceSubstitutePremium;
    return Math.ceil((wood / r.wood + ore / r.ore) * k);
  }

  /**
   * Цена уровня ветки: чешуйки по branches.*.costs + ресурс по branchResources (бункер — дерево, скорость — руда,
   * мастер — только чешуйки). payWith='scales' — ресурс чешуйками по resourceRate с надбавкой.
   * @param {'speed'|'hopper'|'master'} branch @param {PayWith} payWith @returns {Price|null}
   */
  upgradePrice(branch, level, payWith = 'resources') {
    const base = this.nextCost(branch, level);
    if (base == null) return null;
    /** @type {Price} */ const price = { scales: base, wood: 0, ore: 0 };
    const br = this.cfg.branchResources?.[branch];
    const amount = br ? br.costs[level] : 0;
    if (amount) {
      if (payWith === 'scales') price.scales += this.substituteScales(br.res === 'wood' ? amount : 0, br.res === 'ore' ? amount : 0);
      else price[/** @type {'wood'|'ore'} */ (br.res)] = amount;
    }
    return price;
  }

  /** Топливо жерновов на одно яйцо для облика (дерево — тепло, руда — уголь). */
  fuelPerEgg(/** @type {CrusherState} */ s) { return this.cfg.tiers[this.tierOf(s) - 1].fuelPerEgg; }
  /** CRUSHER-FUEL: что лежит в топке дробилки (у старых дробилок поля нет = 0/0). Новая копия. */
  fuelOf(/** @type {CrusherState} */ s) { const f = s?.fuel || {}; return { wood: Math.max(0, Number(f.wood) || 0), ore: Math.max(0, Number(f.ore) || 0) }; }
  /** CRUSHER-FUEL: на сколько яиц хватит топки при текущем облике (null — облик топлива не ест). */
  fuelEggs(/** @type {CrusherState} */ s) {
    const f = this.fuelPerEgg(s), h = this.fuelOf(s);
    const n = Math.min(f.wood ? Math.floor(h.wood / f.wood) : Infinity, f.ore ? Math.floor(h.ore / f.ore) : Infinity);
    return Number.isFinite(n) ? n : null;
  }
  /**
   * CRUSHER-FUEL, мягкий переход (Олег 02.12.2026): один раз на игрока (crusher.fuelMigrated). У дробилки, созданной до
   * топки (нет поля fuel), — перенести из рациона в топку ровно fuelPerEgg(облик) × яйца в бункере, но не больше целой части
   * рациона (что есть — то и переносим). Есть fuel, но нет флага — только флаг. Нет crusher или флаг стоит — ничего.
   * @returns {{pl: PlayerSlice, moved: {wood:number, ore:number}|null}}
   */
  migrateFuel(/** @type {PlayerSlice} */ pl) {
    const c = pl?.crusher;
    if (!c || typeof c !== 'object' || c.fuelMigrated) return { pl, moved: null };
    if (c.fuel != null) return { pl: { ...pl, crusher: { ...c, fuelMigrated: true } }, moved: null };
    const f = this.fuelPerEgg(c), n = Math.max(0, Math.floor(Number(c.hopper) || 0));
    const feed = { ...(pl.feed || {}) };
    const wood = Math.max(0, Math.min(f.wood * n, Math.floor(Number(feed.wood) || 0)));
    const ore = Math.max(0, Math.min(f.ore * n, Math.floor(Number(feed.ore) || 0)));
    if (wood) feed.wood = (Number(feed.wood) || 0) - wood;
    if (ore) feed.ore = (Number(feed.ore) || 0) - ore;
    return { pl: { ...pl, ...(wood || ore ? { feed } : {}), crusher: { ...c, fuel: { wood, ore }, fuelMigrated: true } }, moved: { wood, ore } };
  }

  /** Цена топлива на партию из eggs яиц. payWith='scales' — топливо чешуйками с надбавкой. @returns {Price} */
  fuelPrice(/** @type {CrusherState} */ s, eggs, /** @type {PayWith} */ payWith = 'resources') {
    const f = this.fuelPerEgg(s), wood = f.wood * eggs, ore = f.ore * eggs;
    return payWith === 'scales' ? { scales: this.substituteScales(wood, ore), wood: 0, ore: 0 } : { scales: 0, wood, ore };
  }

  /**
   * Старт активной партии (сервер): списывает яйца и топливо жерновов. Без топлива жернова не крутятся
   * (not_enough_wood / not_enough_ore) — либо платить топливо чешуйками (payWith='scales').
   */
  startRun(/** @type {PlayerSlice} */ pl, eggs, now, /** @type {PayWith} */ payWith = 'resources') {
    const n = Math.floor(eggs);
    if (!(n >= 1 && n <= this.cfg.caps.maxEggsPerRun)) throw new Error('bad_eggs');
    if (payWith !== 'resources' && payWith !== 'scales') throw new Error('bad_pay');
    const { pl: p } = this._withState(pl, now);
    if (p.goldenEggs < n) throw new Error('not_enough_eggs');
    const fuel = this.fuelPrice(p.crusher, n, payWith);
    const paid = this._pay(p, fuel);
    return { ...this._ok({ ...paid, goldenEggs: paid.goldenEggs - n }), fuel };
  }

  /** Цена перестройки в следующий облик. @param {PayWith} payWith @returns {Price|null} */
  rebuildPrice(/** @type {CrusherState} */ s, payWith = 'resources') {
    const t = this.nextTier(s);
    if (!t) return null;
    const c = t.cost;
    if (payWith === 'scales') return { scales: c.scales + this.substituteScales(c.wood, c.ore), wood: 0, ore: 0 };
    return { scales: c.scales, wood: c.wood, ore: c.ore };
  }

  /**
   * Списать цену; бросает not_enough_scales / not_enough_wood / not_enough_ore.
   * CRUSHER-FUEL (Олег 02.12.2026): дерево и руда — только из ТОПКИ дробилки (crusher.fuel); рацион (feed) не трогается.
   */
  _pay(/** @type {PlayerSlice} */ p, /** @type {Price} */ price) {
    const fuel = this.fuelOf(p.crusher);
    if (p.goldScales < price.scales) throw new Error('not_enough_scales');
    if (price.wood && fuel.wood < price.wood) throw new Error('not_enough_wood');
    if (price.ore && fuel.ore < price.ore) throw new Error('not_enough_ore');
    if (price.wood) fuel.wood -= price.wood;
    if (price.ore) fuel.ore -= price.ore;
    return { ...p, goldScales: p.goldScales - price.scales, ...(price.wood || price.ore ? { crusher: { ...p.crusher, fuel } } : {}) };
  }

  /** Перестроить дробилку в следующий облик (ресурсы и чешуйки сгорают). */
  rebuild(/** @type {PlayerSlice} */ pl, now, /** @type {PayWith} */ payWith = 'resources') {
    const { pl: p } = this._withState(pl, now);
    const price = this.rebuildPrice(p.crusher, payWith);
    if (!price) throw new Error('max_tier');
    const paid = this._pay(p, price);
    return { ...this._ok({ ...paid, crusher: { ...paid.crusher, tier: this.tierOf(p.crusher) + 1 } }), cost: price };
  }

  /**
   * Офлайн-прогресс: бункер мелется со скоростью speed яиц/ч по выходу master, но не дольше
   * offline.maxHours после последнего захода. Чистая функция — возвращает новое состояние.
   * @param {CrusherState} s
   */
  tick(s, now, { visit = true, feed = /** @type {Feed} */ ({}) } = {}) {
    const st = { ...s, levels: { ...s.levels } };
    const fd = this.fuelOf(s);   // CRUSHER-FUEL: авто жжёт только топку; feed (рацион) не читается и возвращается как был
    const end = Math.min(now, st.lastVisit + this.cfg.offline.maxHours * HOUR);
    const hours = Math.max(0, end - st.lastTick) / HOUR;
    let ground = 0, fuelWood = 0, fuelOre = 0, outOfFuel = false;
    if (st.hopper > 0 && hours > 0) {
      const progress = st.carry + hours * this.stat('speed', st.levels.speed);
      // топливо: каждое яйцо авто-режима сжигает дерево и руду по облику; кончилось — дробилка встала
      const f = this.fuelPerEgg(st);
      const byFuel = Math.min(f.wood ? Math.floor((fd.wood || 0) / f.wood) : Infinity, f.ore ? Math.floor((fd.ore || 0) / f.ore) : Infinity);
      const want = Math.min(st.hopper, Math.floor(progress));
      ground = Math.min(want, byFuel);
      outOfFuel = ground < want;
      fuelWood = ground * f.wood; fuelOre = ground * f.ore;
      if (fuelWood) fd.wood = (fd.wood || 0) - fuelWood;
      if (fuelOre) fd.ore = (fd.ore || 0) - fuelOre;
      st.hopper -= ground;
      st.carry = st.hopper > 0 && !outOfFuel ? progress - Math.floor(progress) : 0;
      st.pending = Math.round((st.pending + ground * this.stat('master', st.levels.master)) * 100) / 100;
    } else if (st.hopper === 0) st.carry = 0;
    if (fuelWood || fuelOre) st.fuel = fd;   // CRUSHER-FUEL
    st.lastTick = Math.max(st.lastTick, now);
    if (visit) st.lastVisit = now;
    return { state: st, feed: { ...feed }, fuel: this.fuelOf(st), ground, fuelWood, fuelOre, outOfFuel,
      burned: ground * (this.cfg.nominalPerEgg - this.stat('master', st.levels.master)) };
  }

  /** Сколько часов до пустого бункера / до остановки по 12 ч (для таймера в интерфейсе). */
  eta(/** @type {CrusherState} */ s, now) {
    const sp = this.stat('speed', s.levels.speed);
    const emptyAt = s.hopper > 0 ? now + ((s.hopper - s.carry) / sp) * HOUR : now;
    const stopAt = s.lastVisit + this.cfg.offline.maxHours * HOUR;
    return { emptyAt, stopAt, runsUntil: Math.min(emptyAt, stopAt) };
  }

  // ───────── операции над игроком (чистые: вход — копия, выход — новая копия или ошибка) ─────────
  /** @param {PlayerSlice} pl */
  _withState(pl, now) {
    pl = this.migrateFuel(pl).pl;   // CRUSHER-FUEL: мягкий переход старой дробилки — до tick, чтобы авто не встало
    const base = pl.crusher || this.newState(now);
    const t = this.tick(base, now);   // CRUSHER-FUEL: авто жжёт топку (crusher.fuel), рацион не трогаем
    return { pl: { ...pl, crusher: t.state }, ground: t.ground, burned: t.burned,
      fuelWood: t.fuelWood, fuelOre: t.fuelOre, outOfFuel: t.outOfFuel };
  }

  /**
   * CRUSHER-FUEL: «Подкинуть в топку» — перенос дерева и руды из рациона (feed) в топку дробилки (crusher.fuel).
   * Только в одну сторону. wood/ore — целые ≥ 0, хотя бы одно > 0, не больше целой части рациона.
   * Перед переносом досчитывается офлайн-помол (старой топкой). Бросает bad_amount / not_enough_feed_wood / not_enough_feed_ore.
   */
  stoke(/** @type {PlayerSlice} */ pl, wood, ore, now) {
    for (const v of [wood, ore]) if (!Number.isSafeInteger(v) || v < 0) throw new Error('bad_amount');
    if (wood + ore < 1) throw new Error('bad_amount');
    const { pl: p } = this._withState(pl, now);
    const feed = { ...(p.feed || {}) };
    if (wood > Math.floor(Number(feed.wood) || 0)) throw new Error('not_enough_feed_wood');
    if (ore > Math.floor(Number(feed.ore) || 0)) throw new Error('not_enough_feed_ore');
    const fuel = this.fuelOf(p.crusher);
    if (wood) { feed.wood = (Number(feed.wood) || 0) - wood; fuel.wood += wood; }
    if (ore) { feed.ore = (Number(feed.ore) || 0) - ore; fuel.ore += ore; }
    return { ...this._ok({ ...p, feed, crusher: { ...p.crusher, fuel } }), moved: { wood, ore } };
  }

  /** Загрузить яйца в бункер (яйца списываются сразу). */
  loadHopper(/** @type {PlayerSlice} */ pl, count, now) {
    const { pl: p } = this._withState(pl, now);
    const n = Math.floor(count), cap = this.stat('hopper', p.crusher.levels.hopper);
    if (!(n >= 1)) throw new Error('bad_count');
    if (n > p.goldenEggs) throw new Error('not_enough_eggs');
    if (p.crusher.hopper + n > cap) throw new Error('hopper_full');
    return this._ok({ ...p, goldenEggs: p.goldenEggs - n, crusher: { ...p.crusher, hopper: p.crusher.hopper + n } });
  }

  /** Вынуть недомолотые яйца обратно. */
  unloadHopper(/** @type {PlayerSlice} */ pl, now) {
    const { pl: p } = this._withState(pl, now);
    const n = p.crusher.hopper;
    return this._ok({ ...p, goldenEggs: p.goldenEggs + n, crusher: { ...p.crusher, hopper: 0, carry: 0 } });
  }

  /** Забрать намолотое авто-режимом. */
  collect(/** @type {PlayerSlice} */ pl, now) {
    const { pl: p } = this._withState(pl, now);
    const got = Math.floor(p.crusher.pending + 1e-9);                 // целые чешуйки на баланс, дробный остаток копится
    const rest = Math.round((p.crusher.pending - got) * 100) / 100;
    return { ...this._ok({ ...p, goldScales: p.goldScales + got, crusher: { ...p.crusher, pending: rest } }), got };
  }

  /**
   * Купить уровень ветки (чешуйки и ресурсы сгорают). Перед покупкой досчитывается офлайн по старым уровням.
   * Потолок уровня задаёт облик (tier_cap → нужна перестройка).
   */
  upgrade(/** @type {PlayerSlice} */ pl, /** @type {'speed'|'hopper'|'master'} */ branch, now, /** @type {PayWith} */ payWith = 'resources') {
    if (!BRANCHES.includes(branch)) throw new Error('bad_branch');
    if (payWith !== 'resources' && payWith !== 'scales') throw new Error('bad_pay');
    const { pl: p } = this._withState(pl, now);
    const lvl = p.crusher.levels[branch];
    if (lvl >= this.cfg.caps.maxLevel) throw new Error('max_level');
    if (lvl >= this.capOf(p.crusher)) throw new Error('tier_cap');
    const price = /** @type {Price} */ (this.upgradePrice(branch, lvl, payWith));
    const paid = this._pay(p, price);
    return { ...this._ok({ ...paid, crusher: { ...paid.crusher, levels: { ...paid.crusher.levels, [branch]: lvl + 1 } } }), cost: price.scales, price };
  }

  /** Собрать count золотых яиц из чешуек (с пошлиной). */
  assemble(/** @type {PlayerSlice} */ pl, count) {
    const n = Math.floor(count), price = this.cfg.assemble.totalCost * n;
    if (!(n >= 1)) throw new Error('bad_count');
    if (pl.goldScales < price) throw new Error('not_enough_scales');
    return { ...this._ok({ ...pl, goldScales: pl.goldScales - price, goldenEggs: pl.goldenEggs + n }), cost: price };
  }

  _ok(pl) {
    const bad = this.checkPlayer(pl);
    if (bad.length) throw new Error('invariant: ' + bad.join(', '));
    return { player: pl };
  }
}

export default CrusherEngine;
