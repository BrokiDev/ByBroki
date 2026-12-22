import { Module, forwardRef } from '@nestjs/common';
import { BinanceModule } from '../binance/binance.module';
import { ExecutionModule } from '../execution/execution.module';
import { MacroModule } from '../macro/macro.module';
import { StrategyModule } from '../strategy/strategy.module';
import { MarketScannerService } from './market-scanner.service';

@Module({
  imports: [
    BinanceModule,
    StrategyModule,
    MacroModule,
    forwardRef(() => ExecutionModule),
  ],
  providers: [MarketScannerService],
  exports: [MarketScannerService],
})
export class MarketScannerModule {}
