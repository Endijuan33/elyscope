/**
 * Outcome math for a perps call (pure). Every move is signed for the call's
 * side: +3 % means the price moved 3 % in the call's favour (up for a long,
 * down for a short). A price that is not in yet stays null (shown "unknown").
 *
 * - price at +1 h, +4 h and +24 h: the close of the candle that ends at that time;
 * - max favourable and max adverse move within the first 24 h, from the
 *   candles' highs and lows (only candles that start at or after the call);
 * - hit: the favourable move reached HIT_PCT within 24 h. That is Glint's win
 *   rule for Hyperliquid perps (WIN_THRESHOLD_PCT hl: 5), made side aware
 *   (Glint's peak tracker only looked at the highest price, also for shorts).
 */
import type { Direction } from './score.js';

export const HOUR_MS = 3_600_000;
export const HIT_PCT = 5;
export const HORIZONS_H = [1, 4, 24] as const;
export const WINDOW_H = 24;

export interface Candle {
  /** Open time, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Base volume. */
  v?: number;
  /** Trade count. */
  n?: number;
}

export interface Outcome {
  price1h: number | null;
  price4h: number | null;
  price24h: number | null;
  move1hPct: number | null;
  move4hPct: number | null;
  move24hPct: number | null;
  /** Best move in the call's favour so far (within 24 h), in %. Null before any candle. */
  maxFavPct: number | null;
  /** Worst move against the call so far (within 24 h), in % (a negative number or 0). */
  maxAdvPct: number | null;
  /** true: reached HIT_PCT in favour within 24 h; false: 24 h over without; null: still running. */
  hit: boolean | null;
  /** The 24 h window is over and the +24 h price is known. */
  done: boolean;
}

const sideSign = (d: Direction): 1 | -1 => (d === 'long' ? 1 : -1);

/** The move from entry to price in the call's favour, in %. */
export function signedMovePct(direction: Direction, entry: number, price: number): number {
  return (sideSign(direction) * (price - entry) * 100) / entry;
}

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * The close of the candle that ends exactly at `at` (interval `intervalMs`),
 * or null when that candle is not in the list (not closed yet, or missing).
 */
export function closeAt(candles: Candle[], at: number, intervalMs: number): number | null {
  const c = candles.find((x) => x.t + intervalMs === at);
  return c && Number.isFinite(c.c) && c.c > 0 ? c.c : null;
}

/**
 * The outcome of a call made at `entryAt` (ms) at `entry`, from candles of
 * `intervalMs` (sorted or not), as known at `nowMs`. The +N h price uses the
 * candle that ends at entryAt + N h; when the call is not on a candle edge, the
 * first candle edge after it is used.
 */
export function outcomeOf(
  direction: Direction,
  entry: number,
  entryAt: number,
  candles: Candle[],
  intervalMs: number,
  nowMs: number,
): Outcome {
  const start = Math.ceil(entryAt / intervalMs) * intervalMs;
  const end = start + WINDOW_H * HOUR_MS;
  const inWindow = candles.filter((c) => c.t >= start && c.t + intervalMs <= end && c.t + intervalMs <= nowMs);
  const at = (h: number): number | null => closeAt(inWindow, start + h * HOUR_MS, intervalMs);
  const p1 = at(1);
  const p4 = at(4);
  const p24 = at(24);
  let fav: number | null = null;
  let adv: number | null = null;
  for (const c of inWindow) {
    if (!(c.h > 0) || !(c.l > 0)) continue;
    const best = direction === 'long' ? c.h : c.l;
    const worst = direction === 'long' ? c.l : c.h;
    const f = signedMovePct(direction, entry, best);
    const a = Math.min(0, signedMovePct(direction, entry, worst));
    fav = fav === null ? f : Math.max(fav, f);
    adv = adv === null ? a : Math.min(adv, a);
  }
  const done = p24 !== null;
  const reached = fav !== null && fav >= HIT_PCT;
  return {
    price1h: p1,
    price4h: p4,
    price24h: p24,
    move1hPct: p1 === null ? null : round(signedMovePct(direction, entry, p1)),
    move4hPct: p4 === null ? null : round(signedMovePct(direction, entry, p4)),
    move24hPct: p24 === null ? null : round(signedMovePct(direction, entry, p24)),
    maxFavPct: fav === null ? null : round(fav),
    maxAdvPct: adv === null ? null : round(adv),
    hit: reached ? true : done ? false : null,
    done,
  };
}
