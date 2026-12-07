import { parseEther } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  checkAntiSnipe,
  checkBundles,
  checkCreator,
  checkFeeTier,
  checkHolders,
  checkHook,
  checkLiquidity,
  checkQuote,
  checkSellTest,
  checkTax,
  checkTop10,
  fmtPct,
  type BundleInput,
  type BundleValue,
  type RoundTripInput,
} from '../../src/scan/checks.js';
import { clean } from '../../src/scan/format.js';
import { SCAN_RULES } from '../../src/scan/rules.js';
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

  it('is unknown when the trades do not reach the launch block (HYPERS, 200 of 793)', () => {
    const c = checkBundles(bundleInput('HYPERS', { pageLimit: 200 }));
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
