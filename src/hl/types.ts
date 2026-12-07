/**
 * Shapes shared by the Hyperliquid watcher (src/hl). Every number that is not
 * known is null, never 0.
 */
import type { HlChain } from './rules.js';

export type { HlChain } from './rules.js';

/** The project's published links (from GeckoTerminal token info and DexScreener). */
export interface HlLinks {
  website: string | null;
  twitter: string | null;
  telegram: string | null;
  discord: string | null;
  /** Every other link seen (docs, a second website, GitHub, ...). */
  others: string[];
  description: string | null;
}

export const EMPTY_LINKS: HlLinks = { website: null, twitter: null, telegram: null, discord: null, others: [], description: null };

/** Market numbers at one moment. */
export interface HlMarket {
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  volume1hUsd: number | null;
  trades24h: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  priceUsd: number | null;
  /** HyperCore only: USD of bids within HL_RULES.bookDepthPct below the mid. */
  bidDepthUsd: number | null;
  /** The pair the numbers came from (pool or pair address, HyperCore pair id). */
  pair: string | null;
  /** DexScreener page of that pair, when DexScreener lists it. */
  dexscreenerUrl: string | null;
}

export const EMPTY_MARKET: HlMarket = {
  liquidityUsd: null,
  volume24hUsd: null,
  volume1hUsd: null,
  trades24h: null,
  marketCapUsd: null,
  fdvUsd: null,
  priceUsd: null,
  bidDepthUsd: null,
  pair: null,
  dexscreenerUrl: null,
};

/** A token one of the discovery sources reported as new. */
export interface HlCandidate {
  chain: HlChain;
  /** Lowercase: the ERC-20 address on HyperEVM, the token id (0x + 32 hex) on HyperCore. */
  address: string;
  name: string | null;
  symbol: string | null;
  /** Unix seconds: when its first pool was created (HyperEVM) or the token was deployed (HyperCore). */
  createdAt: number | null;
  source: 'hyperevm_rpc' | 'geckoterminal' | 'dexscreener' | 'hl_info';
  /** HyperEVM pool address, HyperCore spot pair name ("@1199"). */
  pool: string | null;
  dex: string | null;
  market: HlMarket | null;
  links: HlLinks | null;
}

/** GeckoTerminal token info, the part the checks use. */
export interface HlTokenInfo {
  links: HlLinks;
  holders: number | null;
  top10Pct: number | null;
  /** GeckoTerminal's own honeypot flag: true, false or null ("unknown"). */
  honeypot: boolean | null;
}

/** HyperCore tokenDetails, the part the checks use. */
export interface CoreDetails {
  deployTime: number | null;
  deployer: string | null;
  maxSupply: number | null;
  circulatingSupply: number | null;
  /** Largest genesis balance as a % of max supply (the Hyperliquidity address left out). */
  topGenesisPct: number | null;
  topGenesisWallet: string | null;
}
