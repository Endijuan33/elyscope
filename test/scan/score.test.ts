import { describe, expect, it } from 'vitest';
import { CHECK_ORDER, notRun, type CheckResult, type Checks } from '../../src/scan/checks.js';
import { aggregate, computeScore, summaryLine } from '../../src/scan/score.js';

const ok = (reason: string, quality = 1): CheckResult => ({ pass: true, quality, value: null, reason });

function allPass(): Checks {
  return {
    hook: ok('known Montra hook'),
    quote: ok('paired with HYPE'),
    feeTier: ok('fee 1%', 0.9),
    holders: ok('34 holders', 0.6),
    top10: ok('top10 31%', 0.69),
    creator: ok('creator 2%', 0.9),
    bundles: ok('bundles 5% (2 wallets)', 0.875),
    sellTest: ok('sellable'),
    tax: ok('no tax (standard Montra token clone)'),
    liquidity: ok('round trip -2.1% at 0.16 HYPE (fees 2%)', 0.9),
    antiSnipe: ok('no anti-snipe premium'),
    entry: ok('market cap 2.1x the launch', 0.95),
  };
}

describe('aggregate', () => {
  it('passes only when every check passed, with the key numbers as reasons', () => {
    const v = aggregate(allPass(), { windowOpen: true });
    expect(v.status).toBe('pass');
    expect(v.reasons).toEqual([
      '34 holders',
      'top10 31%',
      'creator 2%',
      'bundles 5% (2 wallets)',
      'market cap 2.1x the launch',
      'round trip -2.1% at 0.16 HYPE (fees 2%)',
      'fee 1%',
    ]);
    expect(summaryLine(v.status, v.reasons)).toBe(
      'passed: 34 holders, top10 31%, creator 2%, bundles 5% (2 wallets), market cap 2.1x the launch, round trip -2.1% at 0.16 HYPE (fees 2%), fee 1%',
    );
    expect(v.score).toBeGreaterThan(70);
    expect(v.score).toBeLessThanOrEqual(100);
  });

  it('a hard failure refuses now and shows only the failures', () => {
    const c = allPass();
    c.bundles = { pass: false, value: null, reason: 'bundles 41% (3 wallets)' };
    c.holders = { pass: false, pending: true, value: 7, reason: '7 holders (< 20)' };
    const v = aggregate(c, { windowOpen: true });
    expect(v.status).toBe('refused');
    expect(summaryLine(v.status, v.reasons)).toBe('refused: bundles 41% (3 wallets)');
  });

  it('a pending failure skips while young and refuses once the rescan window closed', () => {
    const c = allPass();
    c.antiSnipe = { pass: false, pending: true, value: null, reason: 'anti-snipe window open, 40s left' };
    expect(aggregate(c, { windowOpen: true })).toMatchObject({ status: 'skip', reasons: ['anti-snipe window open, 40s left'] });
    c.antiSnipe = ok('no anti-snipe premium');
    c.holders = { pass: false, pending: true, value: 7, reason: '7 holders (< 20)' };
    expect(aggregate(c, { windowOpen: false })).toMatchObject({ status: 'refused', reasons: ['7 holders (< 20) 1h after launch'] });
  });

  it('a market cap far above the launch skips while young, is refused after the window, and never scores', () => {
    const c = allPass();
    const full = computeScore(c);
    c.entry = { pass: false, pending: true, value: 4.2, reason: 'market cap 4.2x the launch (above 3x)' };
    expect(aggregate(c, { windowOpen: true })).toMatchObject({ status: 'skip', reasons: ['market cap 4.2x the launch (above 3x)'] });
    expect(aggregate(c, { windowOpen: false })).toMatchObject({
      status: 'refused',
      reasons: ['market cap 4.2x the launch (above 3x) 1h after launch'],
    });
    expect(computeScore(c)).toBe(full - Math.round(10 * 0.95));
  });

  it('an unknown input never counts as a pass, not even after the window', () => {
    const c = allPass();
    c.sellTest = { pass: null, value: null, reason: 'sell quote unavailable' };
    expect(aggregate(c, { windowOpen: true })).toMatchObject({ status: 'skip', reasons: ['sell quote unavailable'] });
    expect(aggregate(c, { windowOpen: false }).status).toBe('skip');
  });

  it('hides checks that were deliberately not run from the reasons', () => {
    const c = allPass();
    for (const n of ['hook', 'top10', 'creator', 'sellTest', 'tax', 'liquidity', 'antiSnipe', 'entry'] as const) c[n] = notRun('not checked until 20 holders');
    c.holders = { pass: false, pending: true, value: 3, reason: '3 holders (< 20)' };
    expect(aggregate(c, { windowOpen: true })).toMatchObject({ status: 'skip', reasons: ['3 holders (< 20)'] });
  });
});

describe('computeScore', () => {
  it('counts verified passes only: unknown and failed checks add nothing', () => {
    const c = allPass();
    const full = computeScore(c);
    c.bundles = { pass: null, value: null, reason: 'bundles unknown' };
    expect(computeScore(c)).toBeLessThan(full);
    const none = Object.fromEntries(CHECK_ORDER.map((n) => [n, { pass: null, value: null, reason: '?' }])) as Checks;
    expect(computeScore(none)).toBe(0);
  });

  it('a perfect token scores 100', () => {
    const c = Object.fromEntries(CHECK_ORDER.map((n) => [n, ok(n)])) as Checks;
    expect(computeScore(c)).toBe(100);
  });
});
