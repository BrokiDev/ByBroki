export type PositionSide = 'LONG' | 'SHORT';
export type OrderSide = 'BUY' | 'SELL';

export interface Kline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Ticker24h {
  symbol: string;
  lastPrice: string;
  quoteVolume: string;
}

export interface ExchangeSymbol {
  symbol: string;
  status: string;
  contractType: string;
  quoteAsset: string;
  underlyingType?: string;
  filters: Array<Record<string, string | number> & { filterType: string }>;
}

export interface InstrumentInfo {
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
}

export interface FuturesAccount {
  totalWalletBalance: string;
  totalUnrealizedProfit: string;
  totalMarginBalance: string;
  availableBalance: string;
}

export interface PositionRisk {
  symbol: string;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  leverage?: string;
}

export interface OpenOrder {
  orderId: number;
  symbol: string;
  side: OrderSide;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  type: string;
  price: string;
  origQty: string;
}

export interface OpenAlgoOrder {
  algoId: number;
  symbol: string;
  side: OrderSide;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  orderType?: string;
  type?: string;
  triggerPrice?: string;
}

export interface IncomeRecord {
  symbol: string;
  incomeType: string;
  income: string;
  time: number;
}
