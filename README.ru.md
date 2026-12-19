# Basilisk

[English version](README.md)

Basilisk - игра в Telegram с цепочкой крафта существ (Baby, Teen, Adult, Legend), механикой Гидры, рынком, OTC-переводами, рекламным такси и конкурсным модулем. В репозитории сервер игры, бот, клиент и утилиты.

## Стек

Node.js, PostgreSQL, Docker, TON, Express

## Запуск

```bash
cd server
npm install
cp .env.example .env   # заполните своими значениями
npm start
```

Docker: `docker compose up -d --build` (see the compose file; provide your own `.env`).

В репозитории нет секретов, данных игроков, баз и логов. Все секреты читаются из переменных окружения (см. `.env.example`).

## Ссылки

- (none)

## Статус

Это срез живой боевой игры. Изменения автопилота и разработчиков игры синхронизируются сюда раз в сутки настоящими изменениями кода.

## Лицензия

Все права защищены (см. `LICENSE`).
