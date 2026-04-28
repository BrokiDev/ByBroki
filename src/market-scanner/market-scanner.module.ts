import { Module, forwardRef } from '@nestjs/common';
import { BybitModule } from '../bybit/bybit.module';
import { ExecutionModule } from '../execution/execution.module';
import { MacroModule } from '../macro/macro.module';
import { StrategyModule } from '../strategy/strategy.module';
import { MarketScannerService } from './market-scanner.service';

@Module({
  imports: [
    BybitModule,
    StrategyModule,
    MacroModule,
    forwardRef(() => ExecutionModule),
  ],
  providers: [MarketScannerService],
  exports: [MarketScannerService],
})
export class MarketScannerModule {}
