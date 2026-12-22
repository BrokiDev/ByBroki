import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BinanceApiError, BinanceService } from '../binance/binance.service';
import { PositionSide } from '../binance/binance.types';
import { StrategyService } from '../strategy/strategy.service';
import { ScanCandidate } from '../market-scanner/scan-candidate.interface';
import { safeAwait } from '../common/async.utils';
import {
  EVT_GRID_OPENED,
  EVT_ORDER_FAILED,
  EVT_ORDER_PLACED,
  GridOpenedEvent,
  OrderFailedEvent,
  OrderPlacedEvent,
} from '../common/events';
import { PositionPlanStore } from './position-plan.store';
import { ceilToStep, floorToStep, roundToStep } from './precision';

interface OrderLeg {
  side: PositionSide;
  qty: string;
  entry: string;
  takeProfit: string;
  stopLoss: string;
}

@Injectable()
export class ExecutionService {
  private readonly logger = new Logger(ExecutionService.name);
  private readonly runtimeBlacklist = new Set<string>();

  constructor(
    private readonly binance: BinanceService,
    private readonly strategy: StrategyService,
    private readonly plans: PositionPlanStore,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Opens the hedge-grid for a scanner candidate:
   *  - LONG  Limit @ Support     + SL (STOP_MARKET) + TP (TAKE_PROFIT_MARKET)
   *  - SHORT Limit @ Resistance  + SL (STOP_MARKET) + TP (TAKE_PROFIT_MARKET)
   * TP/SL are close-position Algo Orders; ProtectionService re-arms them if consumed early.
   */
  async openHedgeGrid(c: ScanCandidate): Promise<void> {
    if (this.runtimeBlacklist.has(c.symbol)) {
      this.logger.debug(`${c.symbol} blacklisted at runtime, skipping.`);
      return;
    }

    this.logger.log(
      `Opening hedge grid on ${c.symbol} (S=${c.support} R=${c.resistance} ATR%=${c.atrPct.toFixed(2)})`,
    );

    const info = await this.binance.getInstrumentInfo(c.symbol);
    if (!info) {
      this.logger.warn(`No instrument info for ${c.symbol}, skipping.`);
      return;
    }

    if (await this.hasActiveExposure(c.symbol)) {
      this.logger.log(`${c.symbol} already has exposure, skipping new grid.`);
      return;
    }

    await this.binance.ensureCrossLeverage(c.symbol);

    const plan = this.strategy.buildGridPlan(c, info.stepSize, info.minQty);
    let qty = Number(floorToStep(plan.qty, info.stepSize));
    // Binance rejects orders below MIN_NOTIONAL (-4164); bump to the minimum on the cheaper leg.
    const minQtyForNotional = Number(
      ceilToStep(info.minNotional / Math.min(plan.longEntry, plan.shortEntry), info.stepSize),
    );
    if (qty < minQtyForNotional) {
      this.logger.warn(
        `${c.symbol}: qty ${qty} below min notional ${info.minNotional} USDT, bumping to ${minQtyForNotional}.`,
      );
      qty = minQtyForNotional;
    }
    qty = Math.max(qty, info.minQty);
    if (qty <= 0) {
      this.logger.warn(`${c.symbol}: computed qty <= 0, skipping.`);
      return;
    }
    const qtyStr = floorToStep(qty, info.stepSize);
    const px = (v: number): string => roundToStep(v, info.tickSize);

    const longLeg: OrderLeg = {
      side: 'LONG',
      qty: qtyStr,
      entry: px(plan.longEntry),
      takeProfit: px(plan.longTakeProfit),
      stopLoss: px(plan.longStopLoss),
    };
    const shortLeg: OrderLeg = {
      side: 'SHORT',
      qty: qtyStr,
      entry: px(plan.shortEntry),
      takeProfit: px(plan.shortTakeProfit),
      stopLoss: px(plan.shortStopLoss),
    };

    const longPlaced = await this.placeLeg(c.symbol, longLeg);
    const shortPlaced = await this.placeLeg(c.symbol, shortLeg);

    if (longPlaced || shortPlaced) {
      const summary: GridOpenedEvent = {
        symbol: c.symbol,
        support: c.support,
        resistance: c.resistance,
        atrPct: c.atrPct,
        qty: Number(qtyStr),
        longPlaced,
        shortPlaced,
      };
      this.events.emit(EVT_GRID_OPENED, summary);
    }
  }

  /** Places entry limit + persists plan + arms TP/SL. Returns true if the entry was accepted. */
  private async placeLeg(symbol: string, leg: OrderLeg): Promise<boolean> {
    const [err, res] = await safeAwait(
      this.binance.placeLimitOrder({
        symbol,
        side: leg.side === 'LONG' ? 'BUY' : 'SELL',
        positionSide: leg.side,
        quantity: leg.qty,
        price: leg.entry,
        clientOrderId: `grid-${leg.side[0]}-${Date.now()}`,
      }),
    );

    if (err || !res) {
      this.handleFailure(symbol, leg, err ?? new Error('empty response'));
      return false;
    }

    this.plans.set({
      symbol,
      side: leg.side,
      qty: leg.qty,
      entry: leg.entry,
      takeProfit: leg.takeProfit,
      stopLoss: leg.stopLoss,
      createdAt: Date.now(),
    });

    for (const kind of ['SL', 'TP'] as const) {
      const [pErr] = await safeAwait(
        this.binance.placeProtectiveOrder({
          symbol,
          positionSide: leg.side,
          kind,
          triggerPrice: kind === 'SL' ? leg.stopLoss : leg.takeProfit,
        }),
      );
      if (pErr) {
        // Guardian will retry once the position exists.
        this.logger.warn(`${kind} for ${leg.side} ${symbol} not armed yet: ${pErr.message}`);
      }
    }

    this.logger.log(`${leg.side} ${symbol} placed (orderId=${res.orderId}).`);
    const evt: OrderPlacedEvent = {
      symbol,
      side: leg.side,
      qty: Number(leg.qty),
      entry: Number(leg.entry),
      takeProfit: Number(leg.takeProfit),
      stopLoss: Number(leg.stopLoss),
      leverage: this.binance.defaultLeverage,
      orderId: String(res.orderId),
    };
    this.events.emit(EVT_ORDER_PLACED, evt);
    return true;
  }

  private handleFailure(symbol: string, leg: OrderLeg, err: Error): void {
    if (/agreement|TradFi/i.test(err.message)) {
      this.runtimeBlacklist.add(symbol);
      this.logger.warn(`${symbol} blacklisted (requires a Binance agreement): ${err.message}`);
      return;
    }
    this.logger.error(`${leg.side} ${symbol} failed: ${err.message}`);
    const evt: OrderFailedEvent = {
      symbol,
      side: leg.side,
      code: err instanceof BinanceApiError ? err.code : undefined,
      message: err.message,
    };
    this.events.emit(EVT_ORDER_FAILED, evt);
  }

  /** True if the symbol already has an open position OR a live entry order. */
  private async hasActiveExposure(symbol: string): Promise<boolean> {
    const [posErr, positions] = await safeAwait(this.binance.getPositions(symbol));
    const [ordErr, orders] = await safeAwait(this.binance.getOpenOrders(symbol));
    if (posErr || ordErr) {
      // Fail-closed: if we cannot verify, do not stack a new grid.
      this.logger.warn(`Exposure check failed for ${symbol}: ${(posErr ?? ordErr)?.message}`);
      return true;
    }
    return (positions?.length ?? 0) > 0 || (orders?.length ?? 0) > 0;
  }
}
