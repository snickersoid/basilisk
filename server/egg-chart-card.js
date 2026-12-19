// Рендер карточки «Золотое яйцо» для общего чата: график сделок, почём купить и почём
// продать (Олег 13.12.2026: вместо зелёных яиц). Чисто визуально — балансы не трогает.
//
// @napi-rs/canvas грузим ЛЕНИВО и в try/catch (как deposit-card.js): если модуль
// или шрифт не поднялись — возвращаем null, лента шлёт просто текст.
import { fileURLToPath } from 'url';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FONT_PATH = path.join(HERE, 'assets', 'DejaVuSans-Bold.ttf');
const FONT_FAMILY = 'BasiliskDeposit';

let modPromise = null;

async function loadCanvas() {
  if (!modPromise) {
    modPromise = (async () => {
      const mod = await import('@napi-rs/canvas');
      try { mod.GlobalFonts.registerFromPath(FONT_PATH, FONT_FAMILY); } catch (_) {}
      return mod;
    })().catch((e) => { console.warn('[egg-chart] canvas unavailable:', e.message); return null; });
  }
  return modPromise;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Монетка CROWN — рисуем сами (эмодзи/иконок в шрифте нет).
function coin(ctx, cx, cy, r) {
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#b8792a'; ctx.fill();
  ctx.beginPath(); ctx.arc(cx, cy, r * 0.8, 0, Math.PI * 2);
  ctx.fillStyle = '#e9a94a'; ctx.fill();
  // корона
  const w = r * 0.9, h = r * 0.62, x = cx - w / 2, y = cy - h / 2;
  ctx.beginPath();
  ctx.moveTo(x, y + h); ctx.lineTo(x, y);
  ctx.lineTo(x + w * 0.27, y + h * 0.5); ctx.lineTo(x + w * 0.5, y);
  ctx.lineTo(x + w * 0.73, y + h * 0.5); ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h); ctx.closePath();
  ctx.fillStyle = '#7a4a12'; ctx.fill();
}

let eggImg = null;
async function goldenEggImage(mod) {
  if (!eggImg) { try { eggImg = await mod.loadImage(path.join(HERE, 'assets', 'golden-egg.png')); } catch (_) { eggImg = null; } }
  return eggImg;
}

const f2 = (v) => (Math.round(Number(v) * 100) / 100).toString();

/**
 * @param {object} s  цены в CROWN за одно золотое яйцо
 * @param {number[]} s.prices  цены сделок (старые → новые), ≥ 2
 * @param {number} s.ask  самый дешёвый лот на продажу (0 = нет), s.askQty — сколько яиц по этой цене
 * @param {number} s.bid  самая высокая заявка на покупку (0 = нет), s.bidQty — сколько яиц по этой цене
 * @returns {Promise<Buffer|null>} JPEG или null (fallback на текст)
 */
export async function renderGoldenChart({ prices, ask, askQty, bid, bidQty }) {
  try {
    if (!Array.isArray(prices) || prices.length < 2) return null;
    const mod = await loadCanvas();
    if (!mod) return null;

    const W = 1440, H = 1000;
    const canvas = mod.createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    const font = (px) => `${px}px ${FONT_FAMILY}`;

    ctx.fillStyle = '#0b0d0b'; ctx.fillRect(0, 0, W, H);
    roundRect(ctx, 44, 28, W - 88, H - 56, 56);
    ctx.fillStyle = '#22251e'; ctx.fill();
    ctx.lineWidth = 3; ctx.strokeStyle = '#6b5526'; ctx.stroke();

    const L = 104, R = W - 104;
    ctx.textBaseline = 'alphabetic';
    const img = await goldenEggImage(mod);
    const tx = img ? L + 200 : L;
    if (img) {
      const k = Math.min(170 / img.width, 190 / img.height);
      ctx.drawImage(img, L + (170 - img.width * k) / 2, 66 + (190 - img.height * k) / 2, img.width * k, img.height * k);
    }

    // Заголовок и последняя цена
    const last = prices[prices.length - 1];
    ctx.textAlign = 'left'; ctx.fillStyle = '#f3c64e'; ctx.font = font(50);
    ctx.fillText('Золотое яйцо', tx, 130);
    ctx.fillStyle = '#ffe9a8'; ctx.font = font(88);
    ctx.fillText(f2(last), tx, 236);
    const x = tx + ctx.measureText(f2(last)).width + 46;
    coin(ctx, x, 206, 30);
    ctx.fillStyle = '#a3a899'; ctx.font = font(38);
    ctx.fillText('последняя сделка', x + 52, 232);

    // График
    const min = Math.min(...prices), max = Math.max(...prices);
    const span = max - min || max * 0.1 || 1;
    const gx0 = 250, gx1 = W - 132, gy0 = 320, gy1 = 640;
    const px = (i) => gx0 + (i * (gx1 - gx0)) / (prices.length - 1);
    const py = (p) => gy1 - ((p - min) * (gy1 - gy0)) / span;
    ctx.font = font(34); ctx.textAlign = 'right';
    for (const v of (max > min ? [max, (max + min) / 2, min] : [max])) {
      ctx.fillStyle = '#3a3d33'; ctx.fillRect(gx0, py(v) - 1, gx1 - gx0, 2);
      ctx.fillStyle = '#a3a899'; ctx.fillText(f2(v), gx0 - 24, py(v) + 12);
    }
    ctx.beginPath(); ctx.moveTo(gx0, gy1);
    prices.forEach((p, i) => ctx.lineTo(px(i), py(p)));
    ctx.lineTo(gx1, gy1); ctx.closePath();
    ctx.fillStyle = 'rgba(243,198,78,.14)'; ctx.fill();
    ctx.beginPath();
    prices.forEach((p, i) => (i ? ctx.lineTo(px(i), py(p)) : ctx.moveTo(px(i), py(p))));
    ctx.lineWidth = 7; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.strokeStyle = '#f3c64e'; ctx.stroke();
    ctx.fillStyle = '#ffe9a8';
    ctx.beginPath(); ctx.arc(px(prices.length - 1), py(last), 13, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#a3a899'; ctx.font = font(32); ctx.textAlign = 'center';
    ctx.fillText(`последние сделки: ${prices.length}`, (gx0 + gx1) / 2, 692);

    // Две плашки: почём купить и почём продать
    const box = (bx, title, price, qty, color, empty) => {
      const bw = (R - L - 40) / 2;
      roundRect(ctx, bx, 724, bw, 196, 32);
      ctx.fillStyle = '#171a14'; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = color; ctx.stroke();
      ctx.textAlign = 'left'; ctx.fillStyle = color; ctx.font = font(38);
      ctx.fillText(title, bx + 36, 784);
      if (!(price > 0)) { ctx.fillStyle = '#a3a899'; ctx.fillText(empty, bx + 36, 866); return; }
      ctx.fillStyle = '#f2f2ec'; ctx.font = font(72); ctx.fillText(f2(price), bx + 36, 880);
      coin(ctx, bx + 36 + ctx.measureText(f2(price)).width + 40, 856, 26);
      ctx.textAlign = 'right'; ctx.fillStyle = '#a3a899'; ctx.font = font(36);
      ctx.fillText(`${qty} шт.`, bx + bw - 36, 876);
    };
    box(L, 'Купить от', ask, askQty, '#8fd16a', 'лотов нет');
    box(L + (R - L - 40) / 2 + 40, 'Продать до', bid, bidQty, '#ff9d6b', 'заявок нет');

    return canvas.toBuffer('image/jpeg', 92);
  } catch (e) {
    console.warn('[golden-chart] render failed:', e.message);
    return null;
  }
}
