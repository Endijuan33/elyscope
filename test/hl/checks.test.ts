/**
 * The Hyperliquid checks and verdict: plain reasons, conservative thresholds,
 * unknown never a pass, copycats refused, pending failures refused only after
 * the rescan window.
 */
import { describe, expect, it } from 'vitest';
import { aggregate, hlScore, runChecks, type HlInput } from '../../src/hl/checks.js';
import { HL_RULES } from '../../src/hl/rules.js';
import { EMPTY_LINKS, EMPTY_MARKET } from '../../src/hl/types.js';

const NOW = 1_796_660_000;

function evm(over: Partial<HlInput> = {}): HlInput {
  return {
    chain: 'hyperevm',
    name: 'Good Builder',
    symbol: 'GOOD',
    createdAt: NOW - 3600,
    nowSec: NOW,
    market: { ...EMPTY_MARKET, liquidityUsd: 42_000, volume24hUsd: 25_000, trades24h: 120 },
    info: { links: EMPTY_LINKS, holders: 320, top10Pct: 31.5, honeypot: null },
    core: null,
    links: { ...EMPTY_LINKS, website: 'https://good.example/', twitter: 'https://x.com/good' },
    earlierSameTicker: null,
    coreTicker: null,
    ...over,
  };
}

const core = (over: Partial<HlInput> = {}): HlInput =>
  evm({
    chain: 'hypercore',
    market: { ...EMPTY_MARKET, bidDepthUsd: 8_000, volume24hUsd: 12_000, trades24h: 80 },
    info: { links: EMPTY_LINKS, holders: null, top10Pct: null, honeypot: null },
    core: { deployTime: NOW - 7200, deployer: '0x1', maxSupply: 1e6, circulatingSupply: 1e6, topGenesisPct: 20, topGenesisWallet: '0x1' },
    ...over,
  });

