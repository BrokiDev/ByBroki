import { Module } from '@nestjs/common';
import { BybitModule } from '../bybit/bybit.module';
import { MacroTrendService } from './macro-trend.service';

@Module({
  imports: [BybitModule],
  providers: [MacroTrendService],
  exports: [MacroTrendService],
})
export class MacroModule {}
