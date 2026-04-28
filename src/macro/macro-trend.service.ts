import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BybitService } from '../bybit/bybit.service';
import { safeAwait, withRetry } from '../common/async.utils';

export type MacroBias = 'BULL' | 'BEAR' | 'NEUTRAL';

export interface TrendSnapshot {
  bias: MacroBias;
  price: number;
  ema200: number;
  distancePct: number; // (price - ema) / ema * 100
  computedAt: number;
}

interface CacheEntry {
  snapshot: TrendSnapshot;
  expiresAt: number;
}

/**
 * Computes the EMA200 on the daily timeframe for any symbol and exposes
 * a macro bias (BULL / BEAR / NEUTRAL). Used as a directional filter
 * to avoid fading strong trends.
 *
 * Cache TTL = 1 hour (daily EMA changes very slowly).
 */
@Injectable()
export class MacroTrendService implements OnModuleInit {
  private readonly logger = new Logger(MacroTrendService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly cacheTtlMs: number;
  private readonly emaPeriod = 200;
  private readonly neutralBandPct: number;
  private readonly enabled: boolean;
  private readonly anchorSymbol: string;

  constructor(
    private readonly config: ConfigService,
    private readonly bybit: BybitService,
  ) {
    this.cacheTtlMs = 60 * 60 * 1000; // 1h
    this.neutralBandPct = Number(
      this.config.get<string>('MACRO_NEUTRAL_BAND_PCT') ?? '1.0',
    );
    this.enabled =
      (this.config.get<string>('MACRO_FILTER_ENABLED') ?? 'true').toLowerCase() ===
      'true';
    this.anchorSymbol = this.config.get<string>('MACRO_ANCHOR_SYMBOL') ?? 'BTCUSDT';
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.warn('Macro EMA200 filter DISABLED via env.');
      return;
    }
    // Pre-warm anchor (BTC) so the first scan has a fresh value.
    const [err, snap] = await safeAwait(this.getTrend(this.anchorSymbol));
    if (err) {
      this.logger.warn(
        `Failed to pre-warm anchor ${this.anchorSymbol}: ${err.message}`,
      );
    } else if (snap) {
      this.logger.log(
        `Anchor ${this.anchorSymbol} bias=${snap.bias} price=${snap.price} ema200=${snap.ema200.toFixed(2)} (${snap.distancePct >= 0 ? '+' : ''}${snap.distancePct.toFixed(2)}%)`,
      );
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getAnchorSymbol(): string {
    return this.anchorSymbol;
  }

  /**
   * Returns the current macro bias for a symbol.
   * Uses 1D klines and EMA(200). Cached for 1h per symbol.
   */
  async getTrend(symbol: string): Promise<TrendSnapshot | null> {
    const cached = this.cache.get(symbol);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.snapshot;
    }

    const [err, res] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getKline({
          category: 'linear',
          symbol,
          interval: 'D',
          limit: 250, // need >= emaPeriod + buffer
        }),
      ),
    );
    if (err || !res || res.retCode !== 0) {
      this.logger.debug(
        `EMA200 kline failed for ${symbol}: ${err?.message ?? res?.retMsg}`,
      );
      return null;
    }

    const raw = (res.result?.list ?? []) as string[][];
    if (raw.length < this.emaPeriod + 1) return null;

    // Bybit returns DESC (newest first). Reverse to chronological.
    const closes = raw
      .slice()
      .reverse()
      .map((k) => Number(k[4]));

    const ema = this.computeEma(closes, this.emaPeriod);
    const price = closes[closes.length - 1];
    const distancePct = ((price - ema) / ema) * 100;

    let bias: MacroBias;
    if (Math.abs(distancePct) < this.neutralBandPct) bias = 'NEUTRAL';
    else if (distancePct > 0) bias = 'BULL';
    else bias = 'BEAR';

