/**
 * Paper trading for perps calls (pure, simulated, no order ever leaves this
 * file). Every posted call opens one simulated position at the call's entry
 * price, with the size, leverage, stop loss, take profit and time limit from
 * config/perps.json (paper), and is closed by these rules, candle by candle:
 *
 * - stop loss and take profit are checked on each candle's high and low; when
 *   one candle touches both, the stop loss counts (the cautious reading, since
 *   candles do not say which came first);
 * - after maxHoldHours the position closes at that candle's close;
 * - fees: the taker fee on the entry and on the exit notional;
 * - funding: every hourly funding payment while open (a long pays a positive
 *   rate, a short receives it), on the position's notional at that hour;
 * - a stop loss must sit well inside the liquidation distance (the config
 *   loader refuses anything else), so liquidation never needs simulating.
 *
 * Unknown stays unknown: an open position has no result yet, only a mark.
 */
import { HOUR_MS, signedMovePct, type Candle } from './outcome.js';
import type { Direction } from './score.js';

export interface PaperRules {
  notionalUsd: number;
  leverage: number;
  takeProfitPct: number;
  stopLossPct: number;
  maxHoldHours: number;
  takerFeePct: number;
}

export interface FundingPoint {
  /** ms */
  time: number;
  /** decimal per hour */
  rate: number;
}

export type PaperExit = 'take_profit' | 'stop_loss' | 'time';

export interface PaperResult {
  closed: boolean;
  exitReason: PaperExit | null;
  exitAt: number | null;
  exitPrice: number | null;
  /** Price move in the position's favour, % (no fees, no funding). */
  movePct: number | null;
  feesUsd: number;
  /** Funding paid (positive) or received (negative) so far. */
  fundingUsd: number;
  /** Net result in USD after fees and funding (closed positions only). */
  pnlUsd: number | null;
  /** Net result on the margin (notionalUsd / leverage, the money at risk), %. */
  roePct: number | null;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/**
 * Simulates one paper position from `entryAt` (ms) at `entry` using candles
 * of `intervalMs` and the funding history, as known at `nowMs`.
 */
export function simulatePaper(
  direction: Direction,
  entry: number,
  entryAt: number,
  candles: Candle[],
  intervalMs: number,
  funding: FundingPoint[],
  rules: PaperRules,
  nowMs: number,
): PaperResult {
  const sign = direction === 'long' ? 1 : -1;
  const size = rules.notionalUsd / entry; // coins
  const tp = entry * (1 + (sign * rules.takeProfitPct) / 100);
  const sl = entry * (1 - (sign * rules.stopLossPct) / 100);
  const start = Math.ceil(entryAt / intervalMs) * intervalMs;
  const limitAt = start + rules.maxHoldHours * HOUR_MS;
  const sorted = candles
    .filter((c) => c.t >= start && c.t + intervalMs <= nowMs && c.t + intervalMs <= limitAt)
    .sort((a, b) => a.t - b.t);

  let exitPrice: number | null = null;
  let exitAt: number | null = null;
  let exitReason: PaperExit | null = null;
  for (const c of sorted) {
    const hitSl = direction === 'long' ? c.l <= sl : c.h >= sl;
    const hitTp = direction === 'long' ? c.h >= tp : c.l <= tp;
    if (hitSl) {
      exitPrice = sl;
      exitReason = 'stop_loss';
    } else if (hitTp) {
      exitPrice = tp;
      exitReason = 'take_profit';
    } else if (c.t + intervalMs === limitAt) {
      exitPrice = c.c;
      exitReason = 'time';
    }
    if (exitPrice !== null) {
      exitAt = c.t + intervalMs;
      break;
    }
  }

  // Funding on the hours the position was open, at the notional of that hour.
  const until = exitAt ?? Math.min(nowMs, limitAt);
  const priceNear = (t: number): number => {
    let p = entry;
    for (const c of sorted) {
      if (c.t + intervalMs <= t) p = c.c;
      else break;
    }
    return p;
  };
  let fundingUsd = 0;
  for (const f of funding) {
    if (f.time > entryAt && f.time <= until && Number.isFinite(f.rate)) fundingUsd += sign * f.rate * size * priceNear(f.time);
  }

  const entryFee = (rules.notionalUsd * rules.takerFeePct) / 100;
  if (exitPrice === null || exitAt === null || exitReason === null) {
    return { closed: false, exitReason: null, exitAt: null, exitPrice: null, movePct: null, feesUsd: r4(entryFee), fundingUsd: r4(fundingUsd), pnlUsd: null, roePct: null };
  }
  const exitFee = (size * exitPrice * rules.takerFeePct) / 100;
  const gross = sign * size * (exitPrice - entry);
  const pnl = gross - entryFee - exitFee - fundingUsd;
  const margin = rules.notionalUsd / rules.leverage;
  return {
    closed: true,
    exitReason,
    exitAt,
    exitPrice,
    movePct: r2(signedMovePct(direction, entry, exitPrice)),
    feesUsd: r4(entryFee + exitFee),
    fundingUsd: r4(fundingUsd),
    pnlUsd: r4(pnl),
    roePct: r2((pnl / margin) * 100),
  };
}
