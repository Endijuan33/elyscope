/**
 * Smart wallet discovery: PnL over closed round trips, win rate, early 3x
 * entries, the score, and the exclusions (own wallet, token creators, launch
 * block snipers and bundles, bots). Pure: no I/O.
 */
import { describe, expect, it } from 'vitest';
import { rankWallets, scoreOf, walletStats, type CopyToken, type CopyTrade } from '../../src/copy/discover.js';

const W = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const T = (n: number): string => `0x${(0xa000 + n).toString(16).padStart(40, '0')}`;
const SMART = W(1);
const LOSER = W(2);
const SNIPER = W(3);
const CREATOR = W(4);
const AGENT = W(5);
const BOT = W(6);
const DAY = 86_400;
const T0 = 1_796_000_000;

let id = 1;
function trade(o: Partial<CopyTrade> & Pick<CopyTrade, 'token' | 'wallet' | 'isBuy' | 'quote' | 'amount'>): CopyTrade {
  return { id: id++, price: o.quote / o.amount, block: 1_000 + id, t: T0 + id, ...o };
}

/** A round trip: buy `cost` HYPE of tokens at price p, sell them all at p x m. Also a later trade by someone else at peak x entry. */
function roundTrip(wallet: string, token: string, cost: number, m: number, peak = m): CopyTrade[] {
  const p = 0.001;
  const tokens = cost / p;
  return [
    trade({ token, wallet, isBuy: true, quote: cost, amount: tokens, price: p }),
    trade({ token, wallet: W(99), isBuy: true, quote: 0.01, amount: 1, price: p * peak }),
    trade({ token, wallet, isBuy: false, quote: cost * m, amount: tokens, price: p * m }),
  ];
}

const tokens = (n: number, over: Partial<CopyToken> = {}): CopyToken[] =>
  Array.from({ length: n }, (_, i) => ({ token: T(i), creator: CREATOR, launchedAt: T0, launchBlock: null, ...over }));

const opts = { fromT: T0, toT: T0 + 7 * DAY };

