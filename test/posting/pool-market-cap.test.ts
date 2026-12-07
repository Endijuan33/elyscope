import { describe, expect, it } from 'vitest';
import { extractNumbers, poolMarketCap } from '../../src/posting/signal-view.js';

// The live HYLQ scan: the API card said 5293 USD (2.16x the launch) while the pool,
// and the last trade 2 s before, said 1.33x the launch.
const hylq = {
  card: { marketCapUsd: 5293.022832544732 },
  entry: {
    multiple: 1.3257,
    seedTickLower: -887200,
    seedTickUpper: 169800,
    quoteIsCurrency0: true,
    apiPrice: 9.11678465077118e-8,
    sqrtPriceX96: '334680038436222279204497194563369',
  },
};

describe('the market cap at scan time follows the pool price', () => {
  it('rescales the card market cap to the pool price', () => {
    const cap = poolMarketCap(hylq)!;
    // 1.3257x the opening price (4.2271571e-8 HYPE) at the card's USD per HYPE price.
    expect(cap / 5293.022832544732).toBeCloseTo(5.6044e-8 / 9.11678465077118e-8, 3);
    expect(cap).toBeGreaterThan(3200);
    expect(cap).toBeLessThan(3300);
    expect(extractNumbers(null, hylq).marketCapUsd).toBe(cap);
  });

  it('keeps the card market cap when the card and the pool agree', () => {
    const avelo = {
      card: { marketCapUsd: 6431.365164988518 },
      entry: { quoteIsCurrency0: true, apiPrice: 1.1103397065024e-7, sqrtPriceX96: '237767038438475672839689831669950' },
    };
    expect(poolMarketCap(avelo)! / 6431.365164988518).toBeCloseTo(1, 2);
  });

  it('falls back to the card market cap without a pool read', () => {
    const noPool = { card: { marketCapUsd: 4000 }, entry: { quoteIsCurrency0: true, apiPrice: 5e-8, sqrtPriceX96: null } };
    expect(poolMarketCap(noPool)).toBeNull();
    expect(extractNumbers(null, noPool).marketCapUsd).toBe(4000);
    expect(poolMarketCap({ card: { marketCapUsd: 4000 }, entry: { quoteIsCurrency0: true, apiPrice: null, sqrtPriceX96: '1' } })).toBeNull();
    expect(poolMarketCap(null)).toBeNull();
  });
});
