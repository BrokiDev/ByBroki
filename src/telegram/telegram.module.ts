import { Module, forwardRef } from '@nestjs/common';
import { BinanceModule } from '../binance/binance.module';
import { MacroModule } from '../macro/macro.module';
import { MarketScannerModule } from '../market-scanner/market-scanner.module';
import { StrategyModule } from '../strategy/strategy.module';
import { TelegramService } from './telegram.service';

@Module({
  imports: [
    BinanceModule,
    StrategyModule,
    MacroModule,
    forwardRef(() => MarketScannerModule),
  ],
  providers: [TelegramService],
  exports: [TelegramService],
})
export class TelegramModule {}
