import { describe, expect, it } from 'vitest';
import { dexscreenerPoolUrl, safePoolId } from '../../src/montra/dexscreener.js';

/** KORILA (token 0x7e7384e8c7e622e0bbf5813c399ffa4adb22dc44): its Montra pool id is its DexScreener pair address. */
const KORILA_TOKEN = '0x7e7384e8c7e622e0bbf5813c399ffa4adb22dc44';
const KORILA_POOL = '0xcb056903ccfd8d750c0ee5dd8b330c5507a11aa6535e7f79a7ed4fd911e96728';

describe('dexscreenerPoolUrl', () => {
  it('builds the elysium pair page from the Montra pool id', () => {
    expect(dexscreenerPoolUrl(KORILA_POOL)).toBe(
      'https://dexscreener.com/elysium/0xcb056903ccfd8d750c0ee5dd8b330c5507a11aa6535e7f79a7ed4fd911e96728',
    );
  });

  it('lowercases the pool id', () => {
    const mixed = `0x${KORILA_POOL.slice(2).toUpperCase()}`;
    expect(safePoolId(mixed)).toBe(KORILA_POOL);
    expect(dexscreenerPoolUrl(mixed)).toBe(`https://dexscreener.com/elysium/${KORILA_POOL}`);
  });

  it('gives no link for anything that is not a pool id: never a guessed one', () => {
    const bad: unknown[] = [
      null,
      undefined,
      '',
      42,
      {},
      KORILA_TOKEN, // a token address is not a pool
      KORILA_POOL.slice(0, -1),
      `${KORILA_POOL}0`,
      KORILA_POOL.slice(2),
      ` ${KORILA_POOL}`,
      `0x${'g'.repeat(64)}`,
      `0x${'0'.repeat(64)}`, // the zero id is "not set", never a pool
      `${KORILA_POOL}"><script>alert(1)</script>`,
    ];
    for (const v of bad) {
      expect(safePoolId(v), String(v)).toBeNull();
      expect(dexscreenerPoolUrl(v), String(v)).toBeNull();
    }
  });
});
