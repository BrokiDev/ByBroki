import { Module, forwardRef } from '@nestjs/common';
import { BybitModule } from '../bybit/bybit.module';
import { MacroModule } from '../macro/macro.module';
import { MarketScannerModule } from '../market-scanner/market-scanner.module';
import { StrategyModule } from '../strategy/strategy.module';
import { TelegramService } from './telegram.service';

@Module({
  imports: [
    BybitModule,
    StrategyModule,
    MacroModule,
    forwardRef(() => MarketScannerModule),
  ],
  providers: [TelegramService],
  exports: [TelegramService],
})
export class TelegramModule {}
