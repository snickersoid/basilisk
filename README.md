# Basilisks — event app (Crownville ecosystem)

Standalone, time-limited Telegram mini-app + bot. Mine eggs → craft basilisks →
merge 3→1 up the tiers (Common → Silver → Gold → Platinum). Dynamic craft cost
and game mint price grow with a global counter `C` (Money-Mining / «ДД» model),
so Platinum stays rare without a hard cap. Fully isolated from Crownville (own
DB, wallets, bot); the only link to the main game is the post-event artifact
mint via a signed internal API.

Design source of truth: `plans/basilisk-*.md` + the cofounder deck at
`basilisk.test.crownville.online`.

## Structure

```
basilisk/
  client/   React + Vite mini-app (TonConnect). Tabs: Ферма / Рынок / Кошелёк / Таски
  server/   Express API + Postgres + pollers
    config.js     all economy knobs + dynamic curves (craftRatio, commonEggCost, mintPrice)
    economy.js    egg emission, craft, merge, counter C
    routes/       farm, market, wallet, tasks, mint, admin
    wallet.js     event deposit + payout wallets (BIP-39 payout)
    auto-payout.js withdrawal queue (anti-double)
    deposits.js   incoming-TON poller (credit by comment = telegramId)
    pollers.js    deposits / order-expiry / event lifecycle
    scripts/sim-economy.js   Stage-1 calibration tool
  bot/      event Telegram bot (long-poll, web_app button)
  Dockerfile, docker-compose.prod.yml, nginx/
```

## Local dev

```bash
# server
cd server && npm install && DATABASE_URL=postgres://... node index.js
# client
cd client && npm install && npm run dev    # proxies /api -> :3001
```

Without a BOT_TOKEN the server lets you pass `X-Dev-Telegram-Id` for testing.

## Economy calibration (Э1)

```bash
cd server && npm run sim          # prints Platinum/Gold/Silver counts
SIM_DAYS=45 SIM_POP=3000 npm run sim
```

Tune `*_STEP_C` / `*_SCALE_C` in `config.js` until Platinum ≈ 10.

## Deploy (isolated stack)

Containers run on the **beta box `<SERVER_IP>`** under `/root/projects/basilisk`;
nginx on the main server `<SERVER_IP>` reverse-proxies `app.basilisk.test.crownville.online`
→ `<SERVER_IP>:3056`. Full procedure + gotchas: `.cursor/rules/basilisk-deploy.mdc`.

1. Fill `.env.prod` (BOT_TOKEN, DB_PASSWORD, wallet mnemonics, ADMIN_PASS, EVENT_MINT_SECRET, INTERNAL_SECRET, SERVER_INTERNAL_URL).
2. `docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build` under `/root/projects/basilisk`.
   ⚠️ `--env-file .env.prod` is REQUIRED — `${DB_PASSWORD}` interpolation comes from it, not from `env_file:`.
3. nginx vhost already points `app.basilisk.test.crownville.online` → `<SERVER_IP>:3056` (see `nginx/`).
4. Bot auto-registers commands; `/start` opens the mini-app.

Container port: **3056** → internal 3001. Wallets/mint stay disabled until
mnemonics + `BASILISK_MINT_ENABLED` are configured.

## Status

- ✅ Э2 skeleton (client+server+bot+compose, TG-auth)
- ✅ Э3 core (mining, dynamic craft/merge, counter C)
- ✅ Э4 market (P2P, floor, LIFO, quotas) + wallets/withdraw queue (BIP-39)
- ✅ Э6 mint integration (outgoing, idempotent, behind `BASILISK_MINT_ENABLED`)
- ✅ Э7 partner tasks (subscribe verify via getChatMember)
- ⏳ Э1 economy calibration (sim present, curves to finalize)
- ⏳ Э5 ranking + rewards distribution (post-event)
- ⏳ Э8 NFT sub-stage (post-event)
- ⏳ Crownville-side `/api/internal/basilisk/mint` endpoint (separate, main-game change)
```
