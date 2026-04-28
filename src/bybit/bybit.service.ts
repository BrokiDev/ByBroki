import {
  Injectable,
  Logger,
  OnModuleInit,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RestClientV5 } from 'bybit-api';
import { withRetry, safeAwait } from '../common/async.utils';

/**
 * Bybit v5 retCodes we tolerate as "no-op success":
 * - 110025: position mode not modified
 * - 110043: leverage not modified
 * - 34036:  cross/isolated margin mode not modified
 * - 110026: margin mode not modified
 * - 100028: unified account does not allow per-symbol margin switch (UTA)
 */
const NOOP_RET_CODES = new Set<number>([110025, 110043, 110026, 34036, 100028]);

@Injectable()
export class BybitService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(BybitService.name);
  private _client!: RestClientV5;
  private readonly category: 'linear' | 'inverse' | 'spot';
  private readonly leverage: number;

  constructor(private readonly config: ConfigService) {
    this.category =
      (this.config.get<string>('CATEGORY') as 'linear') ?? 'linear';
    this.leverage = Number(this.config.get<string>('DEFAULT_LEVERAGE') ?? '6');
  }

  get client(): RestClientV5 {
    return this._client;
  }

  get tradeCategory(): 'linear' | 'inverse' | 'spot' {
    return this.category;
  }

  get defaultLeverage(): number {
    return this.leverage;
  }

  async onModuleInit(): Promise<void> {
    const testnet =
      (this.config.get<string>('BYBIT_TESTNET') ?? 'true').toLowerCase() ===
      'true';

    this._client = new RestClientV5({
      key: this.config.get<string>('BYBIT_API_KEY'),
      secret: this.config.get<string>('BYBIT_API_SECRET'),
      testnet,
      recv_window: 10_000,
    });

    this.logger.log(
      `Bybit v5 client ready (testnet=${testnet}, category=${this.category}).`,
    );

    // Verify connectivity & credentials early.
    const [walletErr] = await safeAwait(
      withRetry(() =>
        this._client.getWalletBalance({ accountType: 'UNIFIED' }),
      ),
    );
    if (walletErr) {
      this.logger.error(
        `Failed to query wallet: ${walletErr.message}`,
      );
      this.logger.error(
        `Hints: (1) Check BYBIT_TESTNET matches the env where the API key was created. ` +
          `(2) Ensure the key has "Contract - Orders & Positions" + "Wallet - Account Transfer" read permissions. ` +
          `(3) If you see retCode=10003/10004 the key/secret is wrong. retCode=10005 = no permission.`,
      );
      throw walletErr;
    }

    // Ensure account-wide Hedge Mode (positionMode = 3) for the quote coin.
    await this.ensureHedgeMode();
  }

  async onApplicationShutdown(): Promise<void> {
    this.logger.log('Shutting down Bybit service.');
  }

  /**
   * Sets account into Hedge mode (mode 3) for all USDT linear perps.
   * Idempotent: ignores 110025 ("not modified").
   */
  private async ensureHedgeMode(): Promise<void> {
    const quoteCoin = this.config.get<string>('QUOTE_COIN') ?? 'USDT';
    const [err, res] = await safeAwait(
      withRetry(() =>
        this._client.switchPositionMode({
          category: 'linear',
          coin: quoteCoin,
          mode: 3, // 0=One-Way, 3=Hedge
        }),
      ),
    );
    if (err) {
      this.logger.warn(`switchPositionMode threw: ${err.message}`);
      return;
    }
    if (res && res.retCode !== 0 && !NOOP_RET_CODES.has(res.retCode)) {
      this.logger.warn(
        `switchPositionMode retCode=${res.retCode} msg=${res.retMsg}`,
      );
    } else {
      this.logger.log(`Hedge mode (3) ensured for ${quoteCoin}.`);
    }
  }

  /**
   * Ensures the symbol is in Cross Margin and uses configured leverage.
   * Must be called BEFORE placing the first order on a symbol.
   */
  async ensureCrossLeverage(symbol: string): Promise<void> {
    // 1) Cross margin (tradeMode: 0 = cross, 1 = isolated)
    const [marginErr, marginRes] = await safeAwait(
      withRetry(() =>
        this._client.switchIsolatedMargin({
          category: 'linear',
          symbol,
          tradeMode: 0,
          buyLeverage: String(this.leverage),
          sellLeverage: String(this.leverage),
        }),
      ),
    );
    if (marginErr) {
      this.logger.warn(
        `switchIsolatedMargin(${symbol}) threw: ${marginErr.message}`,
      );
    } else if (
      marginRes &&
      marginRes.retCode !== 0 &&
      !NOOP_RET_CODES.has(marginRes.retCode)
    ) {
      this.logger.warn(
        `switchIsolatedMargin(${symbol}) retCode=${marginRes.retCode} msg=${marginRes.retMsg}`,
      );
    }

    // 2) Set leverage (idempotent)
    const [levErr, levRes] = await safeAwait(
      withRetry(() =>
        this._client.setLeverage({
          category: 'linear',
          symbol,
          buyLeverage: String(this.leverage),
          sellLeverage: String(this.leverage),
        }),
      ),
    );
    if (levErr) {
      this.logger.warn(`setLeverage(${symbol}) threw: ${levErr.message}`);
      return;
    }
    if (
      levRes &&
      levRes.retCode !== 0 &&
      !NOOP_RET_CODES.has(levRes.retCode)
    ) {
      this.logger.warn(
        `setLeverage(${symbol}) retCode=${levRes.retCode} msg=${levRes.retMsg}`,
      );
    } else {
      this.logger.log(`Cross ${this.leverage}x ensured on ${symbol}.`);
    }
  }
}
