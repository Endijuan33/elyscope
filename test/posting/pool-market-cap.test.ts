import { describe, expect, it } from 'vitest';
import { extractNumbers, marketCapFromPool, poolMarketCap } from '../../src/posting/signal-view.js';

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

describe('the market cap of a launch the API has not indexed yet', () => {
  it('is the pool price times the supply times USD per HYPE', () => {
    // NOFLOWERS' pool at its scan: 1.2515e-7 HYPE per token, 1e9 tokens, 58.5 USD per HYPE.
    const cap = marketCapFromPool(223968103662491973436412851836242n, true, 10n ** 27n, 58.5)!;
    expect(cap).toBeGreaterThan(7300);
    expect(cap).toBeLessThan(7330);
    // The opening price of a Montra pool (tick 169800): about 42.27 HYPE for the whole supply.
    const open = BigInt(Math.round(Math.sqrt(1 / 4.2271571e-8) * 2 ** 96));
    expect(marketCapFromPool(open, true, 10n ** 27n, 1)!).toBeCloseTo(42.27, 1);
  });

  it('is null without a usable input', () => {
    expect(marketCapFromPool(0n, true, 10n ** 27n, 58)).toBeNull();
    expect(marketCapFromPool(10n ** 30n, true, 0n, 58)).toBeNull();
    expect(marketCapFromPool(10n ** 30n, true, 10n ** 27n, 0)).toBeNull();
  });

  it('is what the feed shows as the market cap at scan for a card-less scan', () => {
    expect(extractNumbers(null, { mode: 'light', marketCapUsd: 2451.5, marketCapSource: 'pool', card: null, entry: { sqrtPriceX96: null } }).marketCapUsd).toBe(2451.5);
  });
});
