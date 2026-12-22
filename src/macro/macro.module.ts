import { Module } from '@nestjs/common';
import { BinanceModule } from '../binance/binance.module';
import { MacroTrendService } from './macro-trend.service';

@Module({
  imports: [BinanceModule],
  providers: [MacroTrendService],
  exports: [MacroTrendService],
})
export class MacroModule {}