describe('Hyperliquid checks', () => {
  it('a healthy HyperEVM token passes with plain reasons and a score', () => {
    const c = runChecks(evm());
    const v = aggregate(c, { windowOpen: true });
    expect(v.status).toBe('pass');
    expect(v.reasons).toEqual(['liquidity $42k', 'volume $25k in 24 h (120 trades)', '320 holders', 'top 10 hold 31.5%', 'links: website, X']);
    expect(v.score).toBeGreaterThanOrEqual(60);
    expect(v.score).toBeLessThanOrEqual(100);
  });

  it('unknown is never a pass: missing holders or liquidity makes a skip', () => {
    const v = aggregate(runChecks(evm({ info: null })), { windowOpen: true });
    expect(v.status).toBe('skip');
    expect(v.reasons).toContain('holders unknown');
    expect(aggregate(runChecks(evm({ market: null })), { windowOpen: true }).status).toBe('skip');
    // still unknown after the window: stays a skip, never turned into a pass or a refusal
    expect(aggregate(runChecks(evm({ info: null })), { windowOpen: false }).status).toBe('skip');
  });

  it('thin liquidity is pending while young and refused once the window closed', () => {
    const thin = evm({ market: { ...EMPTY_MARKET, liquidityUsd: 1_500, volume24hUsd: 25_000, trades24h: 120 } });
    expect(aggregate(runChecks(thin), { windowOpen: true })).toMatchObject({ status: 'skip', reasons: ['thin liquidity $1.5k (needs $10k)'] });
    const late = aggregate(runChecks(thin), { windowOpen: false });
    expect(late.status).toBe('refused');
    expect(late.reasons[0]).toBe(`thin liquidity $1.5k (needs $10k) ${HL_RULES.rescanWindowSec / 3600}h after launch`);
  });

  it('hard failures: copycat names, top 10 concentration, honeypot flag, wash volume', () => {
    expect(aggregate(runChecks(evm({ symbol: 'HYPE', name: 'Hype' })), { windowOpen: true })).toMatchObject({
      status: 'refused',
      reasons: ['copies the name of a known asset (HYPE)'],
    });
    const copy = aggregate(runChecks(evm({ earlierSameTicker: { symbol: 'GOOD', firstSeenAt: NOW - 86_400 } })), { windowOpen: true });
    expect(copy.status).toBe('refused');
    expect(copy.reasons[0]).toBe('copies the ticker of an earlier Hyperliquid token ($GOOD, seen 24 h earlier)');
    const coreCopy = aggregate(runChecks(evm({ coreTicker: { symbol: 'PURRX', linked: false } })), { windowOpen: true });
    expect(coreCopy.reasons[0]).toBe('copies the ticker of the HyperCore spot token $PURRX');
    expect(aggregate(runChecks(evm({ coreTicker: { symbol: 'GOOD', linked: true } })), { windowOpen: true }).status).toBe('pass');
    expect(aggregate(runChecks(evm({ info: { links: EMPTY_LINKS, holders: 320, top10Pct: 72, honeypot: null } })), { windowOpen: true }).reasons).toEqual(['top 10 hold 72%']);
    expect(aggregate(runChecks(evm({ info: { links: EMPTY_LINKS, holders: 320, top10Pct: 20, honeypot: true } })), { windowOpen: true }).reasons).toEqual([
      'flagged as a honeypot (GeckoTerminal)',
    ]);
    const wash = runChecks(evm({ market: { ...EMPTY_MARKET, liquidityUsd: 42_000, volume24hUsd: 4_900_000, trades24h: 60 } }));
    expect(wash.volume).toMatchObject({ pass: false, reason: 'wash-like volume: $4.9M from only 60 trades' });
  });

  it('too new and no links are pending; no website or X is not enough', () => {
    const young = aggregate(runChecks(evm({ createdAt: NOW - 120 })), { windowOpen: true });
    expect(young).toMatchObject({ status: 'skip', reasons: ['too new (2 min old), numbers not settled'] });
    const tgOnly = runChecks(evm({ links: { ...EMPTY_LINKS, telegram: 'https://t.me/x' } }));
    expect(tgOnly.links).toMatchObject({ pass: false, pending: true, reason: 'no website or X (only Telegram)' });
    expect(runChecks(evm({ links: null })).links.reason).toBe('no website, X or Telegram published');
  });

  it('HyperCore: order book depth and the genesis split stand in for pool liquidity and holders', () => {
    const v = aggregate(runChecks(core()), { windowOpen: true });
    expect(v.status).toBe('pass');
    expect(v.reasons).toEqual(['$8k of bids within 2%', 'volume $12k in 24 h (80 trades)', 'largest genesis wallet 20% of the supply', 'links: website, X']);
    const c = runChecks(core());
    expect(c.holders.na).toBe(true);
    // a score over the checks that apply: the missing holder list does not cost points
    expect(hlScore(c)).toBe(hlScore(runChecks(core())));
    const dump = aggregate(runChecks(core({ core: { deployTime: NOW - 7200, deployer: '0x1', maxSupply: 1e6, circulatingSupply: 1e6, topGenesisPct: 98.8, topGenesisWallet: '0x1' } })), {
      windowOpen: true,
    });
    expect(dump).toMatchObject({ status: 'refused', reasons: ['one wallet received 98.8% of the supply at genesis'] });
    const thin = aggregate(runChecks(core({ market: { ...EMPTY_MARKET, bidDepthUsd: 30, volume24hUsd: 12_000, trades24h: 80 } })), { windowOpen: true });
    expect(thin.reasons).toEqual(['thin order book: $30 of bids within 2% (needs $5k)']);
  });

  it('no reason ever carries an em dash or an en dash', () => {
    const all = [evm(), evm({ info: null, market: null, links: null }), core(), evm({ symbol: 'BTC' })].flatMap((i) => Object.values(runChecks(i)).map((c) => c.reason));
    for (const r of all) expect(r).not.toMatch(/[\u2013\u2014]/);
  });
});
