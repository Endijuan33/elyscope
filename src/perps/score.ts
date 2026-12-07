/**
 * Hyperliquid perps score, ported from Glint (apps/engine/src/scoring-hl.ts).
 * Pure: the caller gathers the inputs (hourly candles and funding history from
 * the public info API), this file only does the math, so the live service and
 * the backtest (scripts/perps-backtest.ts) score with exactly the same code.
 *
 * Glint's rules, kept as they were:
 * - gate: at least 50 trades in the last hour, else no score (low volume);
 * - momentum (0 to 50): trades in the last hour against the 24 h hourly
 *   average (ratio score, up to 30) plus the absolute trade count (up to 30);
 * - whale_flow (0 to 50): funding sign flips over 24 h (8 points each, up to
 *   20) plus the size of the 24 h price move (15 % or more gives the full 30);
 * - direction: the 24 h move decides (above +0.3 % long, below -0.3 % short);
 *   when the move is flat the current funding breaks the tie (negative funding,
 *   shorts pay longs: long; positive: short); still flat: no direction;
 * - Glint's backtest handicap: a long scores x0.7, a short x1.1 (capped at 50 per part);
 * - Glint posted a call at a total of 50 or more (HL_SIGNAL_THRESHOLD).
 *
 * What changed from Glint, on purpose:
 * - Trade counts come from the hourly candles' trade count (field n), not from
 *   counting a websocket stream into a database, so live and backtest read the
 *   same numbers and a restart never leaves a hole in the 24 h baseline.
 * - Glint read a missing input as 0 (no funding row: funding 0; no previous
 *   price: move 0). Here a missing input means no score: unknown is never zero.
 */

export const MIN_TRADES_1H = 50;
/** Glint's HL_SIGNAL_THRESHOLD. */
export const GLINT_THRESHOLD = 50;
const FLAT_MOVE = 0.003;
const FLAT_FUNDING = 0.00005;

export type Direction = 'long' | 'short';

export interface ScoreInput {
  /** Trades in the last closed hour. */
  trades1h: number;
  /** Trades in the last 24 closed hours, the last hour included (as in Glint). */
  trades24h: number;
  /** Hourly funding rates of the last 24 h, oldest first (decimal per hour, e.g. 0.0000125). */
  funding24h: number[];
  /** Price now (mark, or the close of the hour in the backtest). */
  price: number;
  /** Price 24 h ago. */
  price24hAgo: number;
}

export interface PerpsScore {
  momentum: number;
  whaleFlow: number;
  total: number;
  direction: Direction | null;
  raw: {
    trades1h: number;
    trades24h: number;
    baseline: number;
    ratio: number;
    flips24h: number;
    currentFunding: number;
    movePct24h: number;
    momentumBefore: number;
    whaleFlowBefore: number;
  };
}

export type ScoreResult = { ok: true; score: PerpsScore } | { ok: false; reason: string };

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Funding sign changes in a series (zero rates are skipped, as in Glint). */
export function fundingFlips(rates: number[]): number {
  let flips = 0;
  let prevSign = 0;
  for (const f of rates) {
    const sign = Math.sign(f);
    if (sign !== 0 && prevSign !== 0 && sign !== prevSign) flips++;
    if (sign !== 0) prevSign = sign;
  }
  return flips;
}

export function scorePerps(i: ScoreInput): ScoreResult {
  if (!finite(i.trades1h) || !finite(i.trades24h)) return { ok: false, reason: 'trade count unknown' };
  if (i.trades1h < MIN_TRADES_1H) return { ok: false, reason: `low volume: ${i.trades1h} trades in the last hour` };
  if (!finite(i.price) || i.price <= 0 || !finite(i.price24hAgo) || i.price24hAgo <= 0) return { ok: false, reason: 'price unknown' };
  if (!Array.isArray(i.funding24h) || i.funding24h.length === 0 || !i.funding24h.every(finite)) {
    return { ok: false, reason: 'funding unknown' };
  }

  const t1 = i.trades1h;
  const baseline = i.trades24h / 24 || 1;
  const ratio = t1 / baseline;
  const ratioScore = Math.min(30, Math.max(0, Math.log(ratio) / Math.log(4)) * 15);
  const volumeScore = Math.min(30, Math.log2(1 + t1) * 5);
  const momentum = Math.min(50, Math.round(ratioScore + volumeScore));

  const flips = fundingFlips(i.funding24h);
  const currentFunding = i.funding24h[i.funding24h.length - 1]!;
  const pctMove = (i.price - i.price24hAgo) / i.price24hAgo;
  const moveScore = Math.min(30, Math.abs(pctMove) * 200);
  const flipScore = Math.min(20, flips * 8);
  const whaleFlow = Math.min(50, Math.round(flipScore + moveScore));

  let direction: Direction | null = null;
  if (pctMove > FLAT_MOVE) direction = 'long';
  else if (pctMove < -FLAT_MOVE) direction = 'short';
  else if (currentFunding < -FLAT_FUNDING) direction = 'long';
  else if (currentFunding > FLAT_FUNDING) direction = 'short';

  let m = momentum;
  let w = whaleFlow;
  if (direction === 'long') {
    m = Math.round(momentum * 0.7);
    w = Math.round(whaleFlow * 0.7);
  } else if (direction === 'short') {
    m = Math.min(50, Math.round(momentum * 1.1));
    w = Math.min(50, Math.round(whaleFlow * 1.1));
  }

  return {
    ok: true,
    score: {
      momentum: m,
      whaleFlow: w,
      total: m + w,
      direction,
      raw: {
        trades1h: t1,
        trades24h: i.trades24h,
        baseline: Number(baseline.toFixed(2)),
        ratio: Number(ratio.toFixed(2)),
        flips24h: flips,
        currentFunding,
        movePct24h: Number((pctMove * 100).toFixed(2)),
        momentumBefore: momentum,
        whaleFlowBefore: whaleFlow,
      },
    },
  };
}

/** The score band a total falls in (for the backtest table and the gate in config/perps.json). */
export function scoreBand(total: number): string {
  if (total >= 80) return '80+';
  if (total >= 70) return '70-79';
  if (total >= 60) return '60-69';
  if (total >= 50) return '50-59';
  return 'below 50';
}
