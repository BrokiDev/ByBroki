import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { BybitService } from '../bybit/bybit.service';
import { MacroTrendService } from '../macro/macro-trend.service';
import { StrategyService, TradeSuggestion } from '../strategy/strategy.service';
import { ExecutionService } from '../execution/execution.service';
import { safeAwait, sleep, withRetry } from '../common/async.utils';
import { ScanCandidate } from './scan-candidate.interface';

/**
 * Non-crypto commodity perps on Bybit linear that require special agreement
 * (Crude Oil, Gold, Silver, etc.) — always skip.
 */
const COMMODITY_BLACKLIST = new Set<string>([
  'CLUSDT',     // WTI Crude Oil
  'COUSDT',     // Brent Crude
  'XAUTUSDT',   // Gold (Tether Gold tokenized)
  'XAUUSDT',    // Gold spot proxy
  'XAGUSDT',    // Silver
  'NGUSDT',     // Natural Gas
  'HGUSDT',     // Copper
]);

interface Kline {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

@Injectable()
export class MarketScannerService {
  private readonly logger = new Logger(MarketScannerService.name);
  private readonly topN: number;
  private readonly atrPeriod: number;
  private readonly maxAtrPct: number;
  private readonly minAtrPct: number;
  private readonly lookback: number;
  private isRunning = false;
  private lastResults: ScanCandidate[] = [];

  constructor(
    private readonly config: ConfigService,
    private readonly bybit: BybitService,
    private readonly strategy: StrategyService,
    private readonly macro: MacroTrendService,
    private readonly execution: ExecutionService,
  ) {
    this.topN = Number(this.config.get<string>('TOP_N_SYMBOLS') ?? '50');
    this.atrPeriod = Number(this.config.get<string>('ATR_PERIOD') ?? '14');
    this.maxAtrPct = Number(this.config.get<string>('MAX_ATR_PCT') ?? '2.5');
    this.minAtrPct = Number(this.config.get<string>('MIN_ATR_PCT') ?? '0.4');
    this.lookback = Number(this.config.get<string>('RANGE_LOOKBACK') ?? '48');
  }

  getLastResults(): ScanCandidate[] {
    return this.lastResults;
  }

  /** Last filtered suggestions (after macro filter). */
  private lastSuggestions: TradeSuggestion[] = [];
  getLastSuggestions(): TradeSuggestion[] {
    return this.lastSuggestions;
  }

  @Cron(process.env.SCAN_INTERVAL_CRON ?? '0 */15 * * * *')
  async handleCron(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('Previous scan still running, skipping.');
      return;
    }
    await this.runScan();
  }

  /**
   * Public entrypoint also used by /scan Telegram command.
   */
  async runScan(opts: { execute?: boolean } = {}): Promise<ScanCandidate[]> {
    const execute = opts.execute ?? true;
    this.isRunning = true;
    const startedAt = Date.now();
    try {
      this.logger.log(`Starting scan of top ${this.topN} USDT perps...`);

      const symbols = await this.fetchTopSymbols();
      if (symbols.length === 0) {
        this.logger.warn('No symbols returned from tickers endpoint.');
        return [];
      }

      const candidates: ScanCandidate[] = [];
      // Process sequentially to respect rate limits.
      for (const sym of symbols) {
        const candidate = await this.analyzeSymbol(sym);
        if (candidate) candidates.push(candidate);
        // Gentle pacing: ~5 req/s
        await sleep(220);
      }

      // Sort by tightest range first (best mean-reversion setups)
      candidates.sort((a, b) => a.rangePct - b.rangePct);

      this.lastResults = candidates;
      this.logger.log(
        `Scan finished in ${(Date.now() - startedAt) / 1000}s. ${candidates.length} candidates.`,
      );

      // Build & filter suggestions through macro EMA200 trend filter
      const rawSuggestions = this.strategy.buildSuggestions(candidates);
      const allowed: TradeSuggestion[] = [];
      const rejected: Array<{ s: TradeSuggestion; reason: string }> = [];

      // Log anchor snapshot once per scan
      const anchor = await this.macro.getAnchorTrend();
      if (anchor) {
        this.logger.log(
          `🌐 Macro anchor ${this.macro.getAnchorSymbol()} bias=${anchor.bias} (${anchor.distancePct >= 0 ? '+' : ''}${anchor.distancePct.toFixed(2)}% vs EMA200)`,
        );
      }

      for (const s of rawSuggestions) {
        const verdict = await this.macro.evaluateBias(s.symbol, s.bias);
        if (verdict.allowed) {
          allowed.push(s);
        } else {
          rejected.push({ s, reason: verdict.reason });
        }
      }
      this.lastSuggestions = allowed;

      if (allowed.length > 0) {
        this.logger.log('───── TRADE SUGGESTIONS (macro-filtered) ─────');
        for (const s of allowed.slice(0, 10)) {
          this.logger.log(
            `[${s.score}] ${s.action} | RR=${s.riskRewardRatio.toFixed(2)} | ${s.reason}`,
          );
        }
      }
      if (rejected.length > 0) {
        this.logger.log(
          `🛡️ Macro filter rejected ${rejected.length} suggestion(s):`,
        );
        for (const r of rejected.slice(0, 5)) {
          this.logger.log(`  ✗ ${r.s.symbol} (${r.s.bias}) — ${r.reason}`);
        }
      }

      if (execute && allowed.length > 0) {
        // Take only top 3 macro-aligned ranging assets to avoid over-exposure
        const topSymbols = new Set(allowed.slice(0, 3).map((s) => s.symbol));
        const topCandidates = candidates.filter((c) => topSymbols.has(c.symbol));
        for (const c of topCandidates) {
          const [err] = await safeAwait(this.execution.openHedgeGrid(c));
          if (err) {
            this.logger.error(
              `Execution failed for ${c.symbol}: ${err.message}`,
            );
          }
        }
      }

      return candidates;
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Fetches Top N USDT linear perps by 24h turnover.
   */
  private async fetchTopSymbols(): Promise<string[]> {
    const [err, res] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getTickers({ category: 'linear' }),
      ),
    );
    if (err || !res || res.retCode !== 0) {
      this.logger.error(
        `getTickers failed: ${err?.message ?? res?.retMsg ?? 'unknown'}`,
      );
      return [];
    }
    const list = (res.result?.list ?? []) as Array<{
      symbol: string;
      turnover24h: string;
      lastPrice: string;
    }>;
    return list
      .filter((t) => t.symbol.endsWith('USDT'))
      .filter((t) => !COMMODITY_BLACKLIST.has(t.symbol))
      .map((t) => ({ symbol: t.symbol, turnover: Number(t.turnover24h) }))
      .sort((a, b) => b.turnover - a.turnover)
      .slice(0, this.topN)
      .map((t) => t.symbol);
  }

