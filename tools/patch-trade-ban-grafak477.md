# Патч: запрет торговли и выплат для @Grafak477 и твинов (НЕ ПРИМЕНЁН)

Задача Дрона 2026-11-13. Касается выплат → по CLAUDE.md нужен «прямое слово» владельца.
Патч только ЗАПРЕЩАЕТ движение средств наружу/торговлю, ничего не выплачивает.

## Аккаунты
Доказанные твины (общий кошелёк / выводы на кошелёк друг друга):
- 5943995738 @Grafak477 — кошелёк UQAc6H1J…3Ay3b, выводил и на UQB5GK…pxKFF
- 8827812134 (без ника, реф Grafak) — тот же кошелёк UQAc6H1J…, 3541 CROWN выведено
- 8202303990 @Groove0409 (реф Grafak) — тот же кошелёк UQAc6H1J…, выводил и на UQB5GK…
- 8598539718 (без ника, реф Grafak) — владелец кошелька UQB5GK…pxKFF
Подозрительные (не доказано, решает владелец): 866564269 @Iloveleto13 (реф Groove, 129 522 яиц, 29 золот.),
8881974638 @StoryX_0 (реф 8827812134, 23 539 яиц).

## 1. server/index.js — после строки `app.use(express.json({ limit: '256kb' }));`
```js
// Запрет торговли/выплат для отдельных аккаунтов (tradeBlocked, Дрон 2026-11-13).
// Режет любые POST на рынках, кошельке (вывод, перевод в Crownville), CrownPay и золоте.
const TRADE_PREFIXES = ['/api/market', '/api/basilisk-market', '/api/golden', '/api/wallet', '/api/crownpay'];
app.use((req, res, next) => {
  if (req.method !== 'POST' || !TRADE_PREFIXES.some(p => req.path.startsWith(p))) return next();
  telegramAuth(req, res, () => {
    const p = db.getPlayer(req.telegramId);
    if (p && (p.tradeBlocked || p.withdrawBlocked)) return res.status(403).json({ error: 'trade_blocked' });
    next();
  });
});
```
(Исключить `/api/crownpay/fulfil` — у него своя авторизация: добавить `&& !req.path.startsWith('/api/crownpay/fulfil')`.)

## 2. server/routes/admin.js — новый эндпоинт
```js
// Заблокировать/разблокировать торговлю и выплаты. Body: { telegramIds:[...], blocked:true|false }
// Открытые лоты/заявки игрока снимаются стандартным cancel (эскроу возвращается ему же, внутри игры).
router.post('/restrict', auth, (req, res) => {
  const ids = (req.body?.telegramIds || []).map(x => String(x).replace(/\D/g, '')).filter(Boolean);
  const blocked = req.body?.blocked !== false;
  const out = ids.map(id => {
    const p = db.getPlayer(id);
    if (!p) return { id, error: 'not_found' };
    const u = db.updatePlayer(id, { tradeBlocked: blocked, withdrawBlocked: blocked });
    return { id, tradeBlocked: !!u.tradeBlocked, withdrawBlocked: !!u.withdrawBlocked };
  });
  res.json({ ok: true, out });
});
```

## 3. /root/bsk-admin.sh — команда
`restrict <id,id,...>` / `unrestrict <id,...>` → POST /restrict.

## Уже работает без правок
- `withdrawBlocked` уже проверяют `/wallet/withdraw-crown` и auto-payout (auto-payout.js:134).
- Нужно проверить: снятие их открытых лотов/заявок на рынках яиц, золота, василисков.
