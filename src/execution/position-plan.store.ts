import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PositionSide } from '../binance/binance.types';

export interface PositionPlan {
  symbol: string;
  side: PositionSide;
  qty: string;
  entry: string;
  takeProfit: string;
  stopLoss: string;
  createdAt: number;
}

/**
 * Persists TP/SL plans per symbol+side so the protection guardian can
 * re-arm stops after a restart (Binance has no TP/SL attached to limit orders).
 */
@Injectable()
export class PositionPlanStore implements OnModuleInit {
  private readonly logger = new Logger(PositionPlanStore.name);
  private readonly file = resolve(process.cwd(), 'data', 'plans.json');
  private plans = new Map<string, PositionPlan>();

  onModuleInit(): void {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as PositionPlan[];
      this.plans = new Map(raw.map((p) => [this.key(p.symbol, p.side), p]));
      this.logger.log(`Loaded ${this.plans.size} position plan(s) from disk.`);
    } catch {
      this.plans = new Map();
    }
  }

  get(symbol: string, side: PositionSide): PositionPlan | undefined {
    return this.plans.get(this.key(symbol, side));
  }

  all(): PositionPlan[] {
    return [...this.plans.values()];
  }

  set(plan: PositionPlan): void {
    this.plans.set(this.key(plan.symbol, plan.side), plan);
    this.persist();
  }

  delete(symbol: string, side: PositionSide): void {
    if (this.plans.delete(this.key(symbol, side))) this.persist();
  }

  private key(symbol: string, side: PositionSide): string {
    return `${symbol}:${side}`;
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.all(), null, 2));
      renameSync(tmp, this.file);
    } catch (err) {
      this.logger.error(`Failed to persist plans: ${(err as Error).message}`);
    }
  }
}
