/**
 * Backtest of the perps score on real Hyperliquid history (pure: the caller
 * loads the candles and funding, scripts/perps-backtest.ts fetches them).
 *
 * At every hour close, like the live service:
 * - the universe is the topN coins by notional volume over the last 24 h
 *   (Glint subscribed its trade stream to the top 30 by 24 h volume, so every
 *   other coin failed its 50 trades gate);
 * - each coin is scored with scorePerps() from the closed hourly candles and
 *   the funding of the last 24 h, entry = the close of that hour;
 * - a call is a score at or above the threshold with a direction.
 * Two counts are reported: every qualifying hour (overlapping, about how
 * Glint counted) and the calls that pass the per coin cooldown and the global
 * caps (what would be posted). Open interest has no history, so the score
 * never used it (Glint did not either).
 *
 * Baseline: the same coins and hours, every gated (scored) coin hour, taken in
 * the direction the score gave. A band "has an edge" only when its average
 * 24 h move beats that baseline and its own average 24 h move and paper result
 * are above zero. The hit rate (+5 % in favour within 24 h, Glint's rule) is
 * reported but not used for the edge: it rises with volatility alone (a high
 * score means a big 24 h move, so both the best and the worst move are larger).
 */
import { HIT_PCT, HOUR_MS, outcomeOf, type Candle, type Outcome } from './outcome.js';
import { simulatePaper, type FundingPoint, type PaperResult, type PaperRules } from './paper.js';
import { scoreBand, scorePerps, type Direction, type PerpsScore } from './score.js';

export interface BacktestInput {
  candles: Record<string, Candle[]>;
  funding: Record<string, FundingPoint[]>;
  topN: number;
  threshold: number;
  cooldownHours: number;
  maxPerHour: number;
  maxPerDay: number;
  paper: PaperRules;
}

export interface BtCall {
  coin: string;
  at: number;
  direction: Direction;
  entry: number;
  score: PerpsScore;
  band: string;
  outcome: Outcome;
  paper: PaperResult;
  /** Passed the cooldown and caps (would have been posted). */
  posted: boolean;
}

export interface BtStats {
  n: number;
  hits: number;
  hitRatePct: number | null;
  avg24hPct: number | null;
  median24hPct: number | null;
  up24hPct: number | null;
  avgFavPct: number | null;
  avgAdvPct: number | null;
  paperClosed: number;
  paperWins: number;
  paperAvgRoePct: number | null;
  paperSumUsd: number | null;
}

