// CRUSHER: «Изумрудные жернова» — игровой экран на Canvas 2D (диздок 01.12.2026, арт v2).
// Логическое поле 390×844, масштаб под экран. Волна — generateWave(seed) общего движка (@crusher = server/crusher),
// позиция частицы аналитическая y = spawnY + v·(t − tSpawn); spawnY = выход лотка дробилки. Перед tSpawn частица
// 0.35 с летит декоративной дугой из лотка в свою точку (только картинка, реплей и генератор не трогает).
// Чаша следует за пальцем (lerp, не быстрее maxSpeed). Реплей — x чаши каждые replayStepSec игрового времени.
// Поймано или нет — логика движка с допуском 0; итог (выход, чешуйки) — только из ответа сервера.
// Дробилка — слои арта v2 (art2/layout.json): шестерни → окно → 2 валка → корпус → свечение → яйцо → кромка.
import React, { useEffect, useRef, useState } from 'react';
import { tg } from './api.js';
import { t } from './i18n.jsx';
import { CrusherEngine } from '@crusher/crusherEngine.mjs';
import CFG from '@crusher/economy_config.json';

export const CR_CFG = CFG;
export const crEngine = new CrusherEngine(CFG);

const AV = '?v=cr3';
const A2 = (n) => `/art2/${n}.webp${AV}`;
// Облики дробилки по ступеням (tier 1..5): art2/tiers/<tier>/ с теми же именами слоёв; нет файла — art2/.
const TIER_LAYERS = ['crusher_body', 'crusher_rim', 'crusher_roller', 'crusher_gear', 'crusher_window_bg', 'crusher_glow'];
export const TIER_NAMES = { 1: 'wood', 2: 'iron', 3: 'bronze', 4: 'stone', 5: 'gold' };
const tierSrcs = (tier, n) => {
  const tt = Math.max(1, Math.min(5, Math.floor(Number(tier) || 1)));
  return [`/art2/tiers/${TIER_NAMES[tt]}/${n}.webp${AV}`, A2(n)];
};
export const tierBodySrc = (tier) => tierSrcs(tier, 'crusher_body')[0];
export const CR_ART = {
  crusher: A2('crusher_body'), body: A2('crusher_body'), rim: A2('crusher_rim'), roller: A2('crusher_roller'), gear: A2('crusher_gear'),
  glow: A2('crusher_glow'), window: A2('crusher_window_bg'), bg: A2('game_bg'), bowl: A2('bowl'), bowlGlow: A2('bowl_glow'),
  rune: A2('rune'), slag: A2('slag'), slagAlt: A2('slag_alt'), scale: '/art/ui/crown.webp?v=cr4', scaleSmall: '/art/ui/crown.webp?v=cr4' /* COINS-2212: падают монетки CROWN */, sparkle: A2('scale_sparkle'),
  crack1: A2('egg_crack1'), crack2: A2('egg_crack2'), egg: '/art/egg_gold.png?v=6',
};

export const crHaptic = (kind) => {
  try {
    const h = tg?.HapticFeedback;
    if (!h) return;
    if (kind === 'error' || kind === 'success' || kind === 'warning') h.notificationOccurred(kind);
    else h.impactOccurred(kind);
  } catch {}
};

// ───────── звук: WebAudio-синтез, без файлов ─────────
let AC = null, NOISE = null;
export function crAudioUnlock() {
  try {
    if (!AC) { const C = window.AudioContext || window.webkitAudioContext; if (C) AC = new C(); }
    if (AC && AC.state === 'suspended') AC.resume();
  } catch {}
}
function tone(f, dur, type = 'sine', vol = 0.12, slide) {
  if (!AC || AC.state !== 'running') return;
  try {
    const t0 = AC.currentTime, o = AC.createOscillator(), g = AC.createGain();
    o.type = type; o.frequency.setValueAtTime(f, t0);
    if (slide) o.frequency.exponentialRampToValueAtTime(slide, t0 + dur);
    g.gain.setValueAtTime(vol, t0); g.gain.exponentialRampToValueAtTime(0.0008, t0 + dur);
    o.connect(g).connect(AC.destination); o.start(t0); o.stop(t0 + dur + 0.03);
  } catch {}
}
function noise(dur, vol = 0.15) {
  if (!AC || AC.state !== 'running') return;
  try {
    if (!NOISE) { NOISE = AC.createBuffer(1, AC.sampleRate * 0.5, AC.sampleRate); const d = NOISE.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; }
    const s = AC.createBufferSource(), g = AC.createGain(), f = AC.createBiquadFilter();
    f.type = 'lowpass'; f.frequency.value = 600; s.buffer = NOISE;
    const t0 = AC.currentTime; g.gain.setValueAtTime(vol, t0); g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    s.connect(f).connect(g).connect(AC.destination); s.start(t0); s.stop(t0 + dur);
  } catch {}
}
const sfx = {
  ding: (c) => { const f = 1050 * Math.pow(1.035, Math.min(c, 20)); tone(f, 0.16, 'sine', 0.1); tone(f * 2.01, 0.1, 'triangle', 0.03); },
  slag: () => { tone(120, 0.28, 'square', 0.08, 45); noise(0.25, 0.2); },
  rune: () => { tone(380, 0.55, 'sine', 0.1, 1500); tone(760, 0.4, 'triangle', 0.04, 2400); },
  beep: (hi) => tone(hi ? 990 : 520, hi ? 0.3 : 0.14, 'square', 0.06),
  crack: () => tone(260 + Math.random() * 160, 0.05, 'triangle', 0.05),
  pop: () => { noise(0.14, 0.1); tone(180, 0.25, 'sawtooth', 0.04, 60); },
  fountain: () => { tone(520, 0.9, 'sine', 0.08, 1400); tone(780, 0.7, 'triangle', 0.04, 2100); noise(0.5, 0.06); },
};

