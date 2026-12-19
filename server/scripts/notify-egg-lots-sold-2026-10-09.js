// One-shot досылка (2026-10-09, Oleg): продавцам лотов яиц не приходило уведомление о продаже
// (в /api/market/buy его не было). Шлём ОДНО сводное сообщение каждому продавцу, чьи лоты
// купили за последние сутки. Notify only: НИКАКИХ балансов/выплат здесь не трогается.
// Bid-fill'ы не трогаем (там продавец сам нажал «продать»), василиски уведомлялись и раньше.
// Локализовано. Idempotent via LOCAL progress file.
//   node scripts/notify-egg-lots-sold-2026-10-09.js --until=<unix> [--dry-run | --force]
import fs from 'fs';
import db from '../db.js';

const argv = process.argv.slice(2);
const args = new Set(argv);
const DRY_RUN = args.has('--dry-run'); const FORCE = args.has('--force');
const FROM = 1791461406;   // 24ч до запроса Олега
const UNTIL = Number((argv.find(a => a.startsWith('--until=')) || '').split('=')[1]) || Math.floor(Date.now() / 1000);
const PROGRESS_FILE = '/app/server/.notify-egg-lots-sold-2026-10-09.json';
const LINK = 'https://t.me/BasiliskCrownvilleBot?startapp';

let LANG_MAP = {};
try { LANG_MAP = JSON.parse(fs.readFileSync('/app/server/crownville-langs.json', 'utf8')); } catch (_) {}
const RU_LANGS = new Set(['ru', 'be', 'kk', 'ky', 'tg', 'uz']);
const PT_LANGS = new Set(['pt']); const ES_LANGS = new Set(['es', 'ca', 'gl']);
const TR_LANGS = new Set(['tr', 'az']); const AR_LANGS = new Set(['ar', 'fa', 'ur']);
function detectLang(p) {
  const code = (LANG_MAP[String(p.id)] || '').split('-')[0].toLowerCase();
  if (code === 'uk') return 'uk';
  if (RU_LANGS.has(code)) return 'ru'; if (PT_LANGS.has(code)) return 'pt';
  if (ES_LANGS.has(code)) return 'es'; if (TR_LANGS.has(code)) return 'tr';
  if (AR_LANGS.has(code)) return 'ar'; if (code === 'en') return 'en';
  if (/[а-яёА-ЯЁ]/.test(p.username || '')) return 'ru'; return 'en';
}
const go = (label) => `\n\n👉 <a href="${LINK}">${label}</a>`;

