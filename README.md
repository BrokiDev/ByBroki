# Bot-Bybit

Algorithmic futures trading bot for **Bybit v5** built with **NestJS + TypeScript**.

Strategy: hedge-grid mean-reversion on ranging USDT perps, with native Bybit TP/SL.

## Quick start

```bash
cp .env.example .env   # fill in API keys (use TESTNET first!)
npm install
npm run start:dev
```

## Telegram commands

- `/status` — wallet balance & open positions
- `/scan` — force a market scan (read-only, no orders)
- `/report` — month-to-date PnL

## Architecture

```
src/
├── bybit/            # RestClientV5 wrapper, ensures Cross 6x + Hedge mode (3)
├── market-scanner/   # @Cron Top-50 scanner with ATR + range filters
├── strategy/         # Builds the grid plan (S/R, TP/SL, qty sizing)
├── execution/        # Places Long@S + Short@R with native TP/SL (hedge positionIdx 1/2)
├── telegram/         # Telegraf bot (status / scan / report)
├── common/           # Async helpers: safeAwait + withRetry (rate-limit aware)
└── config/           # Env validation
```

## Docker

```bash
docker build -t bot-bybit .
docker run -d --name bot-bybit --env-file .env --restart unless-stopped bot-bybit
```

## ⚠️ Disclaimer

This is educational software. Trade at your own risk. Always start on **testnet**
(`BYBIT_TESTNET=true`) and verify behavior before risking real funds.