// ───────── картинки и спрайты ─────────
const IMG = {};
function img(src) {
  if (Array.isArray(src)) return imgChain(src);
  if (!IMG[src]) { const i = new Image(); i.decoding = 'async'; i.src = src; IMG[src] = i; }
  return IMG[src];
}
// первая загрузившаяся картинка из списка (облик ступени → общий art2)
function imgChain(srcs) {
  const key = srcs.join('|');
  if (!IMG[key]) {
    const i = new Image(); i.decoding = 'async'; let n = 0;
    i.onerror = () => { n += 1; if (n < srcs.length) i.src = srcs[n]; };
    i.src = srcs[0]; IMG[key] = i;
  }
  return IMG[key];
}
const ready = (i) => i && i.complete && i.naturalWidth > 0;
function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.ceil(w)); c.height = Math.max(1, Math.ceil(h)); return c; }
// Спрайт в пиксельном размере экрана (k = масштаб×dpr): в кадре — 1:1 drawImage, без градиентов и shadowBlur.
function spriteK(w, h, k, draw) {
  const c = canvasOf(w * k, h * k); const x = c.getContext('2d'); x.scale(k, k); draw(x, w, h); c.lw = w; c.lh = h; return c;
}
const imgSprite = (im, w, h, k) => spriteK(w, h, k, (c) => c.drawImage(im, 0, 0, w, h));
// Заранее повёрнутые кадры: в кадре рисуем без поворота (на слабых телефонах поворот картинки дорогой).
function rotFrames(sp, n, a0, a1) {
  const out = [];
  const d = Math.ceil(Math.hypot(sp.width, sp.height)), ld = Math.hypot(sp.lw, sp.lh);
  for (let i = 0; i < n; i++) {
    const a = a0 + ((a1 - a0) * i) / (n - (a1 - a0 >= 6.28 ? 0 : 1));
    const c = canvasOf(d, d), x = c.getContext('2d');
    x.translate(d / 2, d / 2); x.rotate(a); x.drawImage(sp, -sp.width / 2, -sp.height / 2);
    c.lw = ld; c.lh = ld; out.push(c);
  }
  return out;
}
function halo(k, size, rgb, a0 = 0.9) {
  return spriteK(size, size, k, (c) => {
    const g = c.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, `rgba(${rgb},${a0})`); g.addColorStop(0.45, `rgba(${rgb},${a0 * 0.4})`); g.addColorStop(1, `rgba(${rgb},0)`);
    c.fillStyle = g; c.fillRect(0, 0, size, size);
  });
}

const W = CFG.game.width, H = CFG.game.height;
const G = CFG.game, MECH = G.mechanics, STEP = G.replayStepSec, NEED = Math.floor(G.gameDuration / STEP);
const BOWL_Y = G.bowl.yPosition, HALF = G.bowl.width / 2;
const MAX_V = G.bowl.maxSpeedPxPerSec * 0.93;   // запас к проверке сервера (×1.05)
const COUNTDOWN = 3;

// ───────── геометрия дробилки (art2/layout.json, координаты корпуса 600×664) ─────────
// Олег 01.12: корпус ~230 px, верх 6 px → лоток на y≈251 (= game.spawnY в economy_config.json)
const BW = 230, BS = BW / 600, BX0 = (W - BW) / 2, BY0 = 6, BH = 664 * BS;
const bx = (x) => BX0 + x * BS, by = (y) => BY0 + y * BS;
const THROAT = { x: bx(300), y: by(104) }, EGG_CLIP_Y = by(245), EGG_W = 186 * BS * 0.82;
const CHUTE = { x: bx(300), y: by(638) };
const ROLLERS = [{ x: bx(237), y: by(404), r: 70 * BS, dir: 1, ph: 0 }, { x: bx(363), y: by(404), r: 70 * BS, dir: -1, ph: (15 * Math.PI) / 180 }];
const GEARS = [{ x: bx(18), y: by(372), r: 95 * BS, dir: 1 }, { x: bx(582), y: by(372), r: 95 * BS, dir: -1 }];
const WIN_BG = { x: bx(147), y: by(337), w: 306 * BS, h: 134 * BS };
const GLOW_WIN = { x: bx(300), y: by(404), s: 406 * BS }, GLOW_THROAT = { x: bx(300), y: by(104), s: 302 * BS };
const PIVOT = { x: bx(300), y: BY0 + BH };   // корпус «оседает» к низу
const FIRE = { x: bx(300), y: by(560), w: 200 * BS };   // топка: низ корпуса над лотком
const BOWL_DW = 132, BOWL_DH = BOWL_DW * (200 / 360), BOWL_TOP = BOWL_Y - BOWL_DH * 0.24;
const ARC_T = 0.35;   // декоративный вылет ловимой частицы из лотка
const DECO_MAX = 80;
const HUD_Y = Math.round(BY0 + BH + 22);