// k = лотов продано, n = яиц всего
const TEXTS = {
  ru: (k, n) => `💰 <b>Твои лоты яиц проданы!</b>\nЗа последние сутки куплено лотов: <b>${k}</b>, всего <b>${n} 🥚</b>.\nCROWN за продажу (за вычетом комиссии 10%) уже зачислены на баланс.` + go('Открыть Василиски'),
  uk: (k, n) => `💰 <b>Твої лоти яєць продано!</b>\nЗа останню добу куплено лотів: <b>${k}</b>, усього <b>${n} 🥚</b>.\nCROWN за продаж (за вирахуванням комісії 10%) вже зараховано на баланс.` + go('Відкрити Василіски'),
  en: (k, n) => `💰 <b>Your egg lots were sold!</b>\nLots bought in the last 24 hours: <b>${k}</b>, <b>${n} 🥚</b> in total.\nCROWN for the sale (minus the 10% fee) is already on your balance.` + go('Open Basilisk'),
  es: (k, n) => `💰 <b>¡Tus lotes de huevos se vendieron!</b>\nLotes comprados en las últimas 24 horas: <b>${k}</b>, <b>${n} 🥚</b> en total.\nLos CROWN de la venta (menos la comisión del 10%) ya están en tu saldo.` + go('Abrir Basilisk'),
  pt: (k, n) => `💰 <b>Seus lotes de ovos foram vendidos!</b>\nLotes comprados nas últimas 24 horas: <b>${k}</b>, <b>${n} 🥚</b> no total.\nOs CROWN da venda (menos a taxa de 10%) já estão no seu saldo.` + go('Abrir Basilisk'),
  tr: (k, n) => `💰 <b>Yumurta lotların satıldı!</b>\nSon 24 saatte satın alınan lot: <b>${k}</b>, toplam <b>${n} 🥚</b>.\nSatıştan gelen CROWN (%10 komisyon düşülerek) bakiyene eklendi.` + go("Basilisk'i aç"),
  ar: (k, n) => `💰 <b>تم بيع عروض البيض الخاصة بك!</b>\nالعروض المشتراة خلال آخر 24 ساعة: <b>${k}</b>، بإجمالي <b>${n} 🥚</b>.\nتمت إضافة CROWN مقابل البيع (بعد خصم عمولة 10%) إلى رصيدك.` + go('افتح Basilisk'),
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const loadProgress = () => { try { return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8')); } catch { return null; } };
const saveProgress = (o) => { try { fs.writeFileSync(PROGRESS_FILE, JSON.stringify(o)); } catch (_) {} };

async function main() {
  await db.init();
  const botToken = process.env.BOT_TOKEN;
  if (!botToken && !DRY_RUN) { console.error('[lotsold] BOT_TOKEN not set. Aborting.'); process.exit(1); }
  const existing = loadProgress();
  if (existing && existing.status === 'done' && !FORCE) { console.log('[lotsold] Already completed — use --force.'); process.exit(0); }
  const alreadySent = new Set((existing?.sentChatIds || []).map(String));

  // Проданные SELL-лоты (не bid / bidfill) без уведомления: окно [FROM, UNTIL).
  const bySeller = {};
  for (const o of Object.values(db.data.eggOrders)) {
    if (o.status !== 'sold' || o.side || !o.sellerId || !(o.soldAt >= FROM && o.soldAt < UNTIL)) continue;
    const s = bySeller[o.sellerId] || (bySeller[o.sellerId] = { lots: 0, eggs: 0 });
    s.lots++; s.eggs += o.amount;
  }
  const rows = Object.entries(bySeller).map(([id, s]) => ({ id, ...s, p: db.getPlayer(id) }));
  const recipients = rows.filter(r => r.p && r.p.notifications !== false && /^\d+$/.test(r.id) && !alreadySent.has(r.id));
  console.log(`[lotsold] window ${FROM}..${UNTIL} sellers=${rows.length} toSend=${recipients.length} lots=${rows.reduce((a, r) => a + r.lots, 0)} eggs=${rows.reduce((a, r) => a + r.eggs, 0)}`);
  for (const r of recipients) console.log(`[lotsold]  ${r.id} lang=${detectLang(r.p)} lots=${r.lots} eggs=${r.eggs}`);
  if (DRY_RUN) { console.log('[lotsold] --dry-run: nothing sent.'); await sleep(200); process.exit(0); }

  const sentChatIds = [...alreadySent]; let sent = 0, failed = 0;
  for (const r of recipients) {
    const text = (TEXTS[detectLang(r.p)] || TEXTS.en)(r.lots, r.eggs);
    try {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: Number(r.id), text, parse_mode: 'HTML', disable_web_page_preview: true }), signal: AbortSignal.timeout(15000) });
      const data = await res.json();
      if (data.ok) { sent++; sentChatIds.push(r.id); }
      else { failed++; console.warn(`[lotsold] ${r.id}: ${data.description || res.status}`); if (res.status === 429 && data.parameters?.retry_after) await sleep((data.parameters.retry_after + 1) * 1000); }
    } catch (e) { failed++; console.warn(`[lotsold] ${r.id}: ${e.message}`); }
    saveProgress({ status: 'running', total: recipients.length, sent, failed, sentChatIds });
    await sleep(60);
  }
  saveProgress({ status: 'done', finishedAt: Math.floor(Date.now() / 1000), total: recipients.length, sent, failed, sentChatIds });
  console.log(`[lotsold] DONE sent=${sent} failed=${failed} total=${recipients.length}`);
  await sleep(1500); process.exit(0);
}
main().catch(e => { console.error('[lotsold] FATAL', e); process.exit(1); });
