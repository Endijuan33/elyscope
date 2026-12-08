/**
 * Phase 1 scan rules: thresholds, score weights and the rescan cadence.
 * Trade size and the liquidity impact limit come from config/risk.json
 * (maxTradeUsd, maxSellImpactPct); everything else the scanner decides is here.
 */
export const SCAN_RULES = {
  /** holders >= 20 (count from /holders, the pool and custody left out). */
  minHolders: 20,
  /** top 10 holders < 50% of circulating supply. */
  maxTop10Pct: 50,
  /** creator < 10% of circulating supply. */
  maxCreatorPct: 10,
  /**
   * Fail at >= 10% of supply bought in the launch block and the next 3 blocks.
   * Was 20% until 7 Dec 2026: over 10 days of Montra launches (212 passes),
   * passes with 10-20% bundled fell 50% within an hour about twice as often.
   */
  maxBundlePct: 10,
  bundleWindowBlocks: 3,
  /** Seconds after launch before an empty or short launch window is trusted as fully indexed. */
  bundleSettleSec: 120,
  /**
   * Launch wave (recorded, decides nothing): buys in the first minute, which
   * covers both anti-snipe windows Montra offers (10 s and 30 s) and the buyers
   * who wait for them to end. Read once that minute and this margin are over.
   */
  waveWindowSec: 60,
  waveSettleSec: 30,
  /**
   * Trades fetched to decide the launch window: the token's trade count plus a
   * margin (the API layer pages back 200 at a time), at least one page, capped
   * lower for light scans so a wash-traded dud cannot cost many calls.
   */
  tradesMinLimit: 200,
  tradesMargin: 50,
  tradesMaxLimitLight: 1000,
  tradesMaxLimitFull: 5000,
  /**
   * Entry: the price at the pass at most 2x the launch (opening) price, so the
   * market cap is at most 2x what it was at launch. A Montra pool cannot trade
   * below its opening price, so a pass far above it has far more room to fall.
   * Owner decision 2026-12-08 (was 3x): over a 33-day replay of 563 passes, 32%
   * of passes up to 3x fell 50% within an hour, 0% of those up to 2x, with about
   * the same share reaching 3x (12% vs 10%). Pending: a token above it is
   * rescanned while young and passes once it is back under the line.
   */
  maxEntryMultiple: 2,
  /** Fee tiers of 5% (50,000 pips) and above are refused. */
  maxFeePips: 50_000,
  /** A round trip losing at least this many points beyond the fees fails the sell test. */
  sellTestFarLossPct: 25,
  /** A skip token is rescanned every 2 minutes while its API card is in the newest list (free)... */
  rescanEverySec: 120,
  /** ...and every 6 minutes once it needs its own API call. */
  rescanEveryUnlistedSec: 360,
  /**
   * Montra's indexer shows a launch a few seconds after its block. A first scan
   * before that only costs two API calls that answer "unknown token", so a
   * launch the newest list does not show yet waits this long for its first scan.
   */
  firstScanDelaySec: 20,
  /**
   * The newest list is read past its first page (100 cards) every this many
   * seconds, far enough back to cover the rescan window, so a rescan reads its
   * card from a handful of list calls instead of one detail call per token.
   */
  listDeepEverySec: 60,
  listMaxPages: 8,
  /** Rescans stop 1 hour after launch: pending failures become refusals, unknowns stay skip. */
  rescanWindowSec: 3600,
  /** Launches older than this when first seen are recorded but not scanned (not "new"). */
  maxScanAgeSec: 24 * 3600,
  /** Same rule in blocks for chain launches whose time is not known yet (about 24h at 0.1 s blocks). */
  maxScanAgeBlocks: 900_000,
  /** Watcher pacing. */
  loopMs: 5_000,
  /** Blocks per stored batch (the events layer chunks getLogs at 10k inside it). */
  maxBlocksPerBatch: 20_000,
  maxBatchesPerTick: 20,
  maxScansPerTick: 30,
  scanConcurrency: 4,
  /** Builder check retries after a transient failure (API down, rate limited, website unreachable). */
  builderRetryEverySec: 600,
  builderMaxAttempts: 6,
} as const;

/** Score weights (sum 100). hook and quote are gates only. */
export const CHECK_WEIGHTS = {
  hook: 0,
  quote: 0,
  feeTier: 5,
  holders: 10,
  top10: 15,
  creator: 10,
  bundles: 20,
  sellTest: 10,
  tax: 5,
  liquidity: 10,
  antiSnipe: 5,
  entry: 10,
} as const;

export const CURSOR_KEY = 'scan:last_block';
