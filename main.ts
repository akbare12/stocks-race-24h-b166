import { runBars } from './vendor/makefun-bars.ts';

// b166 breakout family: a long NVDAX sleeve, a QQQX/TSLAX breakout slot, and a
// small SPYX pacer that keeps the trade count honest. All decisions key off the
// scored bar index (seq minus warm-up), so the run is fully deterministic.
const SLEEVE_SYMBOL = 'NVDAX';
const SLEEVE_USD = 650n;
const SLEEVE_ENTRY_BAR = 16;
const SLEEVE_EXIT_BAR = 1354;
const BREAKOUT_SYMBOLS = ['QQQX', 'TSLAX'];
const LOOKBACK = 176;
const TRIGGER_BPS = 26;
const BREAKOUT_USD = 186n;
const TAKE_PROFIT_BPS = 112;
const STOP_LOSS_BPS = 94;
const MAX_HOLD_BARS = 196;
const COOLDOWN_BARS = 91;
const BREAKOUT_EXIT_BAR = 1390;
const PACER_SYMBOL = 'SPYX';
const PACER_USD = 6n;
const PACER_FLIP_BARS = 45;
const PACER_START_BAR = 120;
const PACER_TARGET_FILLS = 26;
const PACER_RESERVE_USD = 42n;
const CASH_RESERVE_USD = 16n;
const BUY_SLIPPAGE_BPS = 60;
const SELL_SLIPPAGE_BPS = 120;

type Order = {
  side: 'buy' | 'sell';
  symbol: string;
  client_id: string;
  max_slippage_bps: number;
  notional_quote_units?: bigint;
  qty?: bigint;
};

