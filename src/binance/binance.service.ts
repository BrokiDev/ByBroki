import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import { safeAwait, withRetry } from '../common/async.utils';
import {
  ExchangeSymbol,
  FuturesAccount,
  IncomeRecord,
  InstrumentInfo,
  Kline,
  OpenAlgoOrder,
  OpenOrder,
  OrderSide,
  PositionRisk,
  PositionSide,
  Ticker24h,
} from './binance.types';

const MAINNET_URL = 'https://fapi.binance.com';
const TESTNET_URL = 'https://testnet.binancefuture.com';
const RECV_WINDOW = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const EXCHANGE_INFO_TTL_MS = 60 * 60 * 1000;

/**
 * Binance error codes we tolerate as "no-op success":
 * -4046: margin type already set
 * -4059: position side (hedge/one-way) already set
 * -4168: multi-assets mode forces cross margin, cannot switch
 */
const NOOP_CODES = new Set<number>([-4046, -4059, -4168]);

export class BinanceApiError extends Error {
  constructor(
    readonly code: number,
    readonly httpStatus: number,
    msg: string,
  ) {
    super(`Binance error code=${code} msg=${msg} (HTTP ${httpStatus})`);
    this.name = 'BinanceApiError';
  }
}

type Params = Record<string, string | number | boolean | undefined>;
type HttpMethod = 'GET' | 'POST' | 'DELETE';

/**
 * Minimal signed REST client for Binance USDⓈ-M Futures (no SDK dependency).
 * Ensures Hedge Mode (dualSidePosition) + Cross margin + leverage per symbol.
 */
@Injectable()
export class BinanceService implements OnModuleInit {
  private readonly logger = new Logger(BinanceService.name);
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly baseUrl: string;
  private readonly testnet: boolean;
  private readonly leverage: number;
  private timeOffsetMs = 0;
  private exchangeInfoCache: { symbols: ExchangeSymbol[]; expiresAt: number } | null =
    null;
  private readonly leverageEnsured = new Set<string>();

  constructor(private readonly config: ConfigService) {
    this.apiKey = this.config.get<string>('BINANCE_API_KEY') ?? '';
    this.apiSecret = this.config.get<string>('BINANCE_API_SECRET') ?? '';
    this.testnet =
      (this.config.get<string>('BINANCE_TESTNET') ?? 'true').toLowerCase() ===
      'true';
    this.baseUrl =
      this.config.get<string>('BINANCE_BASE_URL') ||
      (this.testnet ? TESTNET_URL : MAINNET_URL);
    this.leverage = Number(this.config.get<string>('DEFAULT_LEVERAGE') ?? '6');
  }

  get defaultLeverage(): number {
    return this.leverage;
  }

  async onModuleInit(): Promise<void> {
    this.logger.log(
      `Binance USDⓈ-M client ready (testnet=${this.testnet}, url=${this.baseUrl}).`,
    );

    await this.syncTime();

    const [accErr, account] = await safeAwait(this.getAccount());
    if (accErr || !account) {
      this.logger.error(`Failed to query futures account: ${accErr?.message}`);
      this.logger.error(
        'Hints: (1) BINANCE_TESTNET must match where the key was created. ' +
          '(2) Key needs "Enable Futures" permission (+ IP whitelist). ' +
          '(3) code=-2015/-2014 = invalid key/IP/permissions. ' +
          '(4) HTTP 451/403 = your server region is blocked by Binance (e.g. USA).',
      );
      throw accErr ?? new Error('Empty account response');
    }
    this.logger.log(
      `Wallet OK: balance=${Number(account.totalWalletBalance).toFixed(2)} USDT, available=${Number(account.availableBalance).toFixed(2)} USDT.`,
    );

    await this.ensureHedgeMode();
  }

  // ---------- Account setup ----------

  private async ensureHedgeMode(): Promise<void> {
    const current = await withRetry(() =>
      this.signed<{ dualSidePosition: boolean }>(
        'GET',
        '/fapi/v1/positionSide/dual',
      ),
    );
    if (current.dualSidePosition) {
      this.logger.log('Hedge mode already enabled.');
      return;
    }
    const [err] = await safeAwait(
      this.signed('POST', '/fapi/v1/positionSide/dual', {
        dualSidePosition: 'true',
      }),
    );
    if (err && !this.isNoop(err)) {
      // -4067/-4068: open orders/positions prevent switching. Orders need positionSide, so fail hard.
      throw new Error(
        `Cannot enable Hedge mode (${err.message}). Close all positions/orders and restart.`,
      );
    }
    this.logger.log('Hedge mode enabled (dualSidePosition=true).');
  }

