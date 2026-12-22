import {
  Injectable,
  Logger,
  OnModuleInit,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Telegraf, Context } from 'telegraf';
import { BinanceService } from '../binance/binance.service';
import { IncomeRecord } from '../binance/binance.types';
import { MacroTrendService } from '../macro/macro-trend.service';
import { MarketScannerService } from '../market-scanner/market-scanner.service';
import { StrategyService } from '../strategy/strategy.service';
import { safeAwait } from '../common/async.utils';
import {
  EVT_GRID_OPENED,
  EVT_ORDER_FAILED,
  EVT_ORDER_PLACED,
  EVT_RISK_ALERT,
  GridOpenedEvent,
  OrderFailedEvent,
  OrderPlacedEvent,
  RiskAlertEvent,
} from '../common/events';

@Injectable()
export class TelegramService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(TelegramService.name);
  private bot!: Telegraf;
  private readonly allowedChatId: string;

  constructor(
    private readonly config: ConfigService,
    private readonly binance: BinanceService,
    private readonly scanner: MarketScannerService,
    private readonly strategy: StrategyService,
    private readonly macro: MacroTrendService,
  ) {
    this.allowedChatId = String(
      this.config.get<string>('TELEGRAM_CHAT_ID') ?? '',
    );
  }

  async onModuleInit(): Promise<void> {
    const token = this.config.get<string>('TELEGRAM_BOT_TOKEN') ?? '';
    this.bot = new Telegraf(token);

    // Authorization middleware
    this.bot.use(async (ctx, next) => {
      const chatId = String(ctx.chat?.id ?? '');
      if (this.allowedChatId && chatId !== this.allowedChatId) {
        this.logger.warn(`Unauthorized chat ${chatId} blocked.`);
        return;
      }
      await next();
    });

    this.bot.start((ctx) =>
      ctx.reply(
        '🤖 Bot-Binance online.\nCommands: /status /scan /report /help',
      ),
    );
    this.bot.help((ctx) =>
      ctx.reply(
        '/status — wallet & open positions\n/scan — force market scan + suggestions\n/suggest — suggestions from last scan\n/macro — macro EMA200 bias\n/report — monthly PnL',
      ),
    );

    this.bot.command('status', (ctx) => this.handleStatus(ctx));
    this.bot.command('scan', (ctx) => this.handleScan(ctx));
    this.bot.command('suggest', (ctx) => this.handleSuggest(ctx));
    this.bot.command('macro', (ctx) => this.handleMacro(ctx));
    this.bot.command('report', (ctx) => this.handleReport(ctx));

    // Launch in background; do NOT await (would block bootstrap forever)
    this.bot.launch().catch((err) => {
      this.logger.error(`Telegraf launch failed: ${err.message}`);
    });
    process.once('SIGINT', () => this.bot.stop('SIGINT'));
    process.once('SIGTERM', () => this.bot.stop('SIGTERM'));

    this.logger.log('Telegram bot started.');
  }

  async onApplicationShutdown(): Promise<void> {
    this.bot?.stop('shutdown');
  }

  // ---------- Command handlers ----------

  private async handleStatus(ctx: Context): Promise<void> {
    const [accErr, account] = await safeAwait(this.binance.getAccount());
    if (accErr || !account) {
      await ctx.reply(`❌ Account error: ${accErr?.message ?? 'empty response'}`);
      return;
    }

    const [posErr, positions] = await safeAwait(this.binance.getPositions());
    const open = posErr || !positions ? [] : positions;

    const lines: string[] = [];
    lines.push('📊 *Account Status*');
    lines.push(`Wallet: ${Number(account.totalWalletBalance).toFixed(2)} USDT`);
    lines.push(`Margin balance: ${Number(account.totalMarginBalance).toFixed(2)} USDT`);
    lines.push(`Available: ${Number(account.availableBalance).toFixed(2)} USDT`);
    lines.push(`uPnL: ${Number(account.totalUnrealizedProfit).toFixed(2)} USDT`);
    lines.push('');
    lines.push(`*Open positions:* ${posErr ? '? (error)' : open.length}`);
    for (const p of open.slice(0, 15)) {
      lines.push(
        `• ${p.symbol} ${p.positionSide} size=${p.positionAmt.replace('-', '')} @ ${p.entryPrice} | uPnL=${Number(p.unRealizedProfit).toFixed(2)}`,
      );
    }
    await ctx.replyWithMarkdown(lines.join('\n'));
  }

  private async handleScan(ctx: Context): Promise<void> {
    await ctx.reply('🔎 Forcing scan, this may take ~30s...');
    const [err] = await safeAwait(this.scanner.runScan({ execute: false }));
    if (err) {
      await ctx.reply(`❌ Scan failed: ${err.message}`);
      return;
    }
    const suggestions = this.scanner.getLastSuggestions().slice(0, 8);
    if (suggestions.length === 0) {
      await ctx.reply('No macro-aligned candidates found.');
      return;
    }
    await ctx.replyWithMarkdown(this.formatSuggestions(suggestions));
  }

  private async handleSuggest(ctx: Context): Promise<void> {
    const suggestions = this.scanner.getLastSuggestions().slice(0, 8);
    if (suggestions.length === 0) {
      await ctx.reply('No previous scan available. Run /scan first.');
      return;
    }
    await ctx.replyWithMarkdown(this.formatSuggestions(suggestions));
  }

  private async handleMacro(ctx: Context): Promise<void> {
    if (!this.macro.isEnabled()) {
      await ctx.reply('🛡️ Macro EMA200 filter is DISABLED.');
      return;
    }
    const anchor = await this.macro.getAnchorTrend();
    if (!anchor) {
      await ctx.reply('❌ Could not compute macro trend (data unavailable).');
      return;
    }
    const emoji =
      anchor.bias === 'BULL' ? '🟢' : anchor.bias === 'BEAR' ? '🔴' : '🟡';
    const lines = [
      '🌐 *Macro Trend (EMA200 1D)*',
      '',
      `Anchor: *${this.macro.getAnchorSymbol()}*`,
      `Bias: ${emoji} *${anchor.bias}*`,
      `Price: ${anchor.price.toFixed(2)}`,
      `EMA200: ${anchor.ema200.toFixed(2)}`,
      `Distance: ${anchor.distancePct >= 0 ? '+' : ''}${anchor.distancePct.toFixed(2)}%`,
      '',
      anchor.bias === 'BULL'
        ? '✅ Allowed: LONGs only (SHORTs blocked)'
        : anchor.bias === 'BEAR'
          ? '✅ Allowed: SHORTs only (LONGs blocked)'
          : '✅ Allowed: ALL biases (rangy macro)',
    ];
    await ctx.replyWithMarkdown(lines.join('\n'));
  }

  private formatSuggestions(
    suggestions: ReturnType<StrategyService['buildSuggestions']>,
  ): string {
    if (suggestions.length === 0) return 'No suggestions available.';
    const lines: string[] = ['💡 *Trade Suggestions*', ''];
    for (const s of suggestions) {
      const emoji =
        s.bias === 'LONG' ? '🟢' : s.bias === 'SHORT' ? '🔴' : '🟡';
      lines.push(
        `${emoji} *${s.symbol}* — score ${s.score} | bias *${s.bias}*`,
      );
      lines.push(`▶️ ${s.action}`);
      lines.push(
        `   RR: ${s.riskRewardRatio.toFixed(2)} | ATR: ${s.atrPct.toFixed(2)}% | range: ${s.rangePct.toFixed(2)}%`,
      );
      lines.push(
        `   Risk: ${s.potentialLossUsdt.toFixed(2)} USDT → Reward: ${s.potentialPnlUsdt.toFixed(2)} USDT (${s.leverage}x)`,
      );
      lines.push(`   _${s.reason}_`);
      lines.push('');
    }
    return lines.join('\n');
  }

  private async handleReport(ctx: Context): Promise<void> {
    const now = Date.now();
    const startOfMonth = new Date();
    startOfMonth.setUTCDate(1);
    startOfMonth.setUTCHours(0, 0, 0, 0);
    const startTs = startOfMonth.getTime();

    let realized = 0;
    let fees = 0;
    let funding = 0;
    let pnlRecords = 0;
    let failed = false;

    // Query in 7-day windows; within a window page forward when 1000 rows come back.
    const WEEK = 7 * 24 * 60 * 60 * 1000;
    for (let winStart = startTs; winStart < now && !failed; winStart += WEEK) {
      const winEnd = Math.min(now, winStart + WEEK - 1);
      let cursor = winStart;
      for (;;) {
        const [err, rows] = await safeAwait(this.binance.getIncome(cursor, winEnd));
        if (err || !rows) {
          failed = true;
          break;
        }
        for (const r of rows as IncomeRecord[]) {
          const v = Number(r.income);
          if (r.incomeType === 'REALIZED_PNL') {
            realized += v;
            pnlRecords++;
          } else if (r.incomeType === 'COMMISSION') fees += v;
          else if (r.incomeType === 'FUNDING_FEE') funding += v;
        }
        if (rows.length < 1000) break;
        cursor = rows[rows.length - 1].time + 1;
      }
    }

    const net = realized + fees + funding;
    await ctx.replyWithMarkdown(
      [
        '📈 *Monthly PnL Report*',
        `Period: ${startOfMonth.toISOString().slice(0, 10)} → today`,
        `Closing fills: ${pnlRecords}`,
        `Realized PnL: ${realized.toFixed(2)} USDT`,
        `Fees: ${fees.toFixed(2)} USDT`,
        `Funding: ${funding.toFixed(2)} USDT`,
        `Net: *${net.toFixed(2)} USDT*`,
        failed ? '⚠️ Partial data: an income request failed.' : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  // ---------- Event-driven notifications ----------

  /** Send a message to the configured chat without requiring an incoming context. */
  private async notify(text: string): Promise<void> {
    if (!this.allowedChatId) return;
    const [err] = await safeAwait(
      this.bot.telegram.sendMessage(this.allowedChatId, text, {
        parse_mode: 'Markdown',
      }),
    );
    if (!err) return;
    // Exchange error texts (e.g. STOP_MARKET) can break Markdown parsing; resend as plain text.
    const [plainErr] = await safeAwait(
      this.bot.telegram.sendMessage(this.allowedChatId, text),
    );
    if (plainErr) this.logger.warn(`Telegram notify failed: ${plainErr.message}`);
  }

  @OnEvent(EVT_ORDER_PLACED)
  async onOrderPlaced(evt: OrderPlacedEvent): Promise<void> {
    const emoji = evt.side === 'LONG' ? '🟢' : '🔴';
    const notional = (evt.qty * evt.entry).toFixed(2);
    const rrDistance = Math.abs(evt.takeProfit - evt.entry);
    const slDistance = Math.abs(evt.entry - evt.stopLoss);
    const rr = (rrDistance / Math.max(slDistance, 1e-9)).toFixed(2);
    const lines = [
      `${emoji} *ORDER PLACED — ${evt.side}*`,
      `Pair: *${evt.symbol}*  |  Lev: ${evt.leverage}x`,
      `Qty: ${evt.qty}  (~${notional} USDT notional)`,
      `Entry: ${evt.entry}`,
      `🎯 TP: ${evt.takeProfit}`,
      `🛑 SL: ${evt.stopLoss}`,
      `RR: ${rr}`,
      evt.orderId ? `id: \`${evt.orderId}\`` : '',
    ].filter(Boolean);
    await this.notify(lines.join('\n'));
  }

  @OnEvent(EVT_ORDER_FAILED)
  async onOrderFailed(evt: OrderFailedEvent): Promise<void> {
    await this.notify(
      `⚠️ *ORDER FAILED — ${evt.side} ${evt.symbol}*\n${evt.code !== undefined ? `code: ${evt.code}\n` : ''}${evt.message}`,
    );
  }

  @OnEvent(EVT_RISK_ALERT)
  async onRiskAlert(evt: RiskAlertEvent): Promise<void> {
    const emoji = evt.level === 'critical' ? '🚨' : evt.level === 'warn' ? '🛡️' : 'ℹ️';
    await this.notify(`${emoji} *${evt.side} ${evt.symbol}*\n${evt.message}`);
  }

  @OnEvent(EVT_GRID_OPENED)
  async onGridOpened(evt: GridOpenedEvent): Promise<void> {
    const status =
      evt.longPlaced && evt.shortPlaced
        ? '✅ Hedge grid (Long + Short)'
        : evt.longPlaced
          ? '✅ Long only'
          : evt.shortPlaced
            ? '✅ Short only'
            : '❌ Nothing placed';
    await this.notify(
      [
        `📦 *GRID OPENED — ${evt.symbol}*`,
        status,
        `Support: ${evt.support}`,
        `Resistance: ${evt.resistance}`,
        `ATR: ${evt.atrPct.toFixed(2)}%`,
        `Qty per leg: ${evt.qty}`,
      ].join('\n'),
    );
  }
}
