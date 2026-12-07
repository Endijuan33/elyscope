/**
 * DexScreener links for Montra pools. Pure: no config, no I/O, so the posts
 * and the public web code can both use it.
 *
 * DexScreener lists Elysium under the chain slug `elysium` (dexId `uniswap`),
 * and a Montra pool's pair address there is its Uniswap v4 pool id (bytes32).
 * Example, KORILA: https://dexscreener.com/elysium/0xcb056903ccfd8d750c0ee5dd8b330c5507a11aa6535e7f79a7ed4fd911e96728
 * The URL is only built, never fetched. Anything that is not a well-formed
 * pool id gets no link: never a guessed one.
 */

const DEXSCREENER_ELYSIUM = 'https://dexscreener.com/elysium';
const POOL_ID = /^0x[0-9a-f]{64}$/;
const ZERO_POOL_ID = `0x${'0'.repeat(64)}`;

/** A Uniswap v4 pool id as 0x plus 64 lowercase hex digits. Null for anything else, and for the zero id. */
export function safePoolId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const id = v.toLowerCase();
  return POOL_ID.test(id) && id !== ZERO_POOL_ID ? id : null;
}

/** The pool's DexScreener page, or null when the pool id is not known. */
export function dexscreenerPoolUrl(poolId: unknown): string | null {
  const id = safePoolId(poolId);
  return id === null ? null : `${DEXSCREENER_ELYSIUM}/${id}`;
}