  /** Ensures Cross margin + configured leverage on the symbol (cached per process). */
  async ensureCrossLeverage(symbol: string): Promise<void> {
    if (this.leverageEnsured.has(symbol)) return;

    const [marginErr] = await safeAwait(
      withRetry(() =>
        this.signed('POST', '/fapi/v1/marginType', {
          symbol,
          marginType: 'CROSSED',
        }),
      ),
    );
    if (marginErr && !this.isNoop(marginErr)) {
      this.logger.warn(`marginType(${symbol}) failed: ${marginErr.message}`);
    }

    const [levErr] = await safeAwait(
      withRetry(() =>
        this.signed('POST', '/fapi/v1/leverage', {
          symbol,
          leverage: this.leverage,
        }),
      ),
    );
    if (levErr) {
      this.logger.warn(`leverage(${symbol}) failed: ${levErr.message}`);
      return;
    }
    this.leverageEnsured.add(symbol);
    this.logger.log(`Cross ${this.leverage}x ensured on ${symbol}.`);
  }

  // ---------- Market data ----------

  async get24hTickers(): Promise<Ticker24h[]> {
    return withRetry(() => this.publicGet<Ticker24h[]>('/fapi/v1/ticker/24hr'));
  }

  async getExchangeSymbols(): Promise<ExchangeSymbol[]> {
    if (this.exchangeInfoCache && this.exchangeInfoCache.expiresAt > Date.now()) {
      return this.exchangeInfoCache.symbols;
    }
    const info = await withRetry(() =>
      this.publicGet<{ symbols: ExchangeSymbol[] }>('/fapi/v1/exchangeInfo'),
    );
    this.exchangeInfoCache = {
      symbols: info.symbols,
      expiresAt: Date.now() + EXCHANGE_INFO_TTL_MS,
    };
    return info.symbols;
  }

  async getInstrumentInfo(symbol: string): Promise<InstrumentInfo | null> {
    const symbols = await this.getExchangeSymbols();
    const s = symbols.find((x) => x.symbol === symbol);
    if (!s) return null;
    const filter = (type: string) => s.filters.find((f) => f.filterType === type);
    const price = filter('PRICE_FILTER');
    const lot = filter('LOT_SIZE');
    const notional = filter('MIN_NOTIONAL');
    return {
      tickSize: Number(price?.tickSize ?? '0.01'),
      stepSize: Number(lot?.stepSize ?? '0.001'),
      minQty: Number(lot?.minQty ?? '0.001'),
      minNotional: Number(notional?.notional ?? '5'),
    };
  }

