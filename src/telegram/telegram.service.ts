import {
  Injectable,
  Logger,
  OnModuleInit,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Telegraf, Context } from 'telegraf';
import { BybitService } from '../bybit/bybit.service';
import { MacroTrendService } from '../macro/macro-trend.service';
import { MarketScannerService } from '../market-scanner/market-scanner.service';
import { StrategyService } from '../strategy/strategy.service';
import { safeAwait, withRetry } from '../common/async.utils';
import {
  EVT_GRID_OPENED,
  EVT_ORDER_FAILED,
  EVT_ORDER_PLACED,
  GridOpenedEvent,
  OrderFailedEvent,
  OrderPlacedEvent,
} from '../common/events';

@Injectable()
export class TelegramService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(TelegramService.name);
  private bot!: Telegraf;
  private readonly allowedChatId: string;

  constructor(
    private readonly config: ConfigService,
    private readonly bybit: BybitService,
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
        '🤖 Bot-Bybit online.\nCommands: /status /scan /report /help',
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
    const [walletErr, walletRes] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getWalletBalance({ accountType: 'UNIFIED' }),
      ),
    );
    if (walletErr || !walletRes || walletRes.retCode !== 0) {
      await ctx.reply(`❌ Wallet error: ${walletErr?.message ?? walletRes?.retMsg}`);
      return;
    }
    const account = (walletRes.result?.list ?? [])[0] as
      | {
          totalEquity?: string;
          totalAvailableBalance?: string;
          totalMarginBalance?: string;
        }
      | undefined;

    const [posErr, posRes] = await safeAwait(
      withRetry(() =>
        this.bybit.client.getPositionInfo({
          category: 'linear',
          settleCoin: this.config.get<string>('QUOTE_COIN') ?? 'USDT',
        }),
      ),
    );
    const positions =
      !posErr && posRes && posRes.retCode === 0
        ? ((posRes.result?.list ?? []) as Array<{
            symbol: string;
            side: string;
            size: string;
            avgPrice: string;
            unrealisedPnl: string;
          }>)
        : [];

    const open = positions.filter((p) => Number(p.size) > 0);

    const lines: string[] = [];
    lines.push('📊 *Account Status*');
    lines.push(`Equity: ${account?.totalEquity ?? '?'} USDT`);
    lines.push(`Available: ${account?.totalAvailableBalance ?? '?'} USDT`);
    lines.push(`Margin: ${account?.totalMarginBalance ?? '?'} USDT`);
    lines.push('');
    lines.push(`*Open positions:* ${open.length}`);
    for (const p of open.slice(0, 15)) {
      lines.push(
        `• ${p.symbol} ${p.side} size=${p.size} @ ${p.avgPrice} | uPnL=${Number(p.unrealisedPnl).toFixed(2)}`,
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

    let cursor: string | undefined;
    let totalPnl = 0;
    let totalFees = 0;
    let trades = 0;

    // Bybit caps closed-pnl to 7 days per request, so we paginate by week.
    const WEEK = 7 * 24 * 60 * 60 * 1000;
    let windowEnd = now;
    while (windowEnd > startTs) {
      const windowStart = Math.max(startTs, windowEnd - WEEK);
      cursor = undefined;
      do {
        const [err, res] = await safeAwait(
          withRetry(() =>
            this.bybit.client.getClosedPnL({
              category: 'linear',
              startTime: windowStart,
              endTime: windowEnd,
              limit: 100,
              cursor,
            }),
          ),
        );
        if (err || !res || res.retCode !== 0) break;
        const list = (res.result?.list ?? []) as Array<{
          closedPnl: string;
          execFee?: string;
          openFee?: string;
          closeFee?: string;
        }>;
        for (const row of list) {
          totalPnl += Number(row.closedPnl ?? 0);
          totalFees +=
            Number(row.execFee ?? 0) +
            Number(row.openFee ?? 0) +
            Number(row.closeFee ?? 0);
          trades++;
        }
        cursor = (res.result as { nextPageCursor?: string })?.nextPageCursor;
      } while (cursor);
      windowEnd = windowStart;
    }

    await ctx.replyWithMarkdown(
      [
        '📈 *Monthly PnL Report*',
        `Period: ${startOfMonth.toISOString().slice(0, 10)} → today`,
        `Trades closed: ${trades}`,
        `Net PnL: *${totalPnl.toFixed(2)} USDT*`,
        `Fees paid: ${totalFees.toFixed(2)} USDT`,
      ].join('\n'),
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
    if (err) this.logger.warn(`Telegram notify failed: ${err.message}`);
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
      `⚠️ *ORDER FAILED — ${evt.side} ${evt.symbol}*\n${evt.retCode ? `retCode: ${evt.retCode}\n` : ''}${evt.retMsg}`,
    );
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
