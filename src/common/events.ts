export const EVT_ORDER_PLACED = 'order.placed';
export const EVT_ORDER_FAILED = 'order.failed';
export const EVT_GRID_OPENED = 'grid.opened';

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
  retCode?: number;
  retMsg: string;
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
