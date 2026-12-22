/**
 * Lightweight runtime validator for env vars (no joi dependency).
 */
export interface EnvVars {
  BINANCE_API_KEY: string;
  BINANCE_API_SECRET: string;
  BINANCE_TESTNET: string;
  BINANCE_BASE_URL?: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHAT_ID: string;
  DEFAULT_LEVERAGE: string;
  RISK_PER_TRADE_USDT: string;
  QUOTE_COIN: string;
  SCAN_INTERVAL_CRON: string;
  TOP_N_SYMBOLS: string;
  ATR_PERIOD: string;
  MAX_ATR_PCT: string;
  MIN_ATR_PCT: string;
  RANGE_LOOKBACK: string;
  SL_BUFFER_PCT: string;
}

const REQUIRED: (keyof EnvVars)[] = [
  'BINANCE_API_KEY',
  'BINANCE_API_SECRET',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
];

export function configValidationSchema(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const missing = REQUIRED.filter(
    (k) => !config[k] || String(config[k]).startsWith('replace_me'),
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required env vars: ${missing.join(', ')}. Check your .env file.`,
    );
  }
  return config;
}
