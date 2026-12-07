/**
 * Copy trading tuning that is NOT a risk limit. The switch, the size and the
 * copy rules live in config/risk.json (copyTrade); every buy limit stays in
 * sendTx(). These values only shape how smart wallets are found and watched.
 */
export const COPY_PARAMS = {
  /** Discovery reads this much trade history. */
  lookbackSec: 7 * 86_400,
  /** A new ranking every hour. */
  refreshEverySec: 3_600,
  /** The copy watcher polls the followed wallets this often. */
  watchEveryMs: 20_000,
  /** Parallel Montra API reads (the public API is shared: stay polite). */
  concurrency: 4,
  /**
   * At most this many Montra API reads a second from copy trading. The API allows
   * 600 a minute per client (x-ratelimit-limit, 2026-12-07) and the scanner on the
   * same server needs most of it: copy trading keeps to 3 a second.
   */
  maxRequestsPerSec: 3,

  // --- the token universe (Montra API, HYPE-quoted launches)
  /** Board orders read for the universe; the API serves at most 24 pages of 100 per order. */
  universeSorts: ['volume', 'holders', 'trending', 'mcap', 'new'] as const,
  universePages: 24,
  /** Tokens with fewer trades than this are left out (nothing to learn from them). */
  minTokenSwaps: 10,
  /** At most this many trades are cached per token and run (the busiest tokens have about 46k a week). */
  maxTradesPerToken: 60_000,
  /** Cached trades older than this are pruned. */
  keepSec: 11 * 86_400,

  // --- who is a smart wallet
  /** Distinct tokens traded in the lookback. */
  minTokens: 5,
  /** Closed round trips (bought, then sold down to dust). */
  minClosedTrips: 3,
  /** Realized PnL must be above this (HYPE). */
  minPnlHype: 0,
  /** A position left with at most this share (bps) of its peak tokens is closed. */
  dustBps: 100,
  /** The "early entry that did 3x" multiple: the pool price later reached this times the wallet's entry. */
  x3Multiple: 3,
  /** A buy at most this many blocks after the launch block is a launch-block (sniper or bundle) buy. */
  sniperBlocks: 1,
  /** Excluded: launch-block buys in at least this many tokens... */
  sniperMinTokens: 3,
  /** ...or in at least this share of the tokens it traded (with 2 or more). */
  sniperMaxShare: 0.25,
  /** Excluded as a bot: more trades a day than this, on average over the lookback. */
  maxTradesPerDay: 300,
  /** Score: the PnL part is full at this realized PnL (HYPE), log scaled. */
  pnlRefHype: 25,
  /** Score: the 3x part is full at this many 3x entries. */
  x3Ref: 5,
  /** Score: the breadth part is full at this many tokens. */
  tokensRef: 20,
  /** Candidates checked for being a token creator (API) and a contract (chain), best first. */
  verifyCandidates: 60,
  /** Version of the scoring method, stored with every ranking. */
  method: 'v1 2026-12-07',
} as const;
