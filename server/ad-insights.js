// ADX 26.11: подсказка цены при размещении и отчёт рекламодателю. Только чтение.
const DAY = 86400;
const WINDOW = 90 * DAY;

const rewardOf = (t) => Number(t.rewardCurrency === 'tons' ? t.rewardTons : t.rewardCurrency === 'scales' ? (Number(t.rewardScales) || 0) / 100 : t.rewardEggs) || 0;   // COINS-2212: монетки → CROWN
const curOf = (t) => (t.rewardCurrency === 'scales' ? 'tons' : t.rewardCurrency || 'eggs');
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Один проход по игрокам: кто и когда выполнил, у кого награду отозвали за отписку.
export function buildIndex(players) {
  const idx = new Map();
  const at = (id) => {
    let r = idx.get(id);
    if (!r) { r = { done: 0, revoked: 0, times: [] }; idx.set(id, r); }
    return r;
  };
  for (const p of players) {
    for (const id of p.tasksDone || []) {
      const r = at(id);
      r.done++;
      const ts = Number(p.tasksDoneAt?.[id]) || 0;
      if (ts) r.times.push(ts);
    }
    for (const id of Object.keys(p.subRevoked || {})) at(id).revoked++;
  }
  return idx;
}

// Договорные задания считаются по принятым отчётам, остальные — по отметкам игроков.
function statsOf(task, idx) {
  if (task.type === 'contract') {
    const ok = (task.submissions || []).filter((s) => s.status === 'approved');
    return { done: ok.length, revoked: 0, times: ok.map((s) => Number(s.decidedAt || s.approvedAt) || 0).filter(Boolean) };
  }
  return idx.get(task.id) || { done: 0, revoked: 0, times: [] };
}

export function priceHint(tasks, idx, { type, currency, price }, now) {
  const cur = currency === 'eggs' ? 'eggs' : 'tons';   // COINS-2212
  const history = [];
  for (const t of tasks) {
    if (!t.adStatus || t.type !== type || curOf(t) !== cur) continue;
    const created = Number(t.createdAt) || 0;
    const total = Number(t.budgetTotal) || 0;
    if (total < 1 || now - created > WINDOW || now - created < DAY) continue;
    const s = statsOf(t, idx);
    history.push({
      reward: rewardOf(t),
      fill: Math.min(1, s.done / total),
      day: s.times.length || !s.done ? s.times.filter((x) => x - created <= DAY).length : null,
    });
  }
  const p = Number(price) || 0;
  const near = p > 0 ? history.filter((h) => h.reward >= p * 0.7 && h.reward <= p * 1.5) : [];
  const good = history.filter((h) => h.fill >= 0.8).map((h) => h.reward);
  const days = near.map((h) => h.day).filter((x) => x !== null);
  return {
    near: near.length >= 3
      ? { n: near.length, fillPct: Math.round(median(near.map((h) => h.fill)) * 100), per24h: days.length >= 3 ? Math.round(median(days)) : null }
      : null,
    // договорные задания разной сложности: советовать по ним цену нельзя
    goodPrice: type !== 'contract' && good.length >= 3 ? median(good) : null,
  };
}

// stayed известен только там, где отписки действительно перепроверяются (подписка за яйца).
export function adReport(task, idx) {
  const s = statsOf(task, idx);
  const checked = (task.type === 'join' || task.type === 'subscribe') && (task.rewardCurrency || 'eggs') === 'eggs';
  return {
    done: s.done,
    left: checked ? s.revoked : null,
    stayed: checked ? Math.max(0, s.done - s.revoked) : null,
  };
}