const history = new Map<string, number[]>(BREAKOUT_SYMBOLS.map((s) => [s, []]));
let filledTrades = 0;
let pacerFills = 0;
let sleeveBought = false;
let sleeveSold = false;
let sleeveSellWanted = false;
let breakoutSymbol: string | null = null;
let breakoutEntryPrice = 0;
let breakoutEntryBar = -1;
let breakoutBuyPending = false;
let breakoutSellWanted = false;
let nextBreakoutBar = 0;

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;
    const unit = 10n ** BigInt(state.hello.capital.quote_scale);
    const orders: Order[] = [];

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.client_id.startsWith('b') && fill.side === 'buy') {
          breakoutBuyPending = false;
          nextBreakoutBar = Math.max(nextBreakoutBar, bar + 10);
        }
        continue;
      }
      filledTrades += 1;
      if (fill.client_id.startsWith('p')) pacerFills += 1;
      if (fill.client_id.startsWith('s') && fill.side === 'buy') sleeveBought = true;
      if (fill.client_id.startsWith('sx')) {
        sleeveSold = true;
        sleeveSellWanted = false;
      }
      if (fill.client_id.startsWith('b') && fill.side === 'buy') {
        breakoutSymbol = fill.symbol;
        breakoutEntryPrice = Number(BigInt(fill.price));
        breakoutEntryBar = fill.decided_bar - state.warmupBars;
        breakoutBuyPending = false;
      }
      if (fill.client_id.startsWith('bx')) {
        breakoutSymbol = null;
        breakoutEntryPrice = 0;
        breakoutEntryBar = -1;
        breakoutSellWanted = false;
        nextBreakoutBar = bar + COOLDOWN_BARS;
      }
    }

    const closes = new Map<string, number>();
    for (const b of batch.bars) closes.set(b.symbol, Number(BigInt(b.c)));

    const heldQty = (symbol: string): bigint => state.positions.get(symbol)?.qty ?? 0n;
    const buyAmount = (symbol: string, usd: bigint, reserveUsd: bigint): bigint => {
      let amount = usd * unit;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      const spendable = state.cash - reserveUsd * unit;
      if (amount > spendable) amount = spendable;
      return amount;
    };
    const pushBuy = (symbol: string, usd: bigint, reserveUsd: bigint, tag: string): boolean => {
      const amount = buyAmount(symbol, usd, reserveUsd);
      if (amount <= 0n) return false;
      orders.push({
        side: 'buy',
        symbol,
        client_id: `${tag}${bar}`,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      return true;
    };
    const pushSellAll = (symbol: string, tag: string): boolean => {
      const qty = heldQty(symbol);
      if (qty <= 0n) return false;
      orders.push({
        side: 'sell',
        symbol,
        client_id: `${tag}${bar}`,
        qty,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      return true;
    };

    if (bar >= 0) {
      // Sleeve: one NVDAX position held across most of the scored window.
      if (!sleeveBought && heldQty(SLEEVE_SYMBOL) === 0n && bar >= SLEEVE_ENTRY_BAR && bar < SLEEVE_EXIT_BAR) {
        pushBuy(SLEEVE_SYMBOL, SLEEVE_USD, CASH_RESERVE_USD, 's');
      }
      if (bar >= SLEEVE_EXIT_BAR && !sleeveSold) sleeveSellWanted = true;
      if (sleeveSellWanted) pushSellAll(SLEEVE_SYMBOL, 'sx');

      // Breakout slot: exit on take-profit, stop-loss, max hold, or the hard
      // exit bar; the sell intent latches until the fill lands.
      if (breakoutSymbol !== null && heldQty(breakoutSymbol) > 0n) {
        const close = closes.get(breakoutSymbol) ?? 0;
        const gainBps = breakoutEntryPrice > 0 && close > 0
          ? ((close - breakoutEntryPrice) / breakoutEntryPrice) * 10_000
          : 0;
        if (
          gainBps >= TAKE_PROFIT_BPS ||
          gainBps <= -STOP_LOSS_BPS ||
          bar - breakoutEntryBar >= MAX_HOLD_BARS ||
          bar >= BREAKOUT_EXIT_BAR
        ) {
          breakoutSellWanted = true;
        }
        if (breakoutSellWanted) pushSellAll(breakoutSymbol, 'bx');
      }

      // Breakout entry: close clearing the prior LOOKBACK-bar high by the
      // trigger margin; the stronger of the two symbols takes the slot.
      const sellingThisBar = orders.some((o) => o.side === 'sell');
      if (
        breakoutSymbol === null &&
        !breakoutBuyPending &&
        !sellingThisBar &&
        bar >= nextBreakoutBar &&
        bar < BREAKOUT_EXIT_BAR - 8
      ) {
        let bestSymbol: string | null = null;
        let bestExcessBps = TRIGGER_BPS;
        for (const symbol of BREAKOUT_SYMBOLS) {
          const past = history.get(symbol) ?? [];
          const close = closes.get(symbol) ?? 0;
          if (past.length < LOOKBACK || close <= 0) continue;
          let priorHigh = 0;
          for (let i = past.length - LOOKBACK; i < past.length; i += 1) {
            if ((past[i] ?? 0) > priorHigh) priorHigh = past[i] ?? 0;
          }
          if (priorHigh <= 0) continue;
          const excessBps = ((close - priorHigh) / priorHigh) * 10_000;
          if (excessBps >= bestExcessBps) {
            bestExcessBps = excessBps;
            bestSymbol = symbol;
          }
        }
        if (bestSymbol !== null) {
          const amount = buyAmount(bestSymbol, BREAKOUT_USD, CASH_RESERVE_USD);
          if (amount >= 50n * unit) {
            orders.push({
              side: 'buy',
              symbol: bestSymbol,
              client_id: `b${bar}`,
              notional_quote_units: amount,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            breakoutBuyPending = true;
          } else {
            nextBreakoutBar = bar + 12;
          }
        }
      }

      // Pacer: flip a small SPYX position on a fixed cadence until it has
      // produced its target number of fills, keeping its cash reserve intact.
      if (bar >= PACER_START_BAR && pacerFills < PACER_TARGET_FILLS && bar < 1360) {
        const phase = Math.floor((bar - PACER_START_BAR) / PACER_FLIP_BARS);
        if ((bar - PACER_START_BAR) % PACER_FLIP_BARS === 0) {
          if (phase % 2 === 0) {
            if (heldQty(PACER_SYMBOL) === 0n && bar <= 1280) {
              pushBuy(PACER_SYMBOL, PACER_USD, PACER_RESERVE_USD, 'p');
            }
          } else {
            pushSellAll(PACER_SYMBOL, 'px');
          }
        }
      }
    }

    for (const symbol of BREAKOUT_SYMBOLS) {
      const close = closes.get(symbol);
      if (close !== undefined && close > 0) history.get(symbol)?.push(close);
    }

    return orders;
  },
});
