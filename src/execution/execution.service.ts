import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BybitService } from '../bybit/bybit.service';
import { StrategyService } from '../strategy/strategy.service';
import { ScanCandidate } from '../market-scanner/scan-candidate.interface';
import { safeAwait, withRetry } from '../common/async.utils';
import {
  EVT_GRID_OPENED,
  EVT_ORDER_FAILED,
  EVT_ORDER_PLACED,
  GridOpenedEvent,
  OrderFailedEvent,
  OrderPlacedEvent,
} from '../common/events';

interface InstrumentInfo {
  qtyStep: number;
  minOrderQty: number;
  tickSize: number;
}

interface OrderLeg {
  side: 'LONG' | 'SHORT';
  qty: number;
  entry: number;
  takeProfit: number;
  stopLoss: number;
}

@Injectable()
export class ExecutionService {
  private readonly logger = new Logger(ExecutionService.name);
  private readonly instrumentCache = new Map<string, InstrumentInfo>();
  private readonly runtimeBlacklist = new Set<string>();

  constructor(
    private readonly bybit: BybitService,
    private readonly strategy: StrategyService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Opens the hedge-grid for a scanner candidate:
   *  - Long  Limit @ Support     w/ native TP=R, SL<S
   *  - Short Limit @ Resistance  w/ native TP=S, SL>R
   */
  async openHedgeGrid(c: ScanCandidate): Promise<void> {
    if (this.runtimeBlacklist.has(c.symbol)) {
      this.logger.debug(`${c.symbol} blacklisted at runtime, skipping.`);
      return;
    }

    this.logger.log(
      `Opening hedge grid on ${c.symbol} (S=${c.support} R=${c.resistance} ATR%=${c.atrPct.toFixed(2)})`,
    );

    // 1) Cross + leverage (idempotent)
    await this.bybit.ensureCrossLeverage(c.symbol);

    // 2) Instrument metadata (qtyStep, tick, minQty)
    const info = await this.getInstrumentInfo(c.symbol);
    if (!info) {
      this.logger.warn(`No instrument info for ${c.symbol}, skipping.`);
      return;
    }

    const plan = this.strategy.buildGridPlan(c, info.qtyStep, info.minOrderQty);
    if (plan.qty <= 0) {
      this.logger.warn(`${c.symbol}: computed qty <= 0, skipping.`);
      return;
    }

    const round = (v: number): string => this.roundToTick(v, info.tickSize);

    // 3) Avoid duplicate grids: skip if we already have an open position/order
    if (await this.hasActiveExposure(c.symbol)) {
      this.logger.log(`${c.symbol} already has exposure, skipping new grid.`);
      return;
    }

    // 4) LONG limit @ support  -- positionIdx 1 in hedge mode
    const longLeg: OrderLeg = {
      side: 'LONG',
      qty: plan.qty,
      entry: Number(round(plan.longEntry)),
      takeProfit: Number(round(plan.longTakeProfit)),
      stopLoss: Number(round(plan.longStopLoss)),
    };
    const [longErr, longRes] = await safeAwait(
      withRetry(() =>
        this.bybit.client.submitOrder({
          category: 'linear',
          symbol: c.symbol,
          side: 'Buy',
          orderType: 'Limit',
          qty: String(plan.qty),
          price: round(plan.longEntry),
          timeInForce: 'GTC',
          positionIdx: 1, // Hedge: 1 = long
          takeProfit: round(plan.longTakeProfit),
          stopLoss: round(plan.longStopLoss),
          tpslMode: 'Full',
          tpTriggerBy: 'LastPrice',
          slTriggerBy: 'LastPrice',
          reduceOnly: false,
        }),
      ),
    );
    const longPlaced = this.handleOrderResult(c.symbol, longLeg, longErr, longRes);

    // 5) SHORT limit @ resistance -- positionIdx 2 in hedge mode
    const shortLeg: OrderLeg = {
      side: 'SHORT',
      qty: plan.qty,
      entry: Number(round(plan.shortEntry)),
      takeProfit: Number(round(plan.shortTakeProfit)),
      stopLoss: Number(round(plan.shortStopLoss)),
    };
    const [shortErr, shortRes] = await safeAwait(
      withRetry(() =>
        this.bybit.client.submitOrder({
          category: 'linear',
          symbol: c.symbol,
          side: 'Sell',
          orderType: 'Limit',
          qty: String(plan.qty),
          price: round(plan.shortEntry),
          timeInForce: 'GTC',
          positionIdx: 2, // Hedge: 2 = short
          takeProfit: round(plan.shortTakeProfit),
          stopLoss: round(plan.shortStopLoss),
          tpslMode: 'Full',
          tpTriggerBy: 'LastPrice',
          slTriggerBy: 'LastPrice',
          reduceOnly: false,
        }),
      ),
    );
    const shortPlaced = this.handleOrderResult(
      c.symbol,
      shortLeg,
      shortErr,
      shortRes,
    );

    // 6) Emit grid summary
    if (longPlaced || shortPlaced) {
      const summary: GridOpenedEvent = {
        symbol: c.symbol,
        support: c.support,
        resistance: c.resistance,
        atrPct: c.atrPct,
        qty: plan.qty,
        longPlaced,
        shortPlaced,
      };
      this.events.emit(EVT_GRID_OPENED, summary);
    }
  }

  /**
   * Centralized order-result handler: logs, blacklists, and emits events.
   * Returns true if the order was placed successfully.
   */
  private handleOrderResult(
    symbol: string,
    leg: OrderLeg,
    err: Error | null,
    res: { retCode?: number; retMsg?: string; result?: { orderId?: string } } | null,
  ): boolean {
    if (err) {
      this.logger.error(`${leg.side} ${symbol} failed: ${err.message}`);
      const evt: OrderFailedEvent = {
        symbol,
        side: leg.side,
        retMsg: err.message,
      };
      this.events.emit(EVT_ORDER_FAILED, evt);
      return false;
    }
    if (res && res.retCode !== 0) {
      if (res.retCode === 110125) {
        this.runtimeBlacklist.add(symbol);
        this.logger.warn(
          `${symbol} blacklisted (retCode=110125 requires Bybit terms agreement).`,
        );
        return false;
      }
      this.logger.warn(
        `${leg.side} ${symbol} retCode=${res.retCode} msg=${res.retMsg}`,
      );
      const evt: OrderFailedEvent = {
        symbol,
        side: leg.side,
        retCode: res.retCode,
        retMsg: res.retMsg ?? 'unknown',
      };
      this.events.emit(EVT_ORDER_FAILED, evt);
      return false;
    }
    this.logger.log(`${leg.side} ${symbol} placed.`);
    const evt: OrderPlacedEvent = {
      symbol,
      side: leg.side,
      qty: leg.qty,
      entry: leg.entry,
      takeProfit: leg.takeProfit,
      stopLoss: leg.stopLoss,
      leverage: this.bybit.defaultLeverage,
      orderId: res?.result?.orderId,
    };
    this.events.emit(EVT_ORDER_PLACED, evt);
    return true;
  }

  /**
   * True if the symbol already has an open position OR a live order.
   */
  private async hasActiveExposure(symbol: string): Promise<boolean> {
    const [posErr, posRes] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getPositionInfo({ category: 'linear', symbol }),
      ),
    );
    if (!posErr && posRes && posRes.retCode === 0) {
      const positions = (posRes.result?.list ?? []) as Array<{ size: string }>;
      if (positions.some((p) => Number(p.size) > 0)) return true;
    }