    const snapshot: TrendSnapshot = {
      bias,
      price,
      ema200: ema,
      distancePct,
      computedAt: Date.now(),
    };
    this.cache.set(symbol, {
      snapshot,
      expiresAt: Date.now() + this.cacheTtlMs,
    });
    return snapshot;
  }

  /**
   * Returns the anchor (BTC) trend snapshot.
   */
  async getAnchorTrend(): Promise<TrendSnapshot | null> {
    return this.getTrend(this.anchorSymbol);
  }

  /**
   * Decides whether a directional bias is allowed given macro context.
   * - LONG  allowed if anchor is BULL or NEUTRAL, AND symbol is not BEAR
   * - SHORT allowed if anchor is BEAR or NEUTRAL, AND symbol is not BULL
   * - NEUTRAL_GRID allowed only if anchor is NEUTRAL (rangiest macro condition)
   *
   * Returns { allowed, reason }.
   */
  async evaluateBias(
    symbol: string,
    proposedBias: 'LONG' | 'SHORT' | 'NEUTRAL_GRID',
  ): Promise<{ allowed: boolean; reason: string; anchor?: MacroBias; symbolBias?: MacroBias }> {
    if (!this.enabled) {
      return { allowed: true, reason: 'macro filter disabled' };
    }

    const anchor = await this.getAnchorTrend();
    if (!anchor) {
      // Fail-open: if we can't compute, don't block trades.
      return { allowed: true, reason: 'anchor trend unavailable, fail-open' };
    }

    const symTrend = await this.getTrend(symbol);
    const symbolBias = symTrend?.bias ?? 'NEUTRAL';

    if (proposedBias === 'LONG') {
      if (anchor.bias === 'BEAR') {
        return {
          allowed: false,
          reason: `LONG blocked: anchor ${this.anchorSymbol} is BEAR (price ${anchor.distancePct.toFixed(2)}% below EMA200)`,
          anchor: anchor.bias,
          symbolBias,
        };
      }
      if (symbolBias === 'BEAR') {
        return {
          allowed: false,
          reason: `LONG blocked: ${symbol} is BEAR vs its own EMA200 (${symTrend!.distancePct.toFixed(2)}%)`,
          anchor: anchor.bias,
          symbolBias,
        };
      }
      return {
        allowed: true,
        reason: `LONG aligned: anchor=${anchor.bias}, symbol=${symbolBias}`,
        anchor: anchor.bias,
        symbolBias,
      };
    }

    if (proposedBias === 'SHORT') {
      if (anchor.bias === 'BULL') {
        return {
          allowed: false,
          reason: `SHORT blocked: anchor ${this.anchorSymbol} is BULL (price ${anchor.distancePct.toFixed(2)}% above EMA200)`,
          anchor: anchor.bias,
          symbolBias,
        };
      }
      if (symbolBias === 'BULL') {
        return {
          allowed: false,
          reason: `SHORT blocked: ${symbol} is BULL vs its own EMA200 (${symTrend!.distancePct.toFixed(2)}%)`,
          anchor: anchor.bias,
          symbolBias,
        };
      }
      return {
        allowed: true,
        reason: `SHORT aligned: anchor=${anchor.bias}, symbol=${symbolBias}`,
        anchor: anchor.bias,
        symbolBias,
      };
    }

    // NEUTRAL_GRID: only when both anchor and symbol agree on rangy/neutral
    if (anchor.bias !== 'NEUTRAL') {
      return {
        allowed: false,
        reason: `GRID blocked: anchor ${this.anchorSymbol} has directional bias (${anchor.bias})`,
        anchor: anchor.bias,
        symbolBias,
      };
    }
    return {
      allowed: true,
      reason: `GRID allowed: macro NEUTRAL`,
      anchor: anchor.bias,
      symbolBias,
    };
  }

  /**
   * Classic EMA. seed = SMA of the first `period` values.
   */
  private computeEma(values: number[], period: number): number {
    if (values.length < period) return values[values.length - 1] ?? 0;
    const k = 2 / (period + 1);
    let ema =
      values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < values.length; i++) {
      ema = values[i] * k + ema * (1 - k);
    }
    return ema;
  }
}