  /**
   * Pulls 1h klines, computes ATR & range, returns candidate or null if filtered out.
   */
  private async analyzeSymbol(symbol: string): Promise<ScanCandidate | null> {
    const [err, res] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getKline({
          category: 'linear',
          symbol,
          interval: '60',
          limit: Math.max(this.lookback, this.atrPeriod + 1),
        }),
      ),
    );
    if (err || !res || res.retCode !== 0) {
      this.logger.debug(
        `Kline failed for ${symbol}: ${err?.message ?? res?.retMsg}`,
      );
      return null;
    }

    // Bybit returns DESC (newest first). Reverse to chronological.
    const raw = (res.result?.list ?? []) as string[][];
    if (raw.length < this.atrPeriod + 1) return null;
    const klines: Kline[] = raw
      .slice()
      .reverse()
      .map((k) => ({
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      }));

    const atr = this.computeAtr(klines, this.atrPeriod);
    const lastClose = klines[klines.length - 1].close;
    const atrPct = (atr / lastClose) * 100;

    // Volatility filter: discard explosive or dead markets
    if (atrPct > this.maxAtrPct) {
      this.logger.debug(
        `${symbol} discarded: ATR ${atrPct.toFixed(2)}% > ${this.maxAtrPct}%`,
      );
      return null;
    }
    if (atrPct < this.minAtrPct) {
      return null;
    }

    // Spike filter: last candle range > 3x ATR ⇒ skip
    const lastK = klines[klines.length - 1];
    const lastRange = lastK.high - lastK.low;
    if (lastRange > 3 * atr) {
      this.logger.debug(`${symbol} discarded: last candle spike.`);
      return null;
    }

    const window = klines.slice(-this.lookback);
    const support = Math.min(...window.map((k) => k.low));
    const resistance = Math.max(...window.map((k) => k.high));
    const rangePct = ((resistance - support) / lastClose) * 100;

    // Range must be wide enough to be tradeable (>= 2 * ATR%) but not crazy wide
    if (rangePct < 2 * atrPct || rangePct > 12) {
      return null;
    }

    // Position bias: price should be in middle 60% of the range
    const positionInRange =
      (lastClose - support) / (resistance - support);
    if (positionInRange < 0.2 || positionInRange > 0.8) {
      return null;
    }

    return {
      symbol,
      lastPrice: lastClose,
      turnover24h: 0,
      atr,
      atrPct,
      support,
      resistance,
      rangePct,
    };
  }

  /**
   * Wilder ATR (classic).
   */
  private computeAtr(klines: Kline[], period: number): number {
    if (klines.length < period + 1) return 0;
    const trs: number[] = [];
    for (let i = 1; i < klines.length; i++) {
      const cur = klines[i];
      const prev = klines[i - 1];
      const tr = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close),
      );
      trs.push(tr);
    }
    // Initial ATR = SMA of first `period` TRs
    let atr =
      trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
    // Wilder smoothing for the rest
    for (let i = period; i < trs.length; i++) {
      atr = (atr * (period - 1) + trs[i]) / period;
    }
    return atr;
  }
}
