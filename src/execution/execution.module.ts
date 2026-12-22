import { Module } from '@nestjs/common';
import { BinanceModule } from '../binance/binance.module';
import { StrategyModule } from '../strategy/strategy.module';
import { ExecutionService } from './execution.service';
import { PositionPlanStore } from './position-plan.store';
import { ProtectionService } from './protection.service';

@Module({
  imports: [BinanceModule, StrategyModule],
  providers: [ExecutionService, PositionPlanStore, ProtectionService],
  exports: [ExecutionService],
})
export class ExecutionModule {}
