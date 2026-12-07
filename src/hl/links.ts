/**
 * Links and refs of a Hyperliquid token. Pure, no imports of the posting
 * clients: the web server uses these too.
 */
import type { HlChain } from './rules.js';
import type { HlRow } from './store.js';
import type { HlMarket } from './types.js';

/** The DexScreener page of the token: the stored pair page, else the token page on its chain. */
export function hlDexscreenerUrl(chain: HlChain, address: string, market: HlMarket | null): string | null {
  const stored = market?.dexscreenerUrl;
  if (stored && /^https:\/\/dexscreener\.com\/(hyperevm|hyperliquid)\/0x[0-9a-f]{32,64}$/.test(stored)) return stored;
  const a = address.toLowerCase();
  if (chain === 'hyperevm') return /^0x[0-9a-f]{40}$/.test(a) ? `https://dexscreener.com/hyperevm/${a}` : null;
  const pair = market?.pair?.toLowerCase() ?? '';
  return /^0x[0-9a-f]{32}$/.test(pair) ? `https://dexscreener.com/hyperliquid/${pair}` : null;
}

/** The ref of the signal post (posts.ref): never a bare address, so never a Montra token. */
export const hlPostRef = (row: Pick<HlRow, 'chain' | 'address'>): string => `hl:${row.chain}:${row.address.toLowerCase()}`;
