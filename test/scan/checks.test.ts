import { parseEther } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  checkAntiSnipe,
  checkBundles,
  checkCreator,
  checkEntry,
  checkFeeTier,
  checkHolders,
  checkHook,
  checkLiquidity,
  checkQuote,
  checkSellTest,
  checkTax,
  checkTop10,
  fmtPct,
  fmtX,
  launchMultiple,
  launchWave,
  type BundleInput,
  type EntryInput,
  type BundleValue,
  type RoundTripInput,
} from '../../src/scan/checks.js';
import { clean } from '../../src/scan/format.js';
import { SCAN_RULES } from '../../src/scan/rules.js';
import type { ApiTrade } from '../../src/montra/api.js';
import { loadTokenFixture, type FixtureName } from '../fixtures/scan/load.js';

const hypeIn = parseEther((10 / 62.6).toFixed(18));

function bundleInput(name: FixtureName, over: Partial<BundleInput> = {}): BundleInput {
  const f = loadTokenFixture(name);
  return {
    trades: f.trades,
    pageLimit: Math.max(200, (f.card.swaps ?? 0) + 50),
    totalSwaps: f.card.swaps,
    launchBlock: Number(f.launchEvent.blockNumber),
    launchTx: f.launchEvent.txHash,
    supply: BigInt(f.card.supply!),
    firstBuyOut: f.launchEvent.firstBuyOut,
    creator: f.card.creator,
    launchedAt: f.launchedAt,
    nowSec: f.capturedAt,
    prior: null,
    ...over,
  };
}

function roundTripInput(name: FixtureName, over: Partial<RoundTripInput> = {}): RoundTripInput {
  const f = loadTokenFixture(name);
  return {
    hypeIn,
    buy: f.buy,
    sell: f.sell,
    buyFeePips: f.pool.buyEffectiveTotalFeePips,
    sellFeePips: f.pool.effectiveTotalFeePips,
    antiSnipeActive: f.pool.antiSnipeActive,
    ...over,
  };
}

describe('holders, top10, creator (real /holders numbers)', () => {
  it('NIO passes all three: 39 holders, top10 18.7%, creator 1.6%', () => {
    const f = loadTokenFixture('NIO');
    expect(checkHolders(f.holders.count)).toMatchObject({ pass: true, reason: '39 holders' });
    expect(checkTop10(f.holders.top10Pct)).toMatchObject({ pass: true, reason: 'top10 19%' });
    expect(checkCreator(f.holders.creatorPct)).toMatchObject({ pass: true, reason: 'creator 1.6%' });
  });

  it('few holders is a pending failure (time can fix it), not a hard one', () => {
    const f = loadTokenFixture('SOCIETY');
    const c = checkHolders(f.holders.count);
    expect(c).toMatchObject({ pass: false, pending: true, value: 6, reason: '6 holders (< 20)' });
    expect(checkHolders(20).pass).toBe(true);
    expect(checkHolders(19).pass).toBe(false);
  });

  it('concentration fails hard at the limits', () => {
    expect(checkTop10(50)).toMatchObject({ pass: false, reason: 'top10 50% (>= 50%)' });
    expect(checkTop10(50).pending).toBeUndefined();
    expect(checkTop10(49.99).pass).toBe(true);
    expect(checkCreator(10)).toMatchObject({ pass: false, reason: 'creator 10% (>= 10%)' });
    expect(checkCreator(9.99).pass).toBe(true);
  });

  it('unknown is null, never 0 and never a pass', () => {
    for (const c of [checkHolders(null), checkTop10(null), checkCreator(null)]) {
      expect(c.pass).toBeNull();
      expect(c.value).toBeNull();
    }
  });

  it('quality grows with the margin', () => {
    expect(checkHolders(20).quality).toBe(0.5);
    expect(checkHolders(100).quality).toBe(1);
    expect(checkTop10(0).quality).toBe(1);
  });
});

