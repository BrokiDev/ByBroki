import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ScanCandidate } from '../market-scanner/scan-candidate.interface';

export interface GridPlan {
  symbol: string;
  longEntry: number;
  longTakeProfit: number;
  longStopLoss: number;
  shortEntry: number;
  shortTakeProfit: number;
  shortStopLoss: number;
  qty: number;
}

export type Bias = 'LONG' | 'SHORT' | 'NEUTRAL_GRID';

export interface TradeSuggestion {
  symbol: string;
  bias: Bias;
  score: number; // 0..100, higher = better setup
  reason: string;
  lastPrice: number;
  support: number;
  resistance: number;
  atrPct: number;
  rangePct: number;
  // Suggested levels for the dominant side
  entry: number;
  takeProfit: number;
  stopLoss: number;
  // Risk metrics
  riskRewardRatio: number;
  potentialPnlUsdt: number;
  potentialLossUsdt: number;
  leverage: number;
  // Human action line
  action: string;
}

@Injectable()
export class StrategyService {
  private readonly slBufferPct: number;
  private readonly riskUsdt: number;
  private readonly leverage: number;

  constructor(private readonly config: ConfigService) {
    this.slBufferPct = Number(
      this.config.get<string>('SL_BUFFER_PCT') ?? '0.3',
    );
    this.riskUsdt = Number(
      this.config.get<string>('RISK_PER_TRADE_USDT') ?? '10',
    );
    this.leverage = Number(this.config.get<string>('DEFAULT_LEVERAGE') ?? '6');
  }

  /**
   * Builds a hedge-grid plan from a scanner candidate.
   * - Long Limit @ Support     | TP=Resistance | SL=Support * (1 - buffer%)
   * - Short Limit @ Resistance | TP=Support    | SL=Resistance * (1 + buffer%)
   */
  buildGridPlan(c: ScanCandidate, qtyStep: number, minQty: number): GridPlan {
    const buffer = this.slBufferPct / 100;
    const longEntry = c.support;
    const longTakeProfit = c.resistance;
    const longStopLoss = c.support * (1 - buffer);

    const shortEntry = c.resistance;
    const shortTakeProfit = c.support;
    const shortStopLoss = c.resistance * (1 + buffer);

    // Position sizing: risk-per-trade / SL distance
    const longRiskDistance = longEntry - longStopLoss;
    const rawQty = this.riskUsdt / Math.max(longRiskDistance, 1e-9);

    // Round qty down to instrument step
    const qty = Math.max(
      minQty,
      Math.floor(rawQty / qtyStep) * qtyStep,
    );

    return {
      symbol: c.symbol,
      longEntry,
      longTakeProfit,
      longStopLoss,
      shortEntry,
      shortTakeProfit,
      shortStopLoss,
      qty,
    };
  }

  /**
   * Builds a human-readable trade suggestion from a candidate.
   * Picks the dominant bias based on where price sits in the range:
   *   - lower 1/3 of range  -> LONG bias  (closer to support)
   *   - upper 1/3 of range  -> SHORT bias (closer to resistance)
   *   - middle 1/3          -> NEUTRAL_GRID (deploy both sides)
   */
  buildSuggestion(c: ScanCandidate): TradeSuggestion {
    const buffer = this.slBufferPct / 100;
    const positionInRange =
      (c.lastPrice - c.support) / Math.max(c.resistance - c.support, 1e-9);

    let bias: Bias;
    let entry: number;
    let takeProfit: number;
    let stopLoss: number;
    let action: string;

    if (positionInRange <= 0.34) {
      bias = 'LONG';
      entry = c.support;
      takeProfit = c.resistance;
      stopLoss = c.support * (1 - buffer);
      action = `OPEN LONG ${c.symbol} @ ${this.fmt(entry)} | TP ${this.fmt(takeProfit)} | SL ${this.fmt(stopLoss)}`;
    } else if (positionInRange >= 0.66) {
      bias = 'SHORT';
      entry = c.resistance;
      takeProfit = c.support;
      stopLoss = c.resistance * (1 + buffer);
      action = `OPEN SHORT ${c.symbol} @ ${this.fmt(entry)} | TP ${this.fmt(takeProfit)} | SL ${this.fmt(stopLoss)}`;
    } else {
      bias = 'NEUTRAL_GRID';
      entry = c.lastPrice;
      takeProfit = c.resistance; // reference for the long leg
      stopLoss = c.support * (1 - buffer);
      action = `DEPLOY HEDGE GRID ${c.symbol} | LONG @ ${this.fmt(c.support)} (TP ${this.fmt(c.resistance)}) | SHORT @ ${this.fmt(c.resistance)} (TP ${this.fmt(c.support)})`;
    }

    const reward = Math.abs(takeProfit - entry);
    const risk = Math.abs(entry - stopLoss);
    const rr = reward / Math.max(risk, 1e-9);

    // Position sizing using fixed risk in USDT
    const qty = this.riskUsdt / Math.max(risk, 1e-9);
    const potentialPnlUsdt = qty * reward;
    const potentialLossUsdt = qty * risk; // ≈ riskUsdt by construction

    // Score: tighter ATR + better RR + cleaner middle-of-range
    const rrScore = Math.min(rr * 20, 60); // up to 60 pts
    const atrScore = Math.max(0, 25 - c.atrPct * 6); // tighter = better, up to 25
    const rangeScore = Math.max(0, 15 - Math.abs(c.rangePct - 5)); // sweet spot ~5%
    const score = Math.round(rrScore + atrScore + rangeScore);

    const reason =
      bias === 'NEUTRAL_GRID'
        ? `Price in mid-range (${(positionInRange * 100).toFixed(0)}%), ATR ${c.atrPct.toFixed(2)}%, range ${c.rangePct.toFixed(2)}%. Mean-reversion grid favored.`
        : `Price near ${bias === 'LONG' ? 'support' : 'resistance'} (${(positionInRange * 100).toFixed(0)}% of range), ATR ${c.atrPct.toFixed(2)}%, RR ${rr.toFixed(2)}.`;

    return {
      symbol: c.symbol,
      bias,
      score,
      reason,
      lastPrice: c.lastPrice,
      support: c.support,
      resistance: c.resistance,
      atrPct: c.atrPct,
      rangePct: c.rangePct,
      entry,
      takeProfit,
      stopLoss,
      riskRewardRatio: rr,
      potentialPnlUsdt,
      potentialLossUsdt,
      leverage: this.leverage,
      action,
    };
  }

  /** Builds and ranks suggestions for a list of candidates. */
  buildSuggestions(candidates: ScanCandidate[]): TradeSuggestion[] {
    return candidates
      .map((c) => this.buildSuggestion(c))
      .sort((a, b) => b.score - a.score);
  }

  private fmt(n: number): string {
    if (n >= 1000) return n.toFixed(2);
    if (n >= 1) return n.toFixed(4);
    return n.toPrecision(4);
  }
}
