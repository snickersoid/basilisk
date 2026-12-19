// Рендер «сундука пополнения»: на статичную картинку сундука наносим цифру —
// сумму, которую игрок ввёл при пополнении (Олег 2026-08-25).
// Чисто визуально, к TON/выплатам отношения не имеет.
//
// Зависимость @napi-rs/canvas (prebuilt, musl) грузим ЛЕНИВО и в try/catch:
// если модуль/шрифт не поднялись — возвращаем null, и лента откатывается на
// отправку исходной картинки без цифры (см. chat-feed.js). Никогда не бросаем.
import { fileURLToPath } from 'url';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHEST_PATH = path.join(HERE, 'assets', 'deposit-chest.jpg');
const FONT_PATH = path.join(HERE, 'assets', 'DejaVuSans-Bold.ttf');
const FONT_FAMILY = 'BasiliskDeposit';

let modPromise = null;   // кэш попытки загрузки canvas
let bgImage = null;      // кэш загруженной картинки сундука

async function loadCanvas() {
  if (!modPromise) {
    modPromise = (async () => {
      const mod = await import('@napi-rs/canvas');
      try { mod.GlobalFonts.registerFromPath(FONT_PATH, FONT_FAMILY); } catch (_) {}
      return mod;
    })().catch((e) => { console.warn('[deposit-card] canvas unavailable:', e.message); return null; });
  }
  return modPromise;
}

// Форматируем число как в чате: без лишних нулей (5, 2.5, 0.75).
function fmtNum(value) {
  const v = Number(value) || 0;
  return (Math.round(v * 100) / 100).toString();
}

/**
 * Нарисовать сумму на сундуке. Возвращает JPEG Buffer или null (fallback).
 * @param {number} value  сумма пополнения (её и пишем на сундуке)
 */
export async function renderDepositChest(value) {
  try {
    const mod = await loadCanvas();
    if (!mod) return null;
    const { createCanvas, loadImage } = mod;

    if (!bgImage) bgImage = await loadImage(CHEST_PATH);
    const W = bgImage.width, H = bgImage.height;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bgImage, 0, 0, W, H);

    const label = fmtNum(value);
    // Передняя стенка сундука ~центр-низ картинки. Масштаб шрифта от ширины,
    // чуть уменьшаем для длинных чисел, чтобы влезало на стенку.
    const cx = W * 0.51;
    const cy = H * 0.78;
    let size = Math.round(W * 0.11);
    if (label.length > 4) size = Math.round(size * 4 / label.length);
    ctx.font = `${size}px ${FONT_FAMILY}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // Тёмная обводка + золотистая заливка — читается на золоте сундука.
    ctx.lineWidth = Math.max(3, Math.round(size * 0.09));
    ctx.strokeStyle = 'rgba(40,24,0,0.92)';
    ctx.strokeText(label, cx, cy);
    ctx.fillStyle = '#fff3c4';
    ctx.fillText(label, cx, cy);

    return canvas.toBuffer('image/jpeg', 90);
  } catch (e) {
    console.warn('[deposit-card] render failed:', e.message);
    return null;
  }
}
