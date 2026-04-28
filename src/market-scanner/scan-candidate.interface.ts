export interface ScanCandidate {
  symbol: string;
  lastPrice: number;
  turnover24h: number;
  atr: number;
  atrPct: number;
  support: number;
  resistance: number;
  rangePct: number;
}
