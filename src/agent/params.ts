/**
 * Agent tuning that is NOT a risk limit. Every risk limit lives in
 * config/risk.json and is enforced by sendTx() in src/sender.ts; these values
 * only shape how the agent proposes trades and how often it looks.
 */
export const AGENT_PARAMS = {
  /** Main loop period. */
  loopMs: 10_000,
  /** One status line per this many milliseconds. */
  statusEveryMs: 60_000,
  /**
   * A signal whose on-chain scan is older than this is re-checked before a buy:
   * pool facts (known hook, HYPE pair, fee tier, anti-snipe) and a sell quote
   * at the intended size.
   */
  signalFreshSec: 180,
  /** Signals scanned longer ago than this are no longer buy candidates. */
  signalMaxAgeSec: 6 * 3600,
  /** At most this many candidate signals per pass, newest first. */
  maxCandidates: 50,
  /**
   * Sizing stays this far under the USD cap (basis points), so a price refresh
   * between sizing and sending cannot push the trade over the cap after the
   * call was already posted.
   */
  sizeMarginBps: 100,
  /** A buy smaller than this (USD) is not worth its fees: skip it. */
  minTradeUsd: 1,
  /** Gas units kept free per future transaction (buy, approve, sell) on top of the reserve. */
  gasUnitsPerTx: 400_000n,
  /** Fee tiers at or above this are out of scope (pips, 1e6 = 100%; v1 skips 5% and above). */
  maxFeePips: 50_000,
  /** A token whose last evaluation did not end in a stable skip is re-evaluated at most this often. */
  reevaluateSec: 30,
  /** Router deadline for every swap. */
  deadlineSec: 300,
} as const;
