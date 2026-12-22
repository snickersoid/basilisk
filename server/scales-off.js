// COINS-2212 (Олег 22.12.2026): вывод чешуек из игры. Настройка settings.scalesOff = { at, until, conv }.
//  • сразу: рынок чешуек закрыт, лоты и заявки возвращены владельцам (scalesMktCloseAll — повтор ничего не меняет);
//  • до until (3 дня) старые чешуйки можно собрать в золотые яйца (102 → 1);
//  • после until остаток у каждого игрока становится CROWN: 1 чешуйка = 0,01. Обнуление чешуек и зачисление — одна
//    запись игрока, поэтому рестарт или повтор не зачислит дважды. Забаненные и фонд рекламы (FUND_ID) — не трогаем.
import db from './db.js';
import { FUND_ID, coinsPatch, toCrown } from './coins.js';
import { scalesMktCloseAll } from './routes/scalesmkt.js';

const KEY = 'scalesOff', WINDOW_SEC = Number(process.env.SCALES_OFF_WINDOW_SEC) || 3 * 86400;
const sec = () => Math.floor(Date.now() / 1000);
export const scalesOffState = () => db.getSetting(KEY, null);
export const scalesUntil = () => Number(scalesOffState()?.until) || 0;
export const scalesOpen = () => sec() < scalesUntil();
export const oldScalesOf = (p) => (String(p?.id) === FUND_ID ? 0 : Math.max(0, Math.floor(Number(p?.goldScales) || 0)));

export function convertScales() {
  if (!scalesUntil() || scalesOpen()) return 0;
  const at = sec();
  let n = 0, sum = 0;
  for (const x of db.listPlayers()) {
    const q = oldScalesOf(x);
    if (!q || x.banned) continue;
    const p = db.getPlayer(x.id);
    db.updatePlayer(p.id, { goldScales: 0, ...coinsPatch(p, q), scalesConv: { n: (p.scalesConv?.n || 0) + q, at } });
    console.log(`[scales-off] ${p.id}: ${q} чешуек → ${toCrown(q)} CROWN (${p.crown || 0} → ${db.getPlayer(p.id).crown})`);
    n++; sum += q;
  }
  if (n) {
    const s = scalesOffState(), c = s.conv || {};
    db.setSetting(KEY, { ...s, conv: { players: (c.players || 0) + n, scales: (c.scales || 0) + sum, crown: toCrown((c.scales || 0) + sum), at } });
    console.log(`[scales-off] переведено: ${n} игроков, ${sum} чешуек = ${toCrown(sum)} CROWN`);
  }
  return n;
}
function tick() {
  try { scalesMktCloseAll(); convertScales(); } catch (e) { console.error('[scales-off]', e.message); }
}
export function startScalesOff() {
  if (!scalesOffState()) { const at = sec(); db.setSetting(KEY, { at, until: at + WINDOW_SEC }); console.log(`[scales-off] чешуйки закрыты, окно сборки ${WINDOW_SEC} с`); }
  tick();
  setInterval(tick, 60_000).unref?.();
}
