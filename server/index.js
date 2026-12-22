import express from 'express';
import cors from 'cors';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import path from 'path';
import { fileURLToPath } from 'url';

import db from './db.js';
import { telegramAuth } from './middleware/telegram.js';
import { initEventWallets } from './wallet.js';
import { startPollers } from './pollers.js';

import farmRouter from './routes/farm.js';
import marketRouter from './routes/market.js';
import basiliskMarketRouter from './routes/basilisk-market.js';
import walletRouter from './routes/wallet.js';
import tasksRouter, { adProofServeRouter } from './routes/tasks.js';
import xgameRouter from './routes/xgame.js';
import mintRouter from './routes/mint.js';
import hydraRouter from './routes/hydra.js';
import rankingRouter from './routes/ranking.js';
import adminRouter from './routes/admin.js';
import referralRouter, { internalRouter } from './routes/referral.js';
import { internalEventsRouter } from './routes/internal-events.js';
import { partnerRouter } from './routes/partner.js';   // TASK-OWNER 26.11: владелец задания partner_bot для партнёрского бота (HMAC)
import linkRouter from './routes/link.js';
import crownpayRouter, { crownpayFulfilRouter } from './routes/crownpay.js';
import goldenRouter, { internalGoldenRouter } from './routes/golden.js';
import { startScalesOff } from './scales-off.js';   // COINS-2212
import scalesMktRouter from './routes/scalesmkt.js';   // SCALES-MKT: рынок золотых чешуек
import eggsGameRouter, { eggsAuth } from './routes/eggsgame.js';   // EGGS-BANK: яйца из мини-игры на баланс (Олег 21.11.2026)   // золотые яйца: рынок и отправка в Crown Miner (Олег 18.10.2026)   // CrownPay: пополнение через CROWN (пока владелец)
import crusherRouter from './routes/crusher.js';   // CRUSHER: «Дробилка» золотых яиц (Олег 26.11.2026)
import shareRouter, { shareServeRouter, sharePageRouter } from './routes/share.js';
import vidikTasksRouter from './routes/vidik-tasks.js';   // VIDIK-TASKS 22.12: задания Видика в списке «Гонцов»
import { startVidikApi } from './routes/vidik.js';   // VIDIK-API: банк CROWN для Видика, отдельный порт

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3001;
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

const app = express();
app.set('trust proxy', 1);
// TonConnect: wallets (Tonkeeper web, Telegram Wallet, etc.) fetch the manifest and icon cross-origin.
app.use(["/tonconnect-manifest.json", "/icon.png"], (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
// EGGS-BANK: мини-игра со статики 46 зовёт API напрямую (когда открыта из бота)
app.use('/api/eggsgame', cors({ origin: ['https://basilisk.test.crownville.online', ...ORIGINS] }));
app.use(cors({ origin: ORIGINS.length ? ORIGINS : true }));
// gzip everything compressible (the ~1.2MB JS bundle, CSS, and the /state JSON
// polled every 20s per player) — the biggest win against slow first-load / lag
// on mobile Telegram WebView. Server sits at <1% CPU, so plenty of headroom.
app.use(compression());

const apiLimiter = rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false });

// Share-card upload carries a base64 canvas render (~200-500KB), which the
// global 256kb JSON cap would reject — so it's mounted FIRST with its own
// parser. Downloads of the finished cards are public (Telegram fetches them).
app.use('/api/share', apiLimiter, express.json({ limit: '4mb' }), telegramAuth, shareRouter);
app.use('/share', shareServeRouter);
app.use('/s', sharePageRouter);

// Ad-task manual proof uploads carry a base64 screenshot — mounted FIRST with a
// 4mb parser (the global 256kb cap below would reject it). Proof images are served
// publicly by unguessable name (like share-cards). (Oleg 2026-08-23)
app.use('/api/tasks', apiLimiter, express.json({ limit: '4mb' }), telegramAuth, tasksRouter);
app.use('/adproof', adProofServeRouter);

app.use(express.json({ limit: '256kb' }));

app.get('/api/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

// Authenticated game API.
app.use('/api/crownpay/fulfil', apiLimiter, crownpayFulfilRouter);   // callback хаба Crown Miner (по ключу)
app.use('/api/crownpay', apiLimiter, express.json(), telegramAuth, crownpayRouter);
app.use('/api/farm', apiLimiter, telegramAuth, farmRouter);
app.use('/api/market', apiLimiter, telegramAuth, marketRouter);
app.use('/api/basilisk-market', apiLimiter, telegramAuth, basiliskMarketRouter);
app.use('/api/wallet', apiLimiter, telegramAuth, walletRouter);
app.use('/api/xgame', apiLimiter, telegramAuth, xgameRouter);
app.use('/api/mint', apiLimiter, telegramAuth, mintRouter);
app.use('/api/hydra', apiLimiter, telegramAuth, hydraRouter);
app.use('/api/ranking', apiLimiter, telegramAuth, rankingRouter);
app.use('/api/referral', apiLimiter, telegramAuth, referralRouter);
app.use('/api/link', apiLimiter, telegramAuth, linkRouter);
app.use('/api/golden', apiLimiter, telegramAuth, goldenRouter);
app.use('/api/scales-market', apiLimiter, telegramAuth, scalesMktRouter);   // SCALES-MKT
app.use('/api/vidik-tasks', apiLimiter, telegramAuth, vidikTasksRouter);   // VIDIK-TASKS
app.use('/api/crusher', apiLimiter, telegramAuth, crusherRouter);   // CRUSHER
app.use('/api/eggsgame', apiLimiter, eggsAuth, eggsGameRouter);   // EGGS-BANK; EGGS-NZ 24.11: вход и из «Новых Земель»

// Internal API (bot/server-only, shared-secret auth inside each router).
app.use('/api/internal', internalRouter);
app.use('/api/internal', internalEventsRouter);
app.use('/api/internal', internalGoldenRouter);
app.use('/api/partner', partnerRouter);   // TASK-OWNER 26.11 (подпись HMAC внутри)

// Admin API (own token auth inside router).
app.use('/api/admin', adminRouter);

// Admin panel (single-file UI over the admin API; data access requires the
// ADMIN_PASS login, so serving the HTML itself is safe).
app.get('/admin', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'admin-ui.html'));
});

// Serve built client.
// Hashed bundles (index-<hash>.js/css) are immutable -> cache hard.
// HTML must NEVER be cached, or Telegram's WebView keeps loading the old
// bundle (and thus the old art) after a deploy.
const clientDist = path.join(__dirname, '../client/dist');
app.use(express.static(clientDist, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?)$/i.test(filePath)) {
      // Images/fonts are versioned via the ?v= query in the client, so a 1y
      // immutable cache is safe — the WebView keeps them across sessions
      // instead of re-downloading the (now ~30KB) art on every open.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/[-.][0-9a-f]{8,}\.(js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(clientDist, 'index.html'), err => { if (err) next(); });
});

async function main() {
  await db.init();
  await initEventWallets();
  startPollers();
  startScalesOff();   // COINS-2212: чешуйки → CROWN
  app.listen(PORT, () => console.log(`[basilisk] server listening on :${PORT}`));
  startVidikApi();   // VIDIK-API: включается только при VIDIK_API=1
}

main().catch(e => { console.error('[basilisk] fatal:', e); process.exit(1); });

// Автоопека аккаунта 1657473399 (решение владельца 18.10.2026), работает только при AUTOCARE=1, до 08.11.2026. Удалить после.
import('./autocare.js').then((m) => m.startAutocare()).catch((e) => console.error('[autocare] start', e.message));