describe('fee tier, quote, hook, tax', () => {
  it('refuses tiers of 5% and above (LENS 5%, FRESH 10%)', () => {
    expect(checkFeeTier(loadTokenFixture('LENS').card.totalFeePips)).toMatchObject({
      pass: false,
      reason: 'fee tier 5% (5% and above refused)',
    });
    expect(checkFeeTier(loadTokenFixture('FRESH').card.totalFeePips).pass).toBe(false);
    expect(checkFeeTier(49_999).pass).toBe(true);
    expect(checkFeeTier(10_000)).toMatchObject({ pass: true, reason: 'fee 1%', quality: 0.9 });
    expect(checkFeeTier(null).pass).toBeNull();
  });

  it('needs native HYPE as the quote (OBELISK is paired with MONTRA)', () => {
    const f = loadTokenFixture('OBELISK');
    expect(checkQuote(f.pool.quoteIsNative, f.card.quote!.symbol)).toMatchObject({ pass: false, reason: 'quote MONTRA, not HYPE' });
    expect(checkQuote(true, 'HYPE').pass).toBe(true);
    expect(checkQuote(null, null).pass).toBeNull();
  });

  it('accepts only a known hook', () => {
    expect(checkHook(true).pass).toBe(true);
    expect(checkHook(false)).toMatchObject({ pass: false, reason: 'pool hook is not a known Montra hook' });
    expect(checkHook(null).pass).toBeNull();
  });

  it('tax: the clone check must be ok', () => {
    expect(checkTax({ ok: true, reason: 'EIP-1167 clone', tokenMaster: '0x1' }).pass).toBe(true);
    expect(checkTax({ ok: false, reason: 'runtime code (900 bytes) is not the EIP-1167 clone', tokenMaster: '0x1' })).toMatchObject({
      pass: false,
      reason: 'token code is not the Montra clone: runtime code (900 bytes) is not the EIP-1167 clone',
    });
    expect(checkTax(null).pass).toBeNull();
  });
});

