// VIDIK-TASKS 22.12.2026 (Олег): задания «посмотри ролик в CROWN Видик» в списке «Гонцов».
// Автор в Видике жмёт 🚀 → «Кинуть на Василиск», и задание появляется здесь само. Деньги, лимит просмотров и зачёт —
// целиком в Видике: Василиск ничего не списывает и не начисляет, только показывает карточку и ведёт по ссылке-заданию.
// Список берём у Видика по общему ключу (тот же файл, что у VIDIK-API), один запрос на всех раз в CACHE_MS.
import express from 'express';
import fs from 'fs';

const SRC = process.env.VIDIK_TASKS_URL || 'https://test.crownville.online/crown-video/api/bsk/tasks';
const KEY_FILE = process.env.VIDIK_KEY_FILE || '/run/vidik/api.key';
const CACHE_MS = 20 * 1000;
const FRESH_MS = 3 * 1000;          // игрок вернулся из Видика — обновить почти сразу
const STALE_MS = 10 * 60 * 1000;    // Видик не отвечает — показываем прошлый список не дольше этого

let cache = { at: 0, okAt: 0, items: [], help: null };
let inflight = null;

function readKey() { try { return fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch { return ''; } }

async function refresh() {
  const now = Date.now();
  try {
    const key = readKey();
    if (!key) throw new Error('нет ключа');
    const r = await fetch(SRC, { headers: { 'X-Vidik-Key': key }, signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    if (!r.ok || !j.ok || !Array.isArray(j.items)) throw new Error('ответ ' + r.status);
    cache = { at: now, okAt: now, items: j.items, help: j.help || null };
  } catch (e) {
    if (!cache.warnedAt || now - cache.warnedAt > 10 * 60 * 1000) { console.warn('[vidik-tasks]', e.message); cache.warnedAt = now; }
    cache.at = now;
    if (now - cache.okAt > STALE_MS) cache.items = [];
  }
}

async function load(maxAge) {
  if (Date.now() - cache.at > maxAge) {
    inflight = inflight || refresh().finally(() => { inflight = null; });
    await inflight;
  }
  return cache;
}

const router = express.Router();

router.get('/', async (req, res) => {
  const me = String(req.telegramId);
  const c = await load(req.query.fresh === '1' ? FRESH_MS : CACHE_MS);
  const items = [], done = [];
  for (const x of c.items) {
    if ((x.done || []).includes(me)) { done.push({ id: x.id, crown: x.crown }); continue; }
    if (x.author === me) continue;                       // своё задание выполнить нельзя
    items.push({ id: x.id, kind: x.kind, title: x.title, duration: x.duration, poster: x.poster, crown: x.crown, left: x.left, link: x.link });
  }
  items.sort((a, b) => b.crown - a.crown);
  res.json({ items, done, help: c.help });
});

export default router;
