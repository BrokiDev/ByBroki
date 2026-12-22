# Bot-Binance

Algorithmic futures trading bot for **Binance USDⓈ-M Futures** built with **NestJS + TypeScript**.

Strategy: hedge-grid mean-reversion on ranging USDT perpetuals, filtered by a daily EMA200 macro trend.

## Quick start

```bash
cp .env.example .env   # fill in API keys (use TESTNET first!)
npm install
npm run start:dev
```

## Telegram commands

- `/status` — wallet balance & open positions
- `/scan` — force a market scan (read-only, no orders)
- `/suggest` — suggestions from the last scan
- `/macro` — EMA200 macro bias
- `/report` — month-to-date realized PnL, fees and funding

## How TP/SL works on Binance

Binance does not attach TP/SL to a limit order, so each leg is:

1. `LIMIT` entry (`positionSide` LONG/SHORT, Hedge mode).
2. `STOP_MARKET` (SL, mark price) + `TAKE_PROFIT_MARKET` (TP, last price) as close-position **Algo Orders**.
3. `ProtectionService` runs every 30s: re-arms missing TP/SL on open positions, closes at market
   if a level was already crossed, and cancels leftover orders once a leg is finished.

Plans are persisted in `data/plans.json` so protection survives restarts.

## Architecture

```
src/
├── binance/          # Signed REST client (fetch + HMAC), Hedge mode, Cross + leverage
├── market-scanner/   # @Cron Top-50 scanner with ATR + range filters
├── macro/            # EMA200 daily trend filter
├── strategy/         # Builds the grid plan (S/R, TP/SL, qty sizing)
├── execution/        # Entries + TP/SL algo orders + protection guardian
├── telegram/         # Telegraf bot + event notifications
├── common/           # Async helpers: safeAwait + withRetry (rate-limit aware)
└── config/           # Env validation
```

## Docker

```bash
docker build -t bot-binance .
docker run -d --name bot-binance --env-file .env -v $(pwd)/data:/app/data --restart unless-stopped bot-binance
```

## ⚠️ Disclaimer

This is educational software. Trade at your own risk. Always start on **testnet**
(`BINANCE_TESTNET=true`) and verify behavior before risking real funds.
Binance blocks some regions (e.g. USA servers return HTTP 451) — host your VPS accordingly.