describe('bundles: share of supply bought in the launch block + 3 (real /trades)', () => {
  it('SOCIETY fails: 49.9% bought by 4 wallets, and lists them', () => {
    const c = checkBundles(bundleInput('SOCIETY'));
    expect(c.pass).toBe(false);
    expect(c.pending).toBeUndefined();
    const v = c.value!;
    expect(v.basis).toBe('trades');
    expect(v.sharePct).toBeCloseTo(49.89, 1);
    expect(v.wallets).toHaveLength(4);
    expect(v.wallets[0]!.address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(v.wallets.map((w) => w.pct).reduce((a, b) => a + b, 0)).toBeCloseTo(v.sharePct, 1);
    expect(c.reason).toBe('bundles 50% (4 wallets)');
  });

  it('CAT fails on the creator first buy alone (53.9%), even without trades', () => {
    const c = checkBundles(bundleInput('CAT', { trades: null }));
    expect(c).toMatchObject({ pass: false, reason: 'bundles 54% (creator first buy)' });
    expect(c.value!.basis).toBe('first_buy');
  });

  it('NIO passes: 9.4% in the window, 2 wallets', () => {
    const c = checkBundles(bundleInput('NIO'));
    expect(c.pass).toBe(true);
    expect(c.value!.sharePct).toBeCloseTo(9.41, 1);
    expect(c.reason).toBe('bundles 9.4% (2 wallets)');
  });

  it('HYPERS fails on the creator first buy alone: 10.5% at the 10% line', () => {
    expect(SCAN_RULES.maxBundlePct).toBe(10);
    const c = checkBundles(bundleInput('HYPERS', { pageLimit: 200 }));
    expect(c).toMatchObject({ pass: false, reason: 'bundles 10% (creator first buy)' });
    expect(c.value!.sharePct).toBeCloseTo(10.48, 1);
  });

  it('PHNX fails at 11% bundled by 4 wallets: it passed under the old 20% line', () => {
    const c = checkBundles(bundleInput('PHNX'));
    expect(c).toMatchObject({ pass: false, reason: 'bundles 11% (4 wallets)' });
    expect(c.value!.wallets).toHaveLength(4);
    expect(checkBundles(bundleInput('PHNX', { maxPct: 20 })).pass).toBe(true);
  });

  it('is unknown when the trades do not reach the launch block (HYPERS without its first buy, 200 of 793)', () => {
    const c = checkBundles(bundleInput('HYPERS', { pageLimit: 200, firstBuyOut: null }));
    expect(c.pass).toBeNull();
    expect(c.reason).toMatch(/do not reach the launch block/);
  });

  it('a short page is only trusted when no trade count says otherwise', () => {
    const f = loadTokenFixture('NIO');
    const half = f.trades.slice(0, 30);
    expect(checkBundles(bundleInput('NIO', { trades: half, totalSwaps: 60 })).pass).toBeNull();
    // the oldest row being the launch transaction proves the list reaches the launch
    expect(checkBundles(bundleInput('NIO', { trades: f.trades, totalSwaps: 999, pageLimit: 60 })).pass).toBe(true);
  });

  it('a full page that only matches a stale trade count is not proof of the launch (the card can lag the list)', () => {
    // HYPERS has 793 trades. A card that still says 200 asks for 200 and gets 200: nothing shows the launch was reached.
    const f = loadTokenFixture('HYPERS');
    const page = f.trades.slice(0, 200);
    const stale = checkBundles(bundleInput('HYPERS', { trades: page, totalSwaps: 200, pageLimit: 200, firstBuyOut: null }));
    expect(stale.pass).toBeNull();
    expect(stale.reason).toMatch(/do not reach the launch block/);
    // the same 200 rows as a short page (250 were asked for) are everything there is
    const short = checkBundles(bundleInput('HYPERS', { trades: page, totalSwaps: 200, pageLimit: 250, firstBuyOut: null }));
    expect(short.pass).not.toBeNull();
  });

  it('waits until the launch window is indexed (NEWBORN at 51 s), then passes at 0%', () => {
    const early = checkBundles(bundleInput('NEWBORN'));
    expect(early.pass).toBeNull();
    expect(early.reason).toBe('bundles pending: launch window not indexed yet');
    const f = loadTokenFixture('NEWBORN');
    const later = checkBundles(bundleInput('NEWBORN', { nowSec: f.launchedAt + SCAN_RULES.bundleSettleSec }));
    expect(later).toMatchObject({ pass: true, reason: 'bundles 0%' });
  });

  it('reuses a decided result (the window never changes)', () => {
    const prior: BundleValue = {
      decided: true,
      sharePct: 31,
      wallets: [{ address: '0xabc', pct: 31, tokens: '1' }],
      buys: 3,
      launchBlock: 1,
      windowEndBlock: 4,
      basis: 'trades',
    };
    expect(checkBundles(bundleInput('NIO', { prior })).pass).toBe(false);
  });

  it('is unknown without a launch block or a supply', () => {
    expect(checkBundles(bundleInput('NIO', { launchBlock: null, firstBuyOut: null })).pass).toBeNull();
    expect(checkBundles(bundleInput('NIO', { supply: null })).pass).toBeNull();
  });
});

describe('launch wave: buys in the first minute (recorded, decides nothing)', () => {
  const supply = 1_000n * 10n ** 18n;
  const L = 1_000_000;
  const trade = (block: number, at: number, trader: string, side: 'buy' | 'sell', tokens: bigint, tx = `0x${block.toString(16).padStart(63, '0')}${side === 'buy' ? 'b' : 'a'}`): ApiTrade => ({
    txHash: tx as ApiTrade['txHash'],
    token: null,
    blockNumber: block,
    timestamp: at,
    trader: trader as ApiTrade['trader'],
    side,
    quoteAmount: '1',
    tokenAmount: (tokens * 10n ** 18n).toString(),
    raw: null,
  });
  const A = '0x00000000000000000000000000000000000000a1';
  const B = '0x00000000000000000000000000000000000000b2';
  const C = '0x00000000000000000000000000000000000000c3';
  const D = '0x00000000000000000000000000000000000000d4';
  // newest first: the creator buys in the launch tx, three wallets buy together when a 10 s anti-snipe window ends
  const trades: ApiTrade[] = [
    trade(700, L + 200, D, 'buy', 50n),
    trade(650, L + 90, B, 'sell', 60n),
    trade(101, L + 10, D, 'buy', 40n),
    trade(100, L + 10, C, 'buy', 80n),
    trade(100, L + 10, B, 'buy', 100n),
    trade(5, L, A, 'buy', 20n, `0x${'e'.repeat(64)}`),
  ];
  const input = { trades, pageLimit: 200, totalSwaps: 6, launchBlock: 5, launchTx: `0x${'e'.repeat(64)}`, supply, launchedAt: L, nowSec: L + 300 };

  it('counts what the 4-block bundle window misses: the buyers who wait for the anti-snipe window to end', () => {
    // the bundle window (blocks 5 to 8) sees the creator's 2% only
    const bundles = checkBundles({ ...input, trades, firstBuyOut: null, creator: A, prior: null });
    expect(bundles.value).toMatchObject({ sharePct: 2, buys: 1 });
    // the wave: 20 + 100 + 80 + 40 = 24% bought by 4 wallets; B sold 60 of its 100 later, D's later buy is not the wave
    expect(launchWave(input)).toEqual({ boughtPct: 24, heldPct: 18, wallets: 4, maxWalletsInBlock: 2, windowSec: 60 });
  });

  it('is unknown, never zero, until the first minute is over and indexed', () => {
    expect(launchWave({ ...input, nowSec: L + SCAN_RULES.waveWindowSec + SCAN_RULES.waveSettleSec - 1 })).toBeNull();
    expect(launchWave({ ...input, nowSec: L + SCAN_RULES.waveWindowSec + SCAN_RULES.waveSettleSec })).not.toBeNull();
  });

  it('is unknown when the trades do not reach the launch, or a fact is missing', () => {
    expect(launchWave({ ...input, trades: trades.slice(0, 3), pageLimit: 3, totalSwaps: 6 })).toBeNull();
    expect(launchWave({ ...input, trades: null })).toBeNull();
    expect(launchWave({ ...input, supply: null })).toBeNull();
    expect(launchWave({ ...input, launchedAt: null })).toBeNull();
    expect(launchWave({ ...input, trades: [{ ...trades[0]!, timestamp: null }, ...trades.slice(1)] })).toBeNull();
  });

  it('reads a real token (NIO, 60 trades back to the launch)', () => {
    const f = loadTokenFixture('NIO');
    const b = bundleInput('NIO');
    const w = launchWave({ ...b, nowSec: f.launchedAt + 1800 })!;
    const bundled = (checkBundles(b).value as BundleValue).sharePct;
    expect(w.boughtPct).toBeGreaterThanOrEqual(bundled);
    expect(w.heldPct).toBeLessThanOrEqual(w.boughtPct);
    expect(w.wallets).toBeGreaterThanOrEqual(2);
  });
});

describe('sell test and liquidity: a round trip at $10 (real quotes)', () => {
  it('NIO: sellable, round trip within fees + 5%', () => {
    const i = roundTripInput('NIO');
    expect(checkSellTest(i)).toMatchObject({ pass: true, reason: 'sellable' });
    const l = checkLiquidity(i, 5);
    expect(l.pass).toBe(true);
    expect(l.value!.feePct).toBeCloseTo(1.99, 2);
    expect(l.value!.extraPct).toBeLessThan(1);
    expect(l.reason).toMatch(/^round trip -2(\.\d)?% at 0\.16 HYPE \(fees 2%\)$/);
  });

  it('PHNX (3% tier): fees are compounded on both legs', () => {
    const l = checkLiquidity(roundTripInput('PHNX'), 5);
    expect(l.pass).toBe(true);
    expect(l.value!.feePct).toBeCloseTo(5.91, 2);
  });

  it('NEWBORN: not sellable yet is pending (skip), liquidity not measured', () => {
    const i = roundTripInput('NEWBORN');
    expect(checkSellTest(i)).toMatchObject({ pass: false, pending: true });
    expect(checkLiquidity(i, 5)).toMatchObject({ pass: null, notRun: true });
  });

  it('CAT: a refusal at this size that is not "not sellable yet" fails hard', () => {
    const i = roundTripInput('CAT');
    expect(checkSellTest(i)).toMatchObject({ pass: false, reason: 'sell of a 0.16 HYPE buy reverts' });
    expect(checkSellTest(i).pending).toBeUndefined();
  });

  it('a round trip losing far more than the fees fails the sell test', () => {
    const i: RoundTripInput = {
      hypeIn: parseEther('1'),
      buy: { ok: true, amountOut: 10n ** 24n },
      sell: { ok: true, amountOut: parseEther('0.5') },
      buyFeePips: 10_000,
      sellFeePips: 10_000,
      antiSnipeActive: false,
    };
    expect(checkSellTest(i)).toMatchObject({ pass: false, reason: 'sell test: round trip -50% (fees 2%)' });
    expect(checkLiquidity(i, 5)).toMatchObject({ pass: false, pending: true });
  });

  it('thin liquidity (8% beyond fees) is pending, the sell test still passes', () => {
    const i: RoundTripInput = {
      hypeIn: parseEther('1'),
      buy: { ok: true, amountOut: 10n ** 24n },
      sell: { ok: true, amountOut: parseEther('0.9') },
      buyFeePips: 10_000,
      sellFeePips: 10_000,
      antiSnipeActive: false,
    };
    expect(checkSellTest(i).pass).toBe(true);
    const l = checkLiquidity(i, 5);
    expect(l).toMatchObject({ pass: false, pending: true });
    expect(l.reason).toBe('thin liquidity: round trip -10% at 1 HYPE (fees 2%), 8% beyond fees (> 5%)');
  });

  it('a quote that could not be read (the layer threw) is unknown, never a fail', () => {
    expect(checkSellTest(roundTripInput('NIO', { sell: null }))).toMatchObject({ pass: null, reason: 'sell quote unavailable' });
    expect(checkSellTest(roundTripInput('NIO', { buy: null })).pass).toBeNull();
    expect(checkSellTest(roundTripInput('NIO', { hypeIn: null })).reason).toBe('trade size unknown (no HYPE/USD price)');
  });

  it('is not tested while an anti-snipe window is open', () => {
    expect(checkSellTest(roundTripInput('NIO', { antiSnipeActive: true }))).toMatchObject({
      pass: null,
      reason: 'not tested while the anti-snipe window is open',
    });
  });
});

describe('entry: market cap against the launch price (real pools)', () => {
  const entryOf = (name: FixtureName, over: Partial<EntryInput> = {}): EntryInput => {
    const f = loadTokenFixture(name);
    const seed = (f.card.raw as { pool: { seed: { tickLower: number; tickUpper: number } } }).pool.seed;
    return {
      sqrtPriceX96: f.pool.sqrtPriceX96,
      quoteIsCurrency0: f.pool.quoteIsCurrency0,
      seedTickLower: seed.tickLower,
      seedTickUpper: seed.tickUpper,
      apiPrice: Number((f.card.raw as { price: string }).price),
      ...over,
    };
  };

  it('reads the multiple from the live pool price and the seed range the pool opened at', () => {
    expect(launchMultiple(entryOf('FALLY'))).toBeCloseTo(1.12, 1);
    expect(launchMultiple(entryOf('NIO'))).toBeCloseTo(2.83, 1);
    expect(launchMultiple(entryOf('HYPERS'))).toBeCloseTo(5.14, 1);
  });

  it('falls back to the API price when the pool was not read, and agrees with it', () => {
    for (const n of ['FALLY', 'NIO', 'HYPERS'] as const) {
      const live = launchMultiple(entryOf(n))!;
      const api = launchMultiple(entryOf(n, { sqrtPriceX96: null }))!;
      expect(Math.abs(api / live - 1)).toBeLessThan(0.05);
    }
  });

  it('a token that is currency0 opens at tickLower', () => {
    // price 1.0001^tick: at the opening tick the multiple is 1, 6932 ticks higher it is 2
    const at = (tick: number): bigint => BigInt(Math.round(Math.sqrt(1.0001 ** tick) * 2 ** 48)) * 2n ** 48n;
    const e: EntryInput = { sqrtPriceX96: at(-100_000), quoteIsCurrency0: false, seedTickLower: -100_000, seedTickUpper: 887_200, apiPrice: null };
    expect(launchMultiple(e)).toBeCloseTo(1, 3);
    expect(launchMultiple({ ...e, sqrtPriceX96: at(-100_000 + 6932) })).toBeCloseTo(2, 2);
  });

  it('is unknown without the seed range, the side of the quote or any price', () => {
    expect(launchMultiple(entryOf('NIO', { seedTickUpper: null }))).toBeNull();
    expect(launchMultiple(entryOf('NIO', { quoteIsCurrency0: null }))).toBeNull();
    expect(launchMultiple(entryOf('NIO', { sqrtPriceX96: null, apiPrice: null }))).toBeNull();
    expect(checkEntry(null)).toMatchObject({ pass: null, reason: 'market cap vs launch unknown' });
  });

  it('passes at or under 2x the launch, a bare pass near the line', () => {
    expect(SCAN_RULES.maxEntryMultiple).toBe(2);
    expect(checkEntry(launchMultiple(entryOf('FALLY')))).toMatchObject({ pass: true, reason: 'market cap 1.1x the launch' });
    expect(checkEntry(1).quality).toBe(1);
    expect(checkEntry(2)).toMatchObject({ pass: true, quality: 0.5 });
    expect(checkEntry(1.9).quality!).toBeLessThan(0.6);
  });

  it('above 2x is pending (too late for now), never a hard refusal: NIO at 2.8x passed under the old 3x line', () => {
    const nio = checkEntry(launchMultiple(entryOf('NIO')));
    expect(nio).toMatchObject({ pass: false, pending: true, reason: 'market cap 2.8x the launch (above 2x)' });
    // The same reading against the old line, so the rule itself stays tested.
    expect(checkEntry(launchMultiple(entryOf('NIO')), 3)).toMatchObject({ pass: true, reason: 'market cap 2.8x the launch' });
    const c = checkEntry(launchMultiple(entryOf('HYPERS')));
    expect(c).toMatchObject({ pass: false, pending: true, reason: 'market cap 5.1x the launch (above 2x)' });
    expect(checkEntry(2.01).pass).toBe(false);
    expect(checkEntry(11.23).reason).toBe('market cap 11x the launch (above 2x)');
  });

  it('formats multiples for humans', () => {
    expect(fmtX(2.04)).toBe('2x');
    expect(fmtX(2.46)).toBe('2.5x');
    expect(fmtX(11.2)).toBe('11x');
  });
});

describe('anti-snipe', () => {
  it('an open window is pending with the time left on the chain clock', () => {
    expect(checkAntiSnipe({ active: true, earlyBuyFeeUntil: 1_000_040, nowSec: 1_000_000 })).toMatchObject({
      pass: false,
      pending: true,
      reason: 'anti-snipe window open, 40s left',
    });
    expect(checkAntiSnipe({ active: true, earlyBuyFeeUntil: 1_000_600, nowSec: 1_000_000 }).reason).toBe('anti-snipe window open, 10m left');
    expect(checkAntiSnipe({ active: false, earlyBuyFeeUntil: null, nowSec: 1 }).pass).toBe(true);
    expect(checkAntiSnipe({ active: null, earlyBuyFeeUntil: null, nowSec: 1 }).pass).toBeNull();
  });
});

describe('formatting', () => {
  it('cleans text from outside: no em or en dashes, no control or bidi characters', () => {
    expect(clean('Moon—Shot–X‮​Y\nZ')).toBe('Moon-Shot-X Y Z');
    expect(clean('x'.repeat(50), 10)).toBe('xxxxxxx...');
  });

  it('rounds percentages for humans', () => {
    expect(fmtPct(31.234)).toBe('31%');
    expect(fmtPct(4.36)).toBe('4.4%');
    expect(fmtPct(4.04)).toBe('4%');
    expect(fmtPct(0.023)).toBe('0.02%');
    expect(fmtPct(0)).toBe('0%');
    expect(fmtPct(-2.13)).toBe('-2.1%');
  });
});
