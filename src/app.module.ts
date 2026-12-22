import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { BinanceModule } from './binance/binance.module';
import { MacroModule } from './macro/macro.module';
import { MarketScannerModule } from './market-scanner/market-scanner.module';
import { StrategyModule } from './strategy/strategy.module';
import { ExecutionModule } from './execution/execution.module';
import { TelegramModule } from './telegram/telegram.module';
import { configValidationSchema } from './config/config.validation';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: configValidationSchema,
    }),
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    BinanceModule,
    MacroModule,
    StrategyModule,
    ExecutionModule,
    MarketScannerModule,
    TelegramModule,
  ],
})
export class AppModule {}
