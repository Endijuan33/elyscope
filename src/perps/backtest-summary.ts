/**
 * The result of `pnpm perps-backtest` (run 2026-12-08 on real Hyperliquid
 * history: hourly candles and funding of the 50 largest perps, the top 30 by
 * volume each hour), shown on the website next to the live record. Rerun the
 * script and update these numbers by hand; nothing here is computed live.
 *
 * "Hit": the price moved 5 % in the call's favour within 24 h (Glint's rule).
 * "24 h move": the average move after 24 h in the call's favour.
 * "Result": the average result of a $10 margin, 3x position with the chosen
 * stop and take profit (5 % / 10 %, 48 h), fees and funding included, on the
 * calls after the cooldown and caps.
 */
export const BACKTEST = {
  from: '2026-05-13',
  to: '2026-12-08',
  hours: 5001,
  coins: 50,
  baseline: {
    long: { n: 65519, hitRatePct: 28.45, avg24hPct: -0.05 },
    short: { n: 72419, hitRatePct: 29.18, avg24hPct: 0.07 },
  },
  bands: [
    { side: 'long', band: '50-59', n: 155, hits: 91, avg24hPct: 2.04, edge: true, posted: true, traded: true },
    { side: 'long', band: '60-69', n: 19, hits: 12, avg24hPct: 1.41, edge: false, posted: false, traded: false },
    { side: 'short', band: '50-59', n: 410, hits: 121, avg24hPct: 0.56, edge: false, posted: false, traded: false },
    { side: 'short', band: '60-69', n: 588, hits: 182, avg24hPct: 0.28, edge: true, posted: true, traded: false },
    { side: 'short', band: '70-79', n: 306, hits: 106, avg24hPct: 0.57, edge: false, posted: false, traded: false },
    { side: 'short', band: '80+', n: 132, hits: 59, avg24hPct: 0.45, edge: false, posted: false, traded: false },
  ],
  /** Stop and take profit picked on the first half (13 May to 25 Aug), checked on the second half. */
  rules: { stopLossPct: 5, takeProfitPct: 10, maxHoldHours: 48 },
  results: [
    { side: 'long', band: '50-59', firstHalf: { n: 81, avgRoePct: 7.82, sePct: 2.28 }, secondHalf: { n: 72, avgRoePct: 4.28, sePct: 2.46 } },
    { side: 'short', band: '60-69', firstHalf: { n: 308, avgRoePct: 0.56, sePct: 0.87 }, secondHalf: { n: 280, avgRoePct: 1.53, sePct: 1.05 } },
  ],
} as const;