export interface BtResult {
  from: number;
  to: number;
  coins: number;
  calls: BtCall[];
  baseline: Record<Direction, BtStats>;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

export function stats(rows: Array<{ outcome: Outcome; paper?: PaperResult }>): BtStats {
  const done = rows.filter((r) => r.outcome.done);
  const m24 = done.map((r) => r.outcome.move24hPct!).sort((a, b) => a - b);
  const avg = (a: number[]): number | null => (a.length ? r2(a.reduce((x, y) => x + y, 0) / a.length) : null);
  const closed = rows.filter((r) => r.paper?.closed);
  return {
    n: done.length,
    hits: done.filter((r) => r.outcome.hit).length,
    hitRatePct: done.length ? r2((done.filter((r) => r.outcome.hit).length / done.length) * 100) : null,
    avg24hPct: avg(m24),
    median24hPct: m24.length ? m24[Math.floor(m24.length / 2)]! : null,
    up24hPct: done.length ? r2((m24.filter((x) => x > 0).length / done.length) * 100) : null,
    avgFavPct: avg(done.map((r) => r.outcome.maxFavPct ?? 0)),
    avgAdvPct: avg(done.map((r) => r.outcome.maxAdvPct ?? 0)),
    paperClosed: closed.length,
    paperWins: closed.filter((r) => (r.paper!.pnlUsd ?? 0) > 0).length,
    paperAvgRoePct: avg(closed.map((r) => r.paper!.roePct!)),
    paperSumUsd: closed.length ? r2(closed.reduce((s, r) => s + r.paper!.pnlUsd!, 0)) : null,
  };
}

/** Funding points of a coin in (from, to], rates only. */
function fundingIn(f: FundingPoint[], from: number, to: number): number[] {
  return f.filter((x) => x.time > from && x.time <= to).map((x) => x.rate);
}

export function runBacktest(input: BacktestInput): BtResult {
  const coins = Object.keys(input.candles);
  const byT: Record<string, Map<number, Candle>> = {};
  let first = Infinity;
  let last = -Infinity;
  for (const coin of coins) {
    const m = new Map<number, Candle>();
    for (const c of input.candles[coin]!) m.set(c.t, c);
    byT[coin] = m;
    for (const c of input.candles[coin]!) {
      first = Math.min(first, c.t);
      last = Math.max(last, c.t);
    }
  }
  const nowMs = last + HOUR_MS;
  const calls: BtCall[] = [];
  const baseRows: Record<Direction, Array<{ outcome: Outcome }>> = { long: [], short: [] };
  const lastPosted = new Map<string, number>();
  const postedAt: number[] = [];

  // First hour close with a full 24 h of candles behind it.
  for (let close = first + 25 * HOUR_MS; close <= last + HOUR_MS; close += HOUR_MS) {
    // Universe: top N by notional volume over the 24 closed hours.
    const vols: Array<{ coin: string; vol: number }> = [];
    for (const coin of coins) {
      let vol = 0;
      let full = true;
      for (let k = 1; k <= 24; k++) {
        const c = byT[coin]!.get(close - k * HOUR_MS);
        if (!c) {
          full = false;
          break;
        }
        vol += (c.v ?? 0) * c.c;
      }
      if (full) vols.push({ coin, vol });
    }
    vols.sort((a, b) => b.vol - a.vol);
    const hourCalls: BtCall[] = [];
    for (const { coin } of vols.slice(0, input.topN)) {
      const m = byT[coin]!;
      const h1 = m.get(close - HOUR_MS)!;
      let t24 = 0;
      for (let k = 1; k <= 24; k++) t24 += m.get(close - k * HOUR_MS)!.n ?? 0;
      const prev = m.get(close - 25 * HOUR_MS);
      if (!prev) continue;
      const r = scorePerps({
        trades1h: h1.n ?? NaN,
        trades24h: t24,
        funding24h: fundingIn(input.funding[coin] ?? [], close - 24 * HOUR_MS, close),
        price: h1.c,
        price24hAgo: prev.c,
      });
      if (!r.ok || !r.score.direction) continue;
      const after = input.candles[coin]!.filter((c) => c.t >= close && c.t < close + 26 * HOUR_MS);
      const outcome = outcomeOf(r.score.direction, h1.c, close, after, HOUR_MS, nowMs);
      baseRows[r.score.direction].push({ outcome });
      if (r.score.total < input.threshold) continue;
      const paper = simulatePaper(r.score.direction, h1.c, close, after, HOUR_MS, input.funding[coin] ?? [], input.paper, nowMs);
      hourCalls.push({ coin, at: close, direction: r.score.direction, entry: h1.c, score: r.score, band: scoreBand(r.score.total), outcome, paper, posted: false });
    }
    // Highest score first within an hour, then cooldown and caps.
    hourCalls.sort((a, b) => b.score.total - a.score.total);
    for (const c of hourCalls) {
      const lp = lastPosted.get(c.coin);
      const inHour = postedAt.filter((t) => t > close - HOUR_MS).length;
      const inDay = postedAt.filter((t) => t > close - 24 * HOUR_MS).length;
      if ((lp === undefined || close - lp >= input.cooldownHours * HOUR_MS) && inHour < input.maxPerHour && inDay < input.maxPerDay) {
        c.posted = true;
        lastPosted.set(c.coin, close);
        postedAt.push(close);
      }
      calls.push(c);
    }
  }
  return { from: first, to: last + HOUR_MS, coins: coins.length, calls, baseline: { long: stats(baseRows.long), short: stats(baseRows.short) } };
}

/** Whether a group of calls shows an edge against the baseline of its direction. */
export function hasEdge(s: BtStats, base: BtStats, minN = 30): boolean {
  return (
    s.n >= minN &&
    s.avg24hPct !== null &&
    s.avg24hPct > 0 &&
    s.paperAvgRoePct !== null &&
    s.paperAvgRoePct > 0 &&
    base.avg24hPct !== null &&
    s.avg24hPct > base.avg24hPct
  );
}

export { HIT_PCT };
