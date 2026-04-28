import { Module } from '@nestjs/common';
import { BybitModule } from '../bybit/bybit.module';
import { StrategyModule } from '../strategy/strategy.module';
import { ExecutionService } from './execution.service';

@Module({
  imports: [BybitModule, StrategyModule],
  providers: [ExecutionService],
  exports: [ExecutionService],
})
export class ExecutionModule {}
