/** The copy-trading backtest (src/copy/backtest.ts): no look-ahead, the copy rules, the exit rules. Pure. */
import { describe, expect, it } from 'vitest';
import { runBacktest, type BacktestConfig } from '../../src/copy/backtest.js';
import type { CopyToken, CopyTrade } from '../../src/copy/discover.js';

const DAY = 86_400;
const START = 1_796_400_000; // a whole hour
const SMART = '0x00000000000000000000000000000000000000a1';
const OTHER = '0x00000000000000000000000000000000000000ff';
const tok = (n: number): string => `0x${(0xb000 + n).toString(16).padStart(40, '0')}`;

let id = 1;
const tr = (o: Omit<CopyTrade, 'id' | 'block'>): CopyTrade => ({ id: id++, block: id, ...o });

/** SMART's record before START: 6 winning round trips (so it ranks). */
function history(): CopyTrade[] {
  const out: CopyTrade[] = [];
  for (let i = 0; i < 6; i++) {
    const t0 = START - 3 * DAY + i * 3600;
    out.push(tr({ token: tok(i), wallet: SMART, isBuy: true, quote: 1, amount: 1000, price: 0.001, t: t0 }));
    out.push(tr({ token: tok(i), wallet: SMART, isBuy: false, quote: 2, amount: 1000, price: 0.002, t: t0 + 600 }));
  }
  return out;
}

const tokens: CopyToken[] = Array.from({ length: 20 }, (_, i) => ({ token: tok(i), creator: null, launchedAt: START - 4 * DAY, launchBlock: null }));

const cfg = (over: Partial<BacktestConfig> = {}): BacktestConfig => ({
  start: START,
  end: START + 2 * DAY,
  lookbackSec: 7 * DAY,
  topN: 20,
  minWallets: 1,
  maxAgeSec: 120,
  maxRunUpPct: 30,
  latencySec: 20,
  maxOpenPositions: 10,
  parkAfterHours: 72,
  tpMultiple: 3,
  sellCostMultiple: 1.1,
  defaultFeePips: 0,
  ...over,
});

describe('runBacktest', () => {
  it('copies a top wallet buy, takes the 3x take-profit and keeps the moonbag', () => {
    const T = START + 3600;
    const trades = [
      ...history(),
      tr({ token: tok(10), wallet: SMART, isBuy: true, quote: 1, amount: 1000, price: 0.001, t: T }),
      tr({ token: tok(10), wallet: OTHER, isBuy: true, quote: 0.1, amount: 100, price: 0.001, t: T + 10 }),
      tr({ token: tok(10), wallet: OTHER, isBuy: true, quote: 1, amount: 400, price: 0.004, t: T + 3600 }),
      tr({ token: tok(10), wallet: OTHER, isBuy: false, quote: 1, amount: 500, price: 0.002, t: T + 7200 }),
    ];
    const { summary, trades: out } = runBacktest(trades, tokens, cfg());
    expect(out).toHaveLength(1);
    const t = out[0]!;
    expect(t).toMatchObject({ token: tok(10), wallets: [SMART], entryAt: T + 20, hitTp: true, tpAt: T + 3600, realized: 1.1 });
    expect(t.maxMultiple).toBeCloseTo(4);
    expect(t.endMultiple).toBeCloseTo(2);
    // Sold 1.1/4 of the tokens at 4x; the rest (72.5%) is worth 2x at the end.
    expect(t.heldValue).toBeCloseTo((1 - 1.1 / 4) * 2);
    expect(summary).toMatchObject({ trades: 1, tpHits: 1, tpRate: 1 });
    expect(summary.realizedPnl).toBeCloseTo(0.1);
    expect(summary.markPnl).toBeCloseTo(1.1 + 1.45 - 1);
  });

  it('no look-ahead: a wallet whose record is made only after the buy is not followed', () => {
    const T = START + 3600;
    const later = history().map((x) => ({ ...x, t: x.t + 4 * DAY })); // the same record, but after T
    const trades = [
      ...later,
      tr({ token: tok(10), wallet: SMART, isBuy: true, quote: 1, amount: 1000, price: 0.001, t: T }),
      tr({ token: tok(10), wallet: OTHER, isBuy: true, quote: 1, amount: 250, price: 0.004, t: T + 600 }),
    ];
    const { summary } = runBacktest(trades, tokens, cfg({ end: START + 2 * 3600 }));
    expect(summary.trades).toBe(0);
  });

  it('skips a copy when the price ran more than maxRunUpPct above the wallet entry, and never sells at a loss', () => {
    const T = START + 3600;
    const trades = [
      ...history(),
      tr({ token: tok(11), wallet: SMART, isBuy: true, quote: 1, amount: 1000, price: 0.001, t: T }),
      tr({ token: tok(11), wallet: OTHER, isBuy: true, quote: 1, amount: 500, price: 0.0015, t: T + 5 }), // +50%
      tr({ token: tok(12), wallet: SMART, isBuy: true, quote: 1, amount: 1000, price: 0.001, t: T + 100 }),
      tr({ token: tok(12), wallet: OTHER, isBuy: false, quote: 0.5, amount: 1000, price: 0.0005, t: T + 1000 }), // falls 50%
    ];
    const { summary, trades: out } = runBacktest(trades, tokens, cfg());
    expect(summary.skippedRunUp).toBe(1);
    expect(out.map((t) => t.token)).toEqual([tok(12)]);
    expect(out[0]).toMatchObject({ hitTp: false, realized: 0 });
    expect(out[0]!.heldValue).toBeCloseTo(0.5); // held, marked at the last price: unrealized
    expect(summary.realizedPnl).toBe(0);
    expect(summary.markPnl).toBeCloseTo(-0.5);
  });

  it('respects the open positions cap and the token filter', () => {
    const T = START + 3600;
    const trades = [...history()];
    for (let i = 0; i < 3; i++) {
      trades.push(tr({ token: tok(10 + i), wallet: SMART, isBuy: true, quote: 1, amount: 1000, price: 0.001, t: T + i * 200 }));
    }
    expect(runBacktest(trades, tokens, cfg({ maxOpenPositions: 2 })).summary).toMatchObject({ trades: 2, skippedCap: 1 });
    expect(runBacktest(trades, tokens, cfg({ tokenFilter: (t) => t === tok(11) })).summary).toMatchObject({ trades: 1, skippedFilter: 2 });
  });
});