describe('walletStats', () => {
  it('counts realized PnL over closed round trips, wins, win rate, distinct tokens and early 3x entries', () => {
    const trades = [
      ...roundTrip(SMART, T(0), 1, 4), // +3 HYPE, a 3x entry
      ...roundTrip(SMART, T(1), 1, 2), // +1
      ...roundTrip(SMART, T(2), 1, 0.5), // -0.5
      ...roundTrip(SMART, T(3), 1, 3.5), // +2.5, 3x
      ...roundTrip(SMART, T(4), 1, 1.5), // +0.5
    ];
    const s = walletStats(trades, tokens(5), opts).get(SMART)!;
    expect(s.tokens).toBe(5);
    expect(s.closedTrips).toBe(5);
    expect(s.wins).toBe(4);
    expect(s.winRate).toBeCloseTo(0.8);
    expect(s.pnlHype).toBeCloseTo(6.5);
    expect(s.x3Entries).toBe(2);
    expect(s.excluded).toBeNull();
    expect(s.ineligible).toBeNull();
    expect(s.score).toBe(scoreOf(s));
  });

  it('takes out the average cost on partial sales and closes the trip only at dust', () => {
    const p = 0.001;
    const trades = [
      trade({ token: T(0), wallet: SMART, isBuy: true, quote: 1, amount: 1000, price: p }),
      trade({ token: T(0), wallet: SMART, isBuy: true, quote: 3, amount: 1000, price: 3 * p }), // average cost 2 HYPE per 1000
      trade({ token: T(0), wallet: SMART, isBuy: false, quote: 2, amount: 500, price: 4 * p }), // cost 1 -> +1
    ];
    let s = walletStats(trades, tokens(1), opts).get(SMART)!;
    expect(s.pnlHype).toBeCloseTo(1);
    expect(s.closedTrips).toBe(0);
    trades.push(trade({ token: T(0), wallet: SMART, isBuy: false, quote: 1, amount: 1500, price: p })); // cost 3 -> -2
    s = walletStats(trades, tokens(1), opts).get(SMART)!;
    expect(s.pnlHype).toBeCloseTo(-1);
    expect(s.closedTrips).toBe(1);
    expect(s.wins).toBe(0);
  });

  it('never counts a sale of tokens it did not buy in the window as profit', () => {
    const trades = [trade({ token: T(0), wallet: SMART, isBuy: false, quote: 5, amount: 1000 })];
    const s = walletStats(trades, tokens(1), opts).get(SMART)!;
    expect(s.pnlHype).toBe(0);
    expect(s.unmatchedSells).toBe(1);
    expect(s.closedTrips).toBe(0);
  });

  it('uses only trades inside [fromT, toT): no look-ahead', () => {
    const trades = roundTrip(SMART, T(0), 1, 4);
    // The 4x print and the sale both happen after toT.
    trades[1]!.t = T0 + 8 * DAY;
    trades[2]!.t = T0 + 8 * DAY;
    const s = walletStats(trades, tokens(1), opts).get(SMART)!;
    expect(s.pnlHype).toBe(0);
    expect(s.closedTrips).toBe(0);
    expect(s.x3Entries).toBe(0);
    // Seen from after the sale, the same trades count.
    const later = walletStats(trades, tokens(1), { fromT: T0, toT: T0 + 9 * DAY }).get(SMART)!;
    expect(later.pnlHype).toBeCloseTo(3);
    expect(later.x3Entries).toBe(1);
  });

  it('excludes the agent\'s own wallet, token creators, launch-block snipers and bots, and ranks the rest', () => {
    const trades: CopyTrade[] = [];
    // The sniper buys first: in the launch block of 3 tokens (and wins every time).
    const launchBlocks = new Map<string, number>();
    for (let i = 0; i < 6; i++) {
      const rt = roundTrip(SNIPER, T(i), 1, 5);
      if (i < 3) launchBlocks.set(T(i), rt[0]!.block!);
      trades.push(...rt);
    }
    for (let i = 0; i < 6; i++) {
      trades.push(...roundTrip(SMART, T(i), 1, 2));
      trades.push(...roundTrip(LOSER, T(i), 1, 0.5));
      trades.push(...roundTrip(AGENT, T(i), 1, 3));
      trades.push(...roundTrip(CREATOR, T(i), 1, 3));
    }
    // The bot: 6 tokens and 3,000 trades in 7 days.
    for (let i = 0; i < 6; i++) trades.push(...roundTrip(BOT, T(i), 1, 2));
    for (let k = 0; k < 3_000; k++) trades.push(trade({ token: T(0), wallet: BOT, isBuy: true, quote: 0.001, amount: 1 }));
    const toks = tokens(6).map((t) => ({ ...t, launchBlock: launchBlocks.get(t.token) ?? null }));
    const stats = walletStats(trades, toks, { ...opts, exclude: new Set([AGENT]) });

    expect(stats.get(AGENT)!.excluded).toBe('own wallet');
    expect(stats.get(CREATOR)!.excluded).toBe('token creator');
    expect(stats.get(SNIPER)!.excluded).toMatch(/^launch-block buys in 3 tokens/);
    expect(stats.get(BOT)!.excluded).toMatch(/trades a day \(bot\)$/);
    expect(stats.get(LOSER)!.ineligible).toMatch(/^realized PnL/);
    expect(rankWallets(stats.values()).map((s) => s.wallet)).toEqual([SMART]);
  });

  it('flags a wallet whose launch-block buys are a large share of its tokens', () => {
    const trades: CopyTrade[] = [];
    const lb = new Map<string, number>();
    for (let i = 0; i < 6; i++) {
      const rt = roundTrip(SNIPER, T(i), 1, 2);
      if (i < 2) lb.set(T(i), rt[0]!.block!);
      trades.push(...rt);
    }
    const toks = tokens(6).map((t) => ({ ...t, launchBlock: lb.get(t.token) ?? null }));
    expect(walletStats(trades, toks, opts).get(SNIPER)!.excluded).toMatch(/^launch-block buys in 2 of 6 tokens/);
  });

  it('needs enough tokens and closed trips to be ranked', () => {
    const trades = [...roundTrip(SMART, T(0), 1, 10), ...roundTrip(SMART, T(1), 1, 10)];
    const s = walletStats(trades, tokens(2), opts).get(SMART)!;
    expect(s.ineligible).toBe('2 tokens (< 5)');
    expect(rankWallets([s])).toEqual([]);
  });
});

describe('scoreOf', () => {
  it('is 0 to 100 and rises with PnL, win rate, 3x entries and breadth', () => {
    const base = { pnlHype: 1, wins: 3, closedTrips: 6, x3Entries: 1, tokens: 6 };
    const s = scoreOf(base);
    expect(s).toBeGreaterThan(0);
    expect(s).toBeLessThan(100);
    expect(scoreOf({ ...base, pnlHype: 10 })).toBeGreaterThan(s);
    expect(scoreOf({ ...base, wins: 6 })).toBeGreaterThan(s);
    expect(scoreOf({ ...base, x3Entries: 4 })).toBeGreaterThan(s);
    expect(scoreOf({ ...base, tokens: 15 })).toBeGreaterThan(s);
    expect(scoreOf({ pnlHype: 1e6, wins: 1e6, closedTrips: 1e6, x3Entries: 1e6, tokens: 1e6 })).toBeLessThanOrEqual(100);
    // 2 of 2 is not a perfect record: the win rate is shrunk.
    expect(scoreOf({ ...base, wins: 2, closedTrips: 2 })).toBeLessThan(scoreOf({ ...base, wins: 20, closedTrips: 20 }));
  });
});
