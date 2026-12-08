/**
 * Does the tracked whales' flow (their fills, from the SQD portal) say
 * anything about the next 24 h? Pure; scripts/perps-backtest.ts feeds it the
 * cached SQD buckets (scripts/perps-sqd-backfill.ts) and the hourly candles.
 *
 * Two questions, only inside the hours the SQD history covers:
 * 1. the score's calls: does it help when the whales' net flow in the hour
 *    before the call points the same way (agree) or the other way (disagree)?
 * 2. alone: every coin hour where the whales bought or sold at least minUsd
 *    net, taken in that direction, against every coin hour of the same window
 *    (the baseline).
 */
import { stats, type BtCall, type BtStats } from './backtest.js';
import { HOUR_MS, outcomeOf, type Candle, type Outcome } from './outcome.js';
import type { Direction } from './score.js';

export type FlowByCoinHour = Map<string, Map<number, number>>;

export interface WhaleStudy {
  from: number;
  to: number;
  calls: { agree: BtStats; disagree: BtStats; quiet: BtStats };
  alone: Record<Direction, BtStats>;
  baseline: Record<Direction, BtStats>;
}

/** Adds minute buckets (seconds) to hour sums (ms of the hour close: the flow of the hour that ended then). */
export function addBuckets(m: FlowByCoinHour, buckets: Array<{ coin: string; minute: number; buy: number; sell: number }>): void {
  for (const b of buckets) {
    const close = Math.floor((b.minute * 1000) / HOUR_MS) * HOUR_MS + HOUR_MS;
    const c = m.get(b.coin) ?? new Map<number, number>();
    c.set(close, (c.get(close) ?? 0) + b.buy - b.sell);
    m.set(b.coin, c);
  }
}

export function whaleStudy(candles: Record<string, Candle[]>, calls: BtCall[], flow: FlowByCoinHour, from: number, to: number, minUsd: number): WhaleStudy {
  const inWin = (t: number): boolean => t > from && t <= to;
  const net = (coin: string, close: number): number => flow.get(coin)?.get(close) ?? 0;
  const groups = { agree: [] as BtCall[], disagree: [] as BtCall[], quiet: [] as BtCall[] };
  for (const c of calls.filter((x) => x.posted && inWin(x.at))) {
    const n = net(c.coin, c.at);
    if (Math.abs(n) < minUsd) groups.quiet.push(c);
    else if ((n > 0) === (c.direction === 'long')) groups.agree.push(c);
    else groups.disagree.push(c);
  }
  const alone: Record<Direction, Array<{ outcome: Outcome }>> = { long: [], short: [] };
  const base: Record<Direction, Array<{ outcome: Outcome }>> = { long: [], short: [] };
  let last = 0;
  for (const cs of Object.values(candles)) for (const c of cs) last = Math.max(last, c.t + HOUR_MS);
  for (const [coin, cs] of Object.entries(candles)) {
    const byT = new Map(cs.map((c) => [c.t, c]));
    for (let close = Math.ceil(from / HOUR_MS) * HOUR_MS; close <= to; close += HOUR_MS) {
      const entry = byT.get(close - HOUR_MS);
      if (!entry) continue;
      const after = cs.filter((c) => c.t >= close && c.t < close + 25 * HOUR_MS);
      for (const d of ['long', 'short'] as const) base[d].push({ outcome: outcomeOf(d, entry.c, close, after, HOUR_MS, last) });
      const n = net(coin, close);
      if (Math.abs(n) < minUsd) continue;
      const d: Direction = n > 0 ? 'long' : 'short';
      alone[d].push({ outcome: outcomeOf(d, entry.c, close, after, HOUR_MS, last) });
    }
  }
  return {
    from,
    to,
    calls: { agree: stats(groups.agree), disagree: stats(groups.disagree), quiet: stats(groups.quiet) },
    alone: { long: stats(alone.long), short: stats(alone.short) },
    baseline: { long: stats(base.long), short: stats(base.short) },
  };
}