    const [ordErr, ordRes] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getActiveOrders({ category: 'linear', symbol }),
      ),
    );
    if (!ordErr && ordRes && ordRes.retCode === 0) {
      const orders = (ordRes.result?.list ?? []) as Array<unknown>;
      if (orders.length > 0) return true;
    }
    return false;
  }

  private async getInstrumentInfo(
    symbol: string,
  ): Promise<InstrumentInfo | null> {
    const cached = this.instrumentCache.get(symbol);
    if (cached) return cached;

    const [err, res] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getInstrumentsInfo({ category: 'linear', symbol }),
      ),
    );
    if (err || !res || res.retCode !== 0) return null;

    const item = (res.result?.list ?? [])[0] as
      | {
          lotSizeFilter?: { qtyStep?: string; minOrderQty?: string };
          priceFilter?: { tickSize?: string };
        }
      | undefined;
    if (!item) return null;

    const info: InstrumentInfo = {
      qtyStep: Number(item.lotSizeFilter?.qtyStep ?? '0.001'),
      minOrderQty: Number(item.lotSizeFilter?.minOrderQty ?? '0.001'),
      tickSize: Number(item.priceFilter?.tickSize ?? '0.01'),
    };
    this.instrumentCache.set(symbol, info);
    return info;
  }

  private roundToTick(price: number, tick: number): string {
    if (tick <= 0) return price.toString();
    const decimals = (tick.toString().split('.')[1] ?? '').length;
    const rounded = Math.round(price / tick) * tick;
    return rounded.toFixed(decimals);
  }
}
