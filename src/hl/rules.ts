/**
 * Hyperliquid watcher rules: thresholds, score weights and pacing. Signals
 * only: nothing here is ever read by the trading agent, which only knows
 * Montra on Elysium (src/agent reads the `signals` table, never `hl_signals`).
 *
 * Conservative on purpose: a token passes only when every required check is
 * verified. Unknown stays unknown (a skip), never a pass.
 */
export const HL_RULES = {
  /** HyperEVM: USD liquidity of the token's deepest pool (DexScreener, else GeckoTerminal). */
  minLiquidityUsd: 10_000,
  /** HyperCore spot: USD of bids within bookDepthPct below the mid price (what a seller can hit). */
  minBidDepthUsd: 5_000,
  bookDepthPct: 2,
  /** 24 h volume in USD and the number of trades behind it (a big volume from a handful of trades is not volume). */
  minVolume24hUsd: 5_000,
  minTrades24h: 30,
  /** 24 h volume over 24 h trades above this many USD a trade looks like wash trading (a few huge trades). */
  maxAvgTradeUsd: 25_000,
  /** Holders (GeckoTerminal token info, HyperEVM; HyperCore when GeckoTerminal has it). */
  minHolders: 50,
  /** Top 10 holders' share (GeckoTerminal) must stay below this. */
  maxTop10Pct: 50,
  /** HyperCore genesis: the largest genesis balance (the Hyperliquidity address left out) as a share of max supply. */
  maxGenesisWalletPct: 50,
  /** Younger than this: rescanned, never a pass yet (the numbers have not settled). */
  minAgeSec: 10 * 60,
  /** Older than this when first seen: not new, stored as 'old' and never scanned or shown. */
  maxNewAgeSec: 24 * 3600,
  /** Pending failures turn into refusals this long after launch; unknowns stay skip. */
  rescanWindowSec: 2 * 3600,
  /** A skip inside the window is rescanned this often. */
  rescanEverySec: 300,
  /** GeckoTerminal token info (links, holders) is refetched at most this often while a token is rescanned. */
  infoRefreshSec: 20 * 60,
  /** Builder retries after a transient failure. */
  builderRetryEverySec: 600,
  builderMaxAttempts: 6,
  /** Loop pacing: one GeckoTerminal new_pools call per tick keeps far below its free limit. */
  loopMs: 75_000,
  /** HyperCore spot metadata (one info call) every this many seconds. */
  coreEverySec: 150,
  /** DexScreener profiles and boosts (two calls) every this many seconds. */
  dexProfilesEverySec: 150,
  /** At most this many scans and GeckoTerminal info calls per tick. */
  maxScansPerTick: 12,
  maxInfoCallsPerTick: 3,
  maxBuildersPerTick: 3,
  /** HyperEVM RPC discovery: blocks per eth_getLogs call (about 1 s blocks), how far back the first run and a catch-up go. */
  evmBlocksPerCall: 500,
  evmFirstRunBlocks: 300,
  evmMaxCatchUpBlocks: 3_000,
  /** HyperCore tokens checked with tokenDetails on the very first run (the newest indexes only). */
  coreFirstRunTokens: 6,
} as const;

/** Score weights (sum 100). The score is the share of the weights of the checks that apply. */
export const HL_WEIGHTS = {
  liquidity: 25,
  volume: 15,
  holders: 15,
  concentration: 20,
  age: 5,
  links: 10,
  name: 10,
  honeypot: 0,
} as const;

/**
 * Tickers a new token must not copy: the chain's own assets and the large
 * caps. A new token with one of these tickers is a copycat by definition
 * (the real ones are not new).
 */
export const RESERVED_TICKERS: ReadonlySet<string> = new Set([
  'hype', 'whype', 'khype', 'sthype', 'lhype', 'purr', 'hfun', 'usdc', 'usdt', 'usdt0', 'usd0', 'usdh', 'usde', 'usdhl', 'feusd',
  'btc', 'ubtc', 'wbtc', 'eth', 'ueth', 'weth', 'sol', 'usol', 'fartcoin', 'ufart', 'bnb', 'xrp', 'doge', 'pump', 'trump',
  'kntq', 'hyperliquid', 'escope', 'elyscope', 'montra',
]);

export const HL_CHAINS = ['hyperevm', 'hypercore'] as const;
export type HlChain = (typeof HL_CHAINS)[number];

/** How a chain is named on posts and on the site. */
export const HL_CHAIN_LABEL: Record<HlChain, string> = {
  hyperevm: 'Hyperliquid (HyperEVM)',
  hypercore: 'Hyperliquid (HyperCore spot)',
};