  /** Klines in chronological order (oldest first). Last candle may be still open. */
  async getKlines(symbol: string, interval: string, limit: number): Promise<Kline[]> {
    const raw = await withRetry(() =>
      this.publicGet<Array<Array<string | number>>>('/fapi/v1/klines', {
        symbol,
        interval,
        limit,
      }),
    );
    return raw.map((k) => ({
      openTime: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5]),
    }));
  }

  // ---------- Account / trading ----------

  async getAccount(): Promise<FuturesAccount> {
    return withRetry(() => this.signed<FuturesAccount>('GET', '/fapi/v3/account'));
  }

  async getPositions(symbol?: string): Promise<PositionRisk[]> {
    const list = await withRetry(() =>
      this.signed<PositionRisk[]>('GET', '/fapi/v2/positionRisk', { symbol }),
    );
    return list.filter((p) => Number(p.positionAmt) !== 0);
  }

  async getOpenOrders(symbol?: string): Promise<OpenOrder[]> {
    return withRetry(() =>
      this.signed<OpenOrder[]>('GET', '/fapi/v1/openOrders', { symbol }),
    );
  }

  async getOpenAlgoOrders(symbol?: string): Promise<OpenAlgoOrder[]> {
    const res = await withRetry(() =>
      this.signed<OpenAlgoOrder[] | { orders?: OpenAlgoOrder[] }>(
        'GET',
        '/fapi/v1/openAlgoOrders',
        { symbol },
      ),
    );
    return Array.isArray(res) ? res : (res.orders ?? []);
  }

  async placeLimitOrder(p: {
    symbol: string;
    side: OrderSide;
    positionSide: PositionSide;
    quantity: string;
    price: string;
    clientOrderId?: string;
  }): Promise<{ orderId: number }> {
    // Not wrapped in withRetry: a timed-out POST may have been accepted; retrying could double the position.
    return this.signed<{ orderId: number }>('POST', '/fapi/v1/order', {
      symbol: p.symbol,
      side: p.side,
      positionSide: p.positionSide,
      type: 'LIMIT',
      timeInForce: 'GTC',
      quantity: p.quantity,
      price: p.price,
      newClientOrderId: p.clientOrderId,
    });
  }

  /**
   * Conditional close-all order (TP/SL) via the Algo Order API.
   * kind=SL -> STOP_MARKET on mark price; kind=TP -> TAKE_PROFIT_MARKET on last price.
   */
  async placeProtectiveOrder(p: {
    symbol: string;
    positionSide: PositionSide;
    kind: 'SL' | 'TP';
    triggerPrice: string;
  }): Promise<{ algoId: number }> {
    return this.signed<{ algoId: number }>('POST', '/fapi/v1/algoOrder', {
      algoType: 'CONDITIONAL',
      symbol: p.symbol,
      side: p.positionSide === 'LONG' ? 'SELL' : 'BUY',
      positionSide: p.positionSide,
      type: p.kind === 'SL' ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET',
      triggerPrice: p.triggerPrice,
      closePosition: 'true',
      workingType: p.kind === 'SL' ? 'MARK_PRICE' : 'CONTRACT_PRICE',
    });
  }

  async cancelAlgoOrder(algoId: number): Promise<void> {
    await withRetry(() => this.signed('DELETE', '/fapi/v1/algoOrder', { algoId }));
  }

  async closePositionMarket(
    symbol: string,
    positionSide: PositionSide,
    quantity: string,
  ): Promise<void> {
    await this.signed('POST', '/fapi/v1/order', {
      symbol,
      side: positionSide === 'LONG' ? 'SELL' : 'BUY',
      positionSide,
      type: 'MARKET',
      quantity,
    });
  }

  /** Income history (REALIZED_PNL, COMMISSION, FUNDING_FEE, ...), max 1000 per call. */
  async getIncome(startTime: number, endTime: number): Promise<IncomeRecord[]> {
    return withRetry(() =>
      this.signed<IncomeRecord[]>('GET', '/fapi/v1/income', {
        startTime,
        endTime,
        limit: 1000,
      }),
    );
  }

  // ---------- HTTP layer ----------

  private isNoop(err: Error): boolean {
    return err instanceof BinanceApiError && NOOP_CODES.has(err.code);
  }

  private async syncTime(): Promise<void> {
    const t0 = Date.now();
    const [err, res] = await safeAwait(
      this.publicGet<{ serverTime: number }>('/fapi/v1/time'),
    );
    if (err || !res) {
      this.logger.warn(`Time sync failed: ${err?.message}`);
      return;
    }
    const t1 = Date.now();
    this.timeOffsetMs = res.serverTime - Math.round((t0 + t1) / 2);
    if (Math.abs(this.timeOffsetMs) > 1000) {
      this.logger.warn(
        `Local clock is off by ${this.timeOffsetMs}ms vs Binance. Install chrony/NTP on the server.`,
      );
    }
  }

  private async publicGet<T>(path: string, params: Params = {}): Promise<T> {
    const qs = this.toQuery(params);
    return this.request<T>('GET', `${path}${qs ? `?${qs}` : ''}`, false);
  }

  private async signed<T = unknown>(
    method: HttpMethod,
    path: string,
    params: Params = {},
    isRetryAfterResync = false,
  ): Promise<T> {
    const qs = this.toQuery({
      ...params,
      recvWindow: RECV_WINDOW,
      timestamp: Date.now() + this.timeOffsetMs,
    });
    const signature = createHmac('sha256', this.apiSecret).update(qs).digest('hex');
    try {
      return await this.request<T>(method, `${path}?${qs}&signature=${signature}`, true);
    } catch (err) {
      // -1021: timestamp outside recvWindow -> resync clock once and retry.
      if (err instanceof BinanceApiError && err.code === -1021 && !isRetryAfterResync) {
        await this.syncTime();
        return this.signed<T>(method, path, params, true);
      }
      throw err;
    }
  }

  private async request<T>(method: HttpMethod, pathWithQuery: string, auth: boolean): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${pathWithQuery}`, {
        method,
        headers: auth ? { 'X-MBX-APIKEY': this.apiKey } : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      throw new Error(`${e.name}: ${e.message}${e.cause?.code ? ` (${e.cause.code})` : ''}`);
    }

    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }

    if (!res.ok) {
      const b = body as { code?: number; msg?: string } | null;
      throw new BinanceApiError(
        b?.code ?? res.status,
        res.status,
        b?.msg ?? text.slice(0, 200),
      );
    }
    return body as T;
  }

  private toQuery(params: Params): string {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') usp.append(k, String(v));
    }
    return usp.toString();
  }
}
