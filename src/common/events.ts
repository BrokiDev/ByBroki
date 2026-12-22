export const EVT_ORDER_PLACED = 'order.placed';
export const EVT_ORDER_FAILED = 'order.failed';
export const EVT_GRID_OPENED = 'grid.opened';
export const EVT_RISK_ALERT = 'risk.alert';

export interface OrderPlacedEvent {
  symbol: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  entry: number;
  takeProfit: number;
  stopLoss: number;
  leverage: number;
  orderId?: string;
}

export interface OrderFailedEvent {
  symbol: string;
  side: 'LONG' | 'SHORT';
  code?: number;
  message: string;
}

export interface GridOpenedEvent {
  symbol: string;
  support: number;
  resistance: number;
  atrPct: number;
  qty: number;
  longPlaced: boolean;
  shortPlaced: boolean;
}

export interface RiskAlertEvent {
  symbol: string;
  side: 'LONG' | 'SHORT';
  level: 'info' | 'warn' | 'critical';
  message: string;
}
