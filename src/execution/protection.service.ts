import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BinanceApiError, BinanceService } from '../binance/binance.service';
import { OpenAlgoOrder, OpenOrder, PositionRisk, PositionSide } from '../binance/binance.types';
import { safeAwait } from '../common/async.utils';
import { EVT_RISK_ALERT, RiskAlertEvent } from '../common/events';
import { PositionPlan, PositionPlanStore } from './position-plan.store';

/** -2021: "Order would immediately trigger" -> price already beyond the TP/SL level. */
const WOULD_TRIGGER_NOW = -2021;
const ORPHAN_CONFIRMATIONS = 2;

/**
 * Every 30s ensures each open position has its SL + TP armed, closes at market
 * if a level was already crossed, and cleans up plans/algo orders of closed legs.
 */
@Injectable()
export class ProtectionService {
  private readonly logger = new Logger(ProtectionService.name);
  private running = false;
  private readonly alerted = new Set<string>();
  private readonly orphanMisses = new Map<string, number>();

  constructor(
    private readonly binance: BinanceService,
    private readonly plans: PositionPlanStore,
    private readonly events: EventEmitter2,
  ) {}

  @Cron('*/30 * * * * *')
  async guard(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.run();
    } catch (err) {
      this.logger.error(`Protection cycle failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async run(): Promise<void> {
    const positions = await this.binance.getPositions();
    if (positions.length === 0 && this.plans.all().length === 0) return;

    const [algoOrders, openOrders] = await Promise.all([
      this.binance.getOpenAlgoOrders(),
      this.binance.getOpenOrders(),
    ]);

    for (const pos of positions) {
      const side = this.sideOf(pos);
      if (!side) continue;
      await this.protect(pos, side, algoOrders);
    }

    for (const plan of this.plans.all()) {
      await this.cleanupIfClosed(plan, positions, openOrders, algoOrders);
    }
  }

  private async protect(
    pos: PositionRisk,
    side: PositionSide,
    algoOrders: OpenAlgoOrder[],
  ): Promise<void> {
    const key = `${pos.symbol}:${side}`;
    this.orphanMisses.delete(key);
    const plan = this.plans.get(pos.symbol, side);
    const mine = algoOrders.filter(
      (o) => o.symbol === pos.symbol && o.positionSide === side,
    );
    const hasSL = mine.some((o) => this.typeOf(o) === 'STOP_MARKET');
    const hasTP = mine.some((o) => this.typeOf(o) === 'TAKE_PROFIT_MARKET');

    if (!plan) {
      if (!hasSL && !this.alerted.has(key)) {
        this.alerted.add(key);
        this.alert(pos.symbol, side, 'critical', 'Position without bot plan and WITHOUT stop-loss (manual trade?). Protect it manually.');
      }
      return;
    }

    for (const kind of ['SL', 'TP'] as const) {
      if (kind === 'SL' ? hasSL : hasTP) continue;
      const trigger = kind === 'SL' ? plan.stopLoss : plan.takeProfit;
      const [err] = await safeAwait(
        this.binance.placeProtectiveOrder({
          symbol: pos.symbol,
          positionSide: side,
          kind,
          triggerPrice: trigger,
        }),
      );
      if (!err) {
        this.logger.log(`${kind} armed for ${side} ${pos.symbol} @ ${trigger}.`);
        continue;
      }
      if (err instanceof BinanceApiError && err.code === WOULD_TRIGGER_NOW) {
        await this.closeAtMarket(pos, side, kind, trigger);
        return;
      }
      this.logger.error(`Failed to arm ${kind} for ${side} ${pos.symbol}: ${err.message}`);
      if (kind === 'SL') {
        this.alert(pos.symbol, side, 'critical', `Could not arm STOP-LOSS: ${err.message}`);
      }
    }
  }

  private async closeAtMarket(
    pos: PositionRisk,
    side: PositionSide,
    kind: 'SL' | 'TP',
    level: string,
  ): Promise<void> {
    const qty = pos.positionAmt.replace('-', '');
    const [err] = await safeAwait(this.binance.closePositionMarket(pos.symbol, side, qty));
    if (err) {
      this.alert(pos.symbol, side, 'critical', `Price crossed ${kind} ${level} and market close FAILED: ${err.message}`);
      return;
    }
    this.alert(
      pos.symbol,
      side,
      kind === 'SL' ? 'warn' : 'info',
      `Price already beyond ${kind} ${level} — position closed at market (qty ${qty}).`,
    );
  }

  private async cleanupIfClosed(
    plan: PositionPlan,
    positions: PositionRisk[],
    openOrders: OpenOrder[],
    algoOrders: OpenAlgoOrder[],
  ): Promise<void> {
    const key = `${plan.symbol}:${plan.side}`;
    const hasPosition = positions.some(
      (p) => p.symbol === plan.symbol && this.sideOf(p) === plan.side,
    );
    const hasEntry = openOrders.some(
      (o) => o.symbol === plan.symbol && o.positionSide === plan.side,
    );
    if (hasPosition || hasEntry) {
      this.orphanMisses.delete(key);
      return;
    }

    // Require consecutive misses to avoid racing a fill that the API has not reflected yet.
    const misses = (this.orphanMisses.get(key) ?? 0) + 1;
    this.orphanMisses.set(key, misses);
    if (misses < ORPHAN_CONFIRMATIONS) return;

    for (const o of algoOrders.filter(
      (a) => a.symbol === plan.symbol && a.positionSide === plan.side,
    )) {
      const [err] = await safeAwait(this.binance.cancelAlgoOrder(o.algoId));
      if (err) this.logger.warn(`Cancel algo ${o.algoId} failed: ${err.message}`);
    }
    this.plans.delete(plan.symbol, plan.side);
    this.orphanMisses.delete(key);
    this.alerted.delete(key);
    this.logger.log(`${plan.side} ${plan.symbol} leg finished, plan cleaned up.`);
    this.alert(plan.symbol, plan.side, 'info', 'Leg finished (TP/SL hit or entry cancelled). Leftover orders cleaned up.');
  }

  private sideOf(p: PositionRisk): PositionSide | null {
    if (p.positionSide === 'LONG' || p.positionSide === 'SHORT') return p.positionSide;
    return null;
  }

  private typeOf(o: OpenAlgoOrder): string {
    return (o.orderType ?? o.type ?? '').toUpperCase();
  }

  private alert(symbol: string, side: PositionSide, level: RiskAlertEvent['level'], message: string): void {
    const evt: RiskAlertEvent = { symbol, side, level, message };
    this.events.emit(EVT_RISK_ALERT, evt);
  }
}