// CRUSHER-YIELD80: floor — пол партии этого игрока (с сервера: 50 или его авто)
export default function CrusherGame({ seed, eggs, tier = 5, floor, onFinish, onQuit }) {
  const wrapRef = useRef(null);
  const cvRef = useRef(null);
  const [ask, setAsk] = useState(false);
  const finishRef = useRef(onFinish);
  finishRef.current = onFinish;

  useEffect(() => {
    const cv = cvRef.current, wrap = wrapRef.current;
    // фон — CSS-картинкой под прозрачным canvas: не перерисовываем 0.7 Мпикс фона каждый кадр
    let ctx = cv.getContext('2d');
    cv.style.background = `linear-gradient(180deg, rgba(0,0,0,0) 55%, rgba(0,0,0,.45) 100%), url('${CR_ART.bg}') center / 100% 100% no-repeat, #0b1610`;
    const art = {}; for (const [kk, v] of Object.entries(CR_ART)) art[kk] = img(v);
    // слои дробилки — по облику ступени
    const L = Object.fromEntries(TIER_LAYERS.map((n) => [n, img(tierSrcs(tier, n))]));
    art.body = L.crusher_body; art.rim = L.crusher_rim; art.roller = L.crusher_roller; art.gear = L.crusher_gear; art.window = L.crusher_window_bg; art.glow = L.crusher_glow;
    let scale = 1, dpr = 1, k = 1, spr = {}, lowQ = false, slowSec = 0;
    const fit = () => {
      const r = wrap.getBoundingClientRect();
      scale = Math.min(r.width / W, r.height / H);
      // 1.5 — компромисс чёткость/скорость; слабый телефон (<50 к/с) сам переходит на 1.0
      dpr = lowQ ? 1 : Math.min(1.5, window.devicePixelRatio || 1);
      k = scale * dpr;
      cv.style.width = `${W * scale}px`; cv.style.height = `${H * scale}px`;
      cv.width = Math.round(W * k); cv.height = Math.round(H * k);
      spr = { k };   // пересобираются лениво под новый масштаб
    };
    fit();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null;
    ro?.observe(wrap);

    // спрайты: делаем, как только картинка загрузилась; до того — простые фолбэки
    const lazy = () => {
      const s = spr;
      if (!s.body && ready(art.body)) s.body = imgSprite(art.body, BW, BH, k);
      if (!s.rim && ready(art.rim)) s.rim = imgSprite(art.rim, BW, BH, k);
      if (!s.win && ready(art.window)) s.win = imgSprite(art.window, WIN_BG.w, WIN_BG.h, k);
      if (!s.roller && ready(art.roller)) s.roller = imgSprite(art.roller, ROLLERS[0].r * 2, ROLLERS[0].r * 2, k);
      if (!s.gear && ready(art.gear)) s.gear = imgSprite(art.gear, GEARS[0].r * 2, GEARS[0].r * 2, k);
      if (!s.glow && ready(art.glow)) s.glow = imgSprite(art.glow, GLOW_WIN.s, GLOW_WIN.s, k);
      if (!s.bowl && ready(art.bowl)) {
        s.bowl = imgSprite(art.bowl, BOWL_DW, BOWL_DH, k);
        s.bowlRed = spriteK(BOWL_DW, BOWL_DH, k, (c) => { c.drawImage(art.bowl, 0, 0, BOWL_DW, BOWL_DH); c.globalCompositeOperation = 'source-atop'; c.fillStyle = 'rgba(220,40,30,.45)'; c.fillRect(0, 0, BOWL_DW, BOWL_DH); });
      }
      if (!s.bowlGlow && ready(art.bowlGlow)) s.bowlGlow = imgSprite(art.bowlGlow, BOWL_DW * 1.1, BOWL_DW * 1.1 * (160 / 360), k);
      if (!s.scale && ready(art.scale)) { s.scale = imgSprite(art.scale, 28, 28, k); s.scaleRot = rotFrames(s.scale, 9, -0.5, 0.5); }
      if (!s.scaleSmall && ready(art.scaleSmall)) { s.scaleSmall = imgSprite(art.scaleSmall, 16, 16, k); s.smallRot = rotFrames(s.scaleSmall, 12, 0, 2 * Math.PI); }
      if (s.rune && !s.runeRot) s.runeRot = rotFrames(s.rune, 9, -0.25, 0.25);
      if (s.slag && !s.slagRot) s.slagRot = rotFrames(s.slag, 16, 0, 2 * Math.PI);
      if (s.slagAlt && !s.slagAltRot) s.slagAltRot = rotFrames(s.slagAlt, 16, 0, 2 * Math.PI);
      if (!s.sparkle && ready(art.sparkle)) s.sparkle = imgSprite(art.sparkle, 26, 26, k);
      if (!s.rune && ready(art.rune)) s.rune = imgSprite(art.rune, 36, 36, k);
      if (!s.slag && ready(art.slag)) s.slag = imgSprite(art.slag, 38, 38, k);
      if (!s.slagAlt && ready(art.slagAlt)) s.slagAlt = imgSprite(art.slagAlt, 38, 38, k);
      for (const [key, im] of [['egg', art.egg], ['crack1', art.crack1], ['crack2', art.crack2]]) {
        if (!s[key] && ready(im)) s[key] = imgSprite(im, EGG_W, EGG_W * (im.naturalHeight / im.naturalWidth), k);
      }
      if (!s.runeHalo) s.runeHalo = halo(k, 84, '70,150,255');
      if (!s.slagHalo) s.slagHalo = halo(k, 70, '90,255,60', 0.55);
      if (!s.magnet) {
        s.magnet = spriteK(MECH.magnetRadiusPx * 2 + 20, MECH.magnetRadiusPx + 20, k, (c, w) => {
          const R = MECH.magnetRadiusPx, cx = w / 2, cy = R + 10;
          const g = c.createRadialGradient(cx, cy, R * 0.55, cx, cy, R + 8);
          g.addColorStop(0, 'rgba(60,140,255,0)'); g.addColorStop(0.8, 'rgba(60,140,255,.22)'); g.addColorStop(1, 'rgba(60,140,255,0)');
          c.fillStyle = g; c.beginPath(); c.arc(cx, cy, R + 8, Math.PI, 2 * Math.PI); c.fill();
          c.strokeStyle = 'rgba(140,200,255,.85)'; c.lineWidth = 2.5; c.setLineDash([7, 6]); c.beginPath(); c.arc(cx, cy, R, Math.PI, 2 * Math.PI); c.stroke();
        });
      }
      if (!s.fallback) {
        s.fallback = spriteK(24, 24, k, (c) => { c.beginPath(); c.moveTo(12, 1); c.lineTo(23, 10); c.lineTo(12, 23); c.lineTo(1, 10); c.closePath(); c.fillStyle = '#f2c14e'; c.fill(); });
      }
    };

    const items = crEngine.generateWave(seed);
    const order = [...items].sort((a, b) => a.tCatch - b.tCatch || a.id - b.id);
    const status = new Map();     // id → 'caught' | 'miss' | 'slag' | 'dodged'
    const S = {
      t0: performance.now(), gt: 0, started: false, done: false, bowlX: W / 2, targetX: W / 2,
      replay: [W / 2], evalIdx: 0, shrinkUntil: -1, magnetUntil: -1, streak: 0, score: 0, caught: 0, maxCombo: 0,
      fx: [], deco: [], bursts: [], fire: [], cd: -1, popped: new Set(), cracked: new Set(), frames: 0, fpsT: performance.now(), fps: 0, comboPulse: 0,
      rollA: 0, gearA: 0, chew: 0, squashT: 9, throatFlash: 0, bowlHit: 9, bowlRed: 0, finale: false, finaleFlash: 0, realT: 0,
    };
    const dbg = typeof window !== 'undefined' && window.__crBot ? (window.__crGame = { items, S, W, BOWL_Y }) : null;

    const toLogical = (e) => {
      const cr = cv.getBoundingClientRect();
      return Math.max(0, Math.min(W, (e.clientX - cr.left) / scale));
    };
    const onPtr = (e) => { S.targetX = toLogical(e); };
    cv.addEventListener('pointerdown', onPtr);
    cv.addEventListener('pointermove', onPtr);

    const bowlAt = (tt) => {
      const r = S.replay, f = tt / STEP, i = Math.floor(f);
      if (i >= r.length - 1) return r[r.length - 1];
      return r[i] + (r[i + 1] - r[i]) * (f - i);
    };
    const addFx = (o) => { S.fx.push(o); if (S.fx.length > 40) S.fx.shift(); };
    // декоративные частицы из лотка (на экономику не влияют, не ловятся)
    const burst = (n, power = 1) => {
      for (let i = 0; i < n && S.deco.length < DECO_MAX; i++) {
        const sp = Math.random() < 0.2;
        S.deco.push({ x: CHUTE.x + (Math.random() - 0.5) * 16, y: CHUTE.y - 4, vx: (Math.random() - 0.5) * 420 * power, vy: -(240 + Math.random() * 330) * power,
          a: Math.random() * 6.28, va: (Math.random() - 0.5) * 12, life: 0.8 + Math.random() * 0.6, age: 0, sp });
      }
    };

    // та же логика, что engine.replay (допуск 0), по мере того как реплей покрывает tCatch
    const evaluate = (force) => {
      while (S.evalIdx < order.length) {
        const it = order[S.evalIdx];
        if (!force && !(S.replay.length - 1 >= Math.floor(it.tCatch / STEP) + 1)) break;
        S.evalIdx++;
        const bw = G.bowl.width * (it.tCatch < S.shrinkUntil ? 1 - MECH.slagPenalty.bowlShrinkPercent : 1);
        let radius = bw / 2 + it.w / 2;
        if (it.type === 'scale' && it.tCatch < S.magnetUntil) radius = Math.max(radius, MECH.magnetRadiusPx);
        const bxx = bowlAt(it.tCatch);
        const hit = Math.abs(it.x - bxx) <= radius;
        if (it.type === 'slag') {
          if (hit) {
            S.shrinkUntil = it.tCatch + MECH.slagPenalty.durationSec; S.streak = 0; S.score = Math.max(0, S.score - MECH.slagPenalty.scoreDrop);
            status.set(it.id, 'slag'); S.bowlRed = 0.5;
            addFx({ k: 'txt', x: bxx, y: BOWL_Y - 40, s: `−${MECH.slagPenalty.scoreDrop} ★`, c: '#ff7a5a', t: S.gt });
            crHaptic('heavy'); sfx.slag();
          } else status.set(it.id, 'dodged');
          continue;
        }
        if (!hit) { status.set(it.id, 'miss'); S.streak = 0; continue; }
        status.set(it.id, 'caught'); S.caught++;
        if (it.type === 'rune') { S.magnetUntil = it.tCatch + MECH.magnetDurationSec; crHaptic('medium'); sfx.rune(); addFx({ k: 'ring', x: bxx, y: BOWL_Y, t: S.gt }); }
        const mult = Math.min(MECH.combo.maxMultiplier, 1 + MECH.combo.multiplierStep * S.streak);
        const pts = Math.round(MECH.combo.baseScore * mult);
        S.score += pts; S.streak++; S.maxCombo = Math.max(S.maxCombo, S.streak); S.comboPulse = 1; S.bowlHit = 0;
        if (it.type === 'scale') { crHaptic('light'); sfx.ding(S.streak); }
        // COINS-2212: одна пойманная монетка = 0,01 CROWN с каждого яйца партии
        addFx({ k: 'txt', x: bxx + (Math.random() - 0.5) * 24, y: BOWL_Y - 34, s: `+${(eggs / 100).toFixed(2)}`, c: '#ffe27a', t: S.gt });
      }
    };

    // ── группа «дробилка»: оседание к низу корпуса (squash) ──
    let gsx = 1, gsy = 1, gtx = 0, gty = 0;
    const setT = (x, y, a = 0) => {
      const c = Math.cos(a), s = Math.sin(a);
      ctx.setTransform(k * gsx * c, k * gsy * s, -k * gsx * s, k * gsy * c, k * (gsx * x + gtx), k * (gsy * y + gty));
    };
    const drawCentered = (sp, x, y, a = 0, sc = 1) => {
      setT(x, y, a); ctx.drawImage(sp, (-sp.lw * sc) / 2, (-sp.lh * sc) / 2, sp.lw * sc, sp.lh * sc);
    };

    const drawEggs = () => {
      const n = Math.max(1, eggs), gap = 43 / n;
      const first = Math.max(0, Math.floor((S.gt - 1.4) / gap)), last = Math.min(n - 1, Math.floor(S.gt / gap));
      for (let i = first; i <= last; i++) {
        const tau = S.gt - i * gap;
        if (tau < 0 || tau > 1.4) continue;
        const x = THROAT.x + ((i % 3) - 1) * 12;
        let y;
        if (tau < 0.4) { const q = tau / 0.4; y = -60 + (THROAT.y + 60) * q * q; }
        else y = THROAT.y + ((tau - 0.4) / 0.9) * (EGG_CLIP_Y - THROAT.y + 20) + Math.sin(tau * 50) * 0.8;
        let sp = spr.egg;
        if (tau >= 0.7 && tau < 1.0) { sp = spr.crack1 || sp; if (!S.cracked.has(i)) { S.cracked.add(i); sfx.crack(); } }
        else if (tau >= 1.0) sp = spr.crack2 || sp;
        if (tau >= 1.05 && !S.popped.has(i)) {
          S.popped.add(i); sfx.pop(); S.throatFlash = 1; S.chew = 0.9; S.squashT = 0;
          S.bursts.push(S.gt + 0.3);
        }
        if (!sp) continue;
        setT(0, 0);
        ctx.save();
        ctx.beginPath(); ctx.rect(0, -100, W, EGG_CLIP_Y + 100); ctx.clip();
        ctx.drawImage(sp, x - sp.lw / 2, y - sp.lh / 2, sp.lw, sp.lh);
        ctx.restore();
      }
    };

    // Дробилка (≈10 слоёв) рисуется в свой холст через кадр (30 к/с), а на экран — одним drawImage
    // с «оседанием» (squash). Так слабый телефон тянет 55+ к/с.
    const CACHE_H = Math.ceil(BY0 + BH + 12);
    let cache = null, cacheK = 0, cacheTick = 0, rollDt = 0;
    const drawCrusher = (dt) => {
      rollDt += dt;
      if (!cache || cacheK !== k) { cache = canvasOf(W * k, CACHE_H * k); cacheK = k; cacheTick = 0; }
      if (cacheTick++ % 2 === 0) {
        const main = ctx; ctx = cache.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cache.width, cache.height);
        gsx = gsy = 1; gtx = gty = 0;
        renderCrusher(rollDt); rollDt = 0;
        ctx = main;
      }
      // оседание: пружина после удара
      const st = S.squashT, sq = st < 1.2 ? Math.exp(-st * 7) * Math.cos(st * 22) : 0;
      const sx = 1 + 0.008 * sq, sy = 1 - 0.02 * sq;
      ctx.setTransform(k * sx, 0, 0, k * sy, k * PIVOT.x * (1 - sx), k * (PIVOT.y * (1 - sy) + 3.5 * Math.max(0, sq)));
      ctx.drawImage(cache, 0, 0, W, CACHE_H);
      ctx.setTransform(k, 0, 0, k, 0, 0);
    };
    // Топка под жерновами: языки пламени и угольки из низа корпуса (дерево — тепло, руда — уголь).
    // Чем выше облик, тем больше и ярче огонь. Только картинка.
    const fireK = 0.45 + 0.14 * Math.max(1, Math.min(5, Number(tier) || 1));
    const drawFire = (dt) => {
      if (!spr.flame) {
        spr.flame = spriteK(26, 26, k, (c) => { const g = c.createRadialGradient(13, 15, 1, 13, 13, 13); g.addColorStop(0, 'rgba(255,240,170,1)'); g.addColorStop(0.35, 'rgba(255,150,40,.85)'); g.addColorStop(1, 'rgba(200,40,0,0)'); c.fillStyle = g; c.fillRect(0, 0, 26, 26); });
        spr.ember = spriteK(6, 6, k, (c) => { const g = c.createRadialGradient(3, 3, 0, 3, 3, 3); g.addColorStop(0, 'rgba(255,230,140,1)'); g.addColorStop(1, 'rgba(255,90,0,0)'); c.fillStyle = g; c.fillRect(0, 0, 6, 6); });
      }
      const F = S.fire;
      const heat = fireK * (1 + 0.8 * S.chew);
      S.fireAcc = (S.fireAcc || 0) + dt * 38 * heat;
      for (; S.fireAcc >= 1; S.fireAcc -= 1) {
        if (F.length >= 34) continue;
        const ember = Math.random() < 0.3;
        F.push({ x: FIRE.x + (Math.random() - 0.5) * FIRE.w, y: FIRE.y + Math.random() * 4, vx: (Math.random() - 0.5) * (ember ? 40 : 10), vy: -(ember ? 50 + Math.random() * 60 : 18 + Math.random() * 22),
          life: ember ? 0.9 + Math.random() * 0.6 : 0.45 + Math.random() * 0.3, age: 0, ember, s: 0.6 + Math.random() * 0.6 });
      }
      let w = 0;
      ctx.globalCompositeOperation = 'lighter';
      // ровное свечение топки
      ctx.globalAlpha = Math.min(1, 0.35 * heat + 0.1 * Math.sin(S.realT * 9));
      setT(0, 0); ctx.drawImage(spr.flame, FIRE.x - FIRE.w * 0.75, FIRE.y - 14, FIRE.w * 1.5, 26);
      for (const p of F) {
        p.age += dt; if (p.age >= p.life) continue;
        p.x += p.vx * dt; p.y += p.vy * dt; F[w++] = p;
        const q = p.age / p.life;
        ctx.globalAlpha = Math.max(0, (1 - q) * Math.min(1, heat));
        if (p.ember) ctx.drawImage(spr.ember, p.x - 2, p.y - 2, 4, 4);
        else { const z = 14 * p.s * (1 - q * 0.5); ctx.drawImage(spr.flame, p.x - z / 2, p.y - z, z, z * 1.3); }
      }
      F.length = w;
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    };
    const renderCrusher = (dt) => {
      // шестерни (за корпусом)
      if (spr.gear) { GEARS.forEach((g) => drawCentered(spr.gear, g.x, g.y, S.gearA * g.dir)); }
      // окно и валки (в прозрачном окне корпуса)
      if (spr.win) { setT(0, 0); ctx.drawImage(spr.win, WIN_BG.x, WIN_BG.y, WIN_BG.w, WIN_BG.h); }
      if (spr.roller) ROLLERS.forEach((r) => drawCentered(spr.roller, r.x, r.y, S.rollA * r.dir + r.ph));
      // корпус
      if (spr.body) { setT(0, 0); ctx.drawImage(spr.body, BX0, BY0, BW, BH); }
      else { setT(0, 0); ctx.fillStyle = '#20382a'; ctx.fillRect(BX0 + 40, BY0 + 60, BW - 80, BH - 90); }
      // свечение из окна и жерла
      if (spr.glow && !(dbg && window.__crOff?.glow)) {
        ctx.globalCompositeOperation = 'lighter';
        const pulse = 0.35 + 0.18 * Math.sin(S.realT * 3.2) + 0.35 * S.chew;
        ctx.globalAlpha = Math.min(1, pulse); drawCentered(spr.glow, GLOW_WIN.x, GLOW_WIN.y, 0, 1);
        ctx.globalAlpha = Math.min(1, 0.25 + 0.12 * Math.sin(S.realT * 2.4 + 1) + 0.75 * S.throatFlash); drawCentered(spr.glow, GLOW_THROAT.x, GLOW_THROAT.y, 0, GLOW_THROAT.s / GLOW_WIN.s);
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      }
      if (S.started) drawEggs();
      if (spr.rim) { setT(0, 0); ctx.drawImage(spr.rim, BX0, BY0, BW, BH); }
      drawFire(dt);
      // скорость валков/шестерён
      const rate = 1.1 + 7 * S.chew;
      S.rollA += dt * rate; S.gearA += dt * (0.5 + 2.5 * S.chew);
    };

    const drawDeco = (dg) => {
      const sm = spr.scaleSmall || spr.fallback, spk = spr.sparkle;
      let w = 0;
      for (let i = 0; i < S.deco.length; i++) {
        const p = S.deco[i];
        p.age += dg; if (p.age >= p.life) continue;
        p.vy += 900 * dg; p.x += p.vx * dg; p.y += p.vy * dg; p.a += p.va * dg;
        S.deco[w++] = p;
        const fade = p.age > p.life * 0.6 ? 1 - (p.age - p.life * 0.6) / (p.life * 0.4) : 1;
        ctx.globalAlpha = Math.max(0, fade);
        if (p.sp && spk) {
          ctx.globalCompositeOperation = 'lighter';
          const s = 0.6 + 0.4 * Math.sin(p.age * 20);
          ctx.drawImage(spk, p.x - (spk.lw * s) / 2, p.y - (spk.lh * s) / 2, spk.lw * s, spk.lh * s);
          ctx.globalCompositeOperation = 'source-over';
        } else {
          const rot = spr.smallRot, fr = rot ? rot[(Math.floor(((p.a % 6.283) + 6.283) / 6.283 * rot.length)) % rot.length] : sm;
          ctx.drawImage(fr, p.x - fr.lw / 2, p.y - fr.lh / 2, fr.lw, fr.lh);
        }
      }
      S.deco.length = w;
      ctx.globalAlpha = 1;
    };

    const drawItems = () => {
      const mag = S.gt < S.magnetUntil;
      const scaleImg = spr.scale || spr.fallback;
      for (const it of items) {
        if (it.tSpawn - ARC_T > S.gt) continue;
        const st = status.get(it.id);
        if (st === 'caught' || st === 'slag') continue;
        let x, y;
        if (S.gt < it.tSpawn) {   // декоративный вылет из лотка в точку (x, spawnY)
          const q = 1 - (it.tSpawn - S.gt) / ARC_T;
          x = CHUTE.x + (it.x - CHUTE.x) * q;
          y = G.spawnY - Math.sin(Math.PI * q) * (36 + Math.abs(it.x - CHUTE.x) * 0.22) + (CHUTE.y - G.spawnY) * (1 - q);
        } else {
          y = G.spawnY + it.v * (S.gt - it.tSpawn); x = it.x;
          if (y > H + 40) continue;
          if (mag && it.type === 'scale' && !st && y > BOWL_Y - 220 && Math.abs(x - S.bowlX) <= MECH.magnetRadiusPx) {
            const kk = Math.min(1, (y - (BOWL_Y - 220)) / 220); x += (S.bowlX - x) * kk * 0.8;
          }
        }
        // все спрайты — заранее повёрнутые кадры, рисуем без поворота
        if (it.type === 'scale') {
          const fr = spr.scaleRot ? spr.scaleRot[Math.round((Math.sin(S.realT * 3 + it.id) * 0.5 + 0.5) * (spr.scaleRot.length - 1))] : scaleImg;
          ctx.drawImage(fr, x - fr.lw / 2, y - fr.lh / 2, fr.lw, fr.lh);
          if (spr.sparkle && (it.id * 7 + Math.floor(S.realT * 3)) % 9 === 0) {
            ctx.globalCompositeOperation = 'lighter';
            const ss = 10 * (0.5 + 0.5 * Math.abs(Math.sin(S.realT * 9 + it.id))); ctx.drawImage(spr.sparkle, x + 7 - ss, y - 8 - ss, ss * 2, ss * 2);
            ctx.globalCompositeOperation = 'source-over';
          }
        } else if (it.type === 'rune') {
          const p = 42 * (1 + 0.12 * Math.sin(S.realT * 6));
          ctx.globalCompositeOperation = 'lighter'; ctx.drawImage(spr.runeHalo, x - p, y - p, p * 2, p * 2); ctx.globalCompositeOperation = 'source-over';
          const fr = spr.runeRot ? spr.runeRot[Math.round((Math.sin(S.realT * 2) * 0.5 + 0.5) * (spr.runeRot.length - 1))] : (spr.rune || scaleImg);
          ctx.drawImage(fr, x - fr.lw / 2, y - fr.lh / 2, fr.lw, fr.lh);
        } else {
          ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 0.7 + 0.3 * Math.sin(S.realT * 5 + it.id);
          ctx.drawImage(spr.slagHalo, x - 35, y - 35, 70, 70);
          ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
          const rot = it.id % 2 ? spr.slagAltRot : spr.slagRot;
          const fr = rot ? rot[Math.floor((((S.realT * 0.8 + it.id) % 6.283) / 6.283) * rot.length) % rot.length] : (spr.slag || scaleImg);
          ctx.drawImage(fr, x - fr.lw / 2, y - fr.lh / 2, fr.lw, fr.lh);
        }
      }
    };

    const drawBowl = () => {
      const shrunk = S.gt < S.shrinkUntil, bx0 = S.bowlX;
      if (S.gt < S.magnetUntil && spr.magnet) {
        ctx.globalAlpha = 0.65 + 0.3 * Math.sin(S.realT * 8);
        ctx.drawImage(spr.magnet, bx0 - spr.magnet.lw / 2, BOWL_Y - MECH.magnetRadiusPx - 10, spr.magnet.lw, spr.magnet.lh);
        ctx.globalAlpha = 1;
      }
      const hop = S.bowlHit < 0.35 ? -5 * Math.sin((S.bowlHit / 0.35) * Math.PI) : 0;
      const sx = shrunk ? 1 - MECH.slagPenalty.bowlShrinkPercent : 1;
      if (spr.bowlGlow && S.bowlHit < 0.4) {
        ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 1 - S.bowlHit / 0.4;
        const g = spr.bowlGlow; ctx.drawImage(g, bx0 - g.lw / 2, BOWL_Y - g.lh * 0.55 + hop, g.lw, g.lh);
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      }
      const b = (shrunk || S.bowlRed > 0) && spr.bowlRed ? spr.bowlRed : spr.bowl;
      if (b) {
        ctx.setTransform(k * sx, 0, 0, k, bx0 * k, 0);
        ctx.drawImage(b, -BOWL_DW / 2, BOWL_TOP + hop, BOWL_DW, BOWL_DH);
        ctx.setTransform(k, 0, 0, k, 0, 0);
      } else {
        ctx.fillStyle = shrunk ? '#7bbf7e' : '#e0b04c'; ctx.beginPath(); ctx.ellipse(bx0, BOWL_Y + 12, (G.bowl.width / 2) * sx, 18, 0, 0, Math.PI); ctx.fill();
      }
      if (S.bowlRed > 0) {
        ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = S.bowlRed * 1.4;
        ctx.drawImage(spr.slagHalo, bx0 - 60, BOWL_Y - 40, 120, 80); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      }
    };

    const drawFx = () => {
      for (const f of S.fx) {
        const age = S.gt - f.t;
        if (f.k === 'txt') {
          if (age > 0.8) continue;
          ctx.globalAlpha = 1 - age / 0.8; ctx.fillStyle = f.c; ctx.font = '800 19px sans-serif'; ctx.textAlign = 'center';
          ctx.fillText(f.s, f.x, f.y - age * 70);
        } else if (f.k === 'ring') {
          if (age > 0.8) continue;
          ctx.globalAlpha = 1 - age / 0.8; ctx.strokeStyle = 'rgb(120,190,255)'; ctx.lineWidth = 4;
          ctx.beginPath(); ctx.arc(f.x, f.y, 20 + age * 160, 0, 2 * Math.PI); ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    };

    let raf = 0, last = performance.now();
    const frame = (now) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000)); last = now;
      S.frames++;
      if (now - S.fpsT >= 1000) {
        S.fps = Math.round((S.frames * 1000) / (now - S.fpsT)); S.frames = 0; S.fpsT = now; if (dbg) { dbg.fps = S.fps; dbg.lowQ = lowQ; }
        // адаптивное качество: 2 секунды подряд <50 к/с → холст в 1× пикселях (картинка та же, чуть мягче)
        slowSec = S.fps < 50 ? slowSec + 1 : 0;
        if (!lowQ && slowSec >= 2 && dpr > 1) { lowQ = true; fit(); }
      }
      lazy();

      // ── логика ──
      const sinceStart = (now - S.t0) / 1000;
      const rate = S.started && S.gt >= MECH.slowMo.startTime ? MECH.slowMo.timeScale : 1;
      let dg = 0;
      if (!S.started) {
        const c = COUNTDOWN - Math.floor(sinceStart);
        if (c !== S.cd && c > 0) { S.cd = c; sfx.beep(false); crHaptic('light'); }
        if (sinceStart >= COUNTDOWN) { S.started = true; sfx.beep(true); crHaptic('medium'); }
      } else if (!S.done) {
        dg = dt * rate;
        const prevX = S.bowlX;
        let want = S.bowlX + (S.targetX - S.bowlX) * Math.min(1, dt * 16);
        const lim = MAX_V * dg;
        want = Math.max(S.bowlX - lim, Math.min(S.bowlX + lim, want));
        S.bowlX = Math.max(HALF, Math.min(W - HALF, want));
        const ng = S.gt + dg;
        while (S.replay.length <= NEED && S.replay.length * STEP <= ng + 1e-9) {
          const ts = S.replay.length * STEP, kk = dg > 0 ? (ts - S.gt) / dg : 1;
          S.replay.push(+(prevX + (S.bowlX - prevX) * Math.max(0, Math.min(1, kk))).toFixed(2));
        }
        S.gt = ng;
        evaluate(false);
        while (S.bursts.length && S.bursts[0] <= S.gt) { S.bursts.shift(); burst(15 + Math.floor(Math.random() * 11)); }
        if (!S.finale && S.gt >= MECH.slowMo.startTime) { S.finale = true; S.finaleFlash = 1; S.chew = 1; S.squashT = 0; burst(50, 1.3); sfx.fountain(); crHaptic('heavy'); }
        if (S.gt >= G.gameDuration && S.replay.length > NEED) {
          evaluate(true);
          S.done = true;
          const local = crEngine.replay(seed, S.replay, 0);
          if (dbg) dbg.result = { local, live: { caught: S.caught, score: S.score } };
          setTimeout(() => finishRef.current?.({ replay: S.replay, local: { caught: local.ok ? local.caught : S.caught, score: local.ok ? local.score : S.score, maxCombo: S.maxCombo } }), 400);
        }
      }
      const vdt = dt * rate;   // визуальное время (с замедлением)
      S.realT += vdt; S.squashT += vdt; S.bowlHit += vdt;
      S.chew = Math.max(0, S.chew - vdt * 1.2); S.throatFlash = Math.max(0, S.throatFlash - vdt * 2.5);
      S.bowlRed = Math.max(0, S.bowlRed - vdt); S.finaleFlash = Math.max(0, S.finaleFlash - vdt * 0.8); S.comboPulse = Math.max(0, S.comboPulse - dt * 4);

      // ── отрисовка ──
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cv.width, cv.height);
      const off = (dbg && window.__crOff) || {};   // только для робота-замера: отключение слоёв
      if (!off.crusher) drawCrusher(vdt);
      if (!off.deco) drawDeco(vdt);
      if (!off.items) drawItems();
      if (!off.bowl) drawBowl();
      drawFx();

      if (S.finaleFlash > 0) {
        ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = S.finaleFlash * 0.8;
        if (spr.glow) ctx.drawImage(spr.glow, CHUTE.x - 160, CHUTE.y - 160, 320, 320);
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
      }

      // HUD — под дробилкой, по бокам
      const progress = Math.min(1, S.gt / G.gameDuration);
      ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.fillRect(0, 0, W, 5);
      ctx.fillStyle = S.gt >= MECH.slowMo.startTime ? '#7ad0ff' : '#f6d98a'; ctx.fillRect(0, 0, W * progress, 5);
      ctx.font = '800 20px sans-serif'; ctx.fillStyle = '#ffe9a8';
      const hs = spr.scale || spr.fallback; ctx.drawImage(hs, 12, HUD_Y - 18, 22, 22);
      ctx.textAlign = 'left'; ctx.fillText(`${((S.caught * eggs) / 100).toFixed(2)} CROWN`, 38, HUD_Y);
      ctx.font = '600 12px sans-serif'; ctx.fillStyle = '#d9c48e'; ctx.fillText(`${S.caught}/100`, 38, HUD_Y + 17);
      ctx.font = '800 20px sans-serif'; ctx.fillStyle = '#ffe9a8';
      ctx.textAlign = 'right'; ctx.fillText(`★ ${S.score}`, W - 14, HUD_Y);
      if (S.streak > 1) {
        const mult = Math.min(MECH.combo.maxMultiplier, 1 + MECH.combo.multiplierStep * (S.streak - 1));
        ctx.textAlign = 'center'; ctx.font = `900 ${Math.round(24 + S.comboPulse * 10)}px sans-serif`;
        ctx.fillStyle = mult >= 2 ? '#ff9b4a' : '#ffe27a'; ctx.fillText(`×${mult.toFixed(1)}`, W / 2, BOWL_Y + 100);
        ctx.font = '600 12px sans-serif'; ctx.fillStyle = '#d9c48e'; ctx.fillText(t('crusher.combo', { n: S.streak }), W / 2, BOWL_Y + 118);
      }
      if (S.gt >= MECH.slowMo.startTime && !S.done) {
        ctx.textAlign = 'center'; ctx.font = '900 40px sans-serif'; ctx.fillStyle = 'rgba(0,0,0,.5)'; ctx.fillText(t('crusher.slowmo'), W / 2 + 2, 452);
        ctx.fillStyle = '#ffe27a'; ctx.fillText(t('crusher.slowmo'), W / 2, 450);
      }
      if (S.gt < S.magnetUntil) { ctx.textAlign = 'center'; ctx.font = '700 14px sans-serif'; ctx.fillStyle = '#9ccfff'; ctx.fillText(t('crusher.magnet', { n: Math.ceil(S.magnetUntil - S.gt) }), W / 2, BOWL_Y + 70); }
      if (!S.started) {
        const c = Math.max(1, COUNTDOWN - Math.floor(sinceStart)), fr = sinceStart % 1;
        ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.fillRect(0, 0, W, H);
        ctx.textAlign = 'center'; ctx.font = `900 ${Math.round(110 - fr * 30)}px sans-serif`; ctx.fillStyle = `rgba(255,226,122,${1 - fr * 0.6})`;
        ctx.fillText(String(c), W / 2, H / 2 + 60);
        ctx.font = '600 16px sans-serif'; ctx.fillStyle = '#f1e3b8'; ctx.fillText(t('crusher.cdHint'), W / 2, H / 2 + 120);
      } else if (S.gt < 1.2) {
        ctx.textAlign = 'center'; ctx.font = '900 54px sans-serif'; ctx.fillStyle = `rgba(255,226,122,${1 - S.gt / 1.2})`; ctx.fillText(t('crusher.cdGo'), W / 2, H / 2 + 60);
      }
      if (S.done) { ctx.fillStyle = 'rgba(0,0,0,.35)'; ctx.fillRect(0, 0, W, H); ctx.textAlign = 'center'; ctx.font = '800 22px sans-serif'; ctx.fillStyle = '#ffe9a8'; ctx.fillText(t('crusher.sending'), W / 2, H / 2 + 60); }
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); ro?.disconnect(); cv.removeEventListener('pointerdown', onPtr); cv.removeEventListener('pointermove', onPtr); if (dbg) dbg.unmounted = true; };
  }, [seed, eggs, tier]);

  return (
    <div className="cr-play" ref={wrapRef}>
      <canvas ref={cvRef} className="cr-canvas" />
      <button type="button" className="cr-quit" onClick={() => setAsk(true)} aria-label={t('crusher.quit')}>✕</button>
      {ask && (
        <div className="card cr-ask">
          <p>{t('crusher.quitAsk', { n: `${((floor ?? CFG.active.floor) / 100).toFixed(2)} CROWN` })}</p>
          <div><button type="button" className="btn primary" onClick={() => setAsk(false)}>{t('crusher.quitNo')}</button><button type="button" className="btn" onClick={() => onQuit?.()}>{t('crusher.quitYes')}</button></div>
        </div>
      )}
    </div>
  );
}
