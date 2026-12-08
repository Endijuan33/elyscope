import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/montra/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/api.js')>();
  return { ...actual, listTokens: vi.fn(), getToken: vi.fn(), getHolders: vi.fn(), getTrades: vi.fn(), getLiquidity: vi.fn() };
});
vi.mock('../../src/montra/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/pool.js')>();
  return { ...actual, getPoolInfo: vi.fn(), quoteBuy: vi.fn(), quoteSell: vi.fn(), verifyLaunchClone: vi.fn() };
});
vi.mock('../../src/montra/events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/events.js')>();
  return { ...actual, latestBlock: vi.fn(), startBlock: vi.fn(), fetchLaunchEvents: vi.fn() };
});
vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const offline = async (): Promise<never> => {
    throw new Error('no RPC in unit tests');
  };
  return { ...actual, publicClient: { getBlock: vi.fn(offline), getBlockNumber: vi.fn(offline) } };
});
vi.mock('../../src/builder/safeFetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/builder/safeFetch.js')>();
  return { ...actual, fetchPublicText: vi.fn() };
});

import * as api from '../../src/montra/api.js';
import * as pool from '../../src/montra/pool.js';
import { fetchPublicText } from '../../src/builder/safeFetch.js';
import { runBuilderCheck } from '../../src/builder/index.js';
import { resetGithubStateForTest, setGithubTokenForTest } from '../../src/builder/github.js';
import { db, useTestDb } from '../../src/db.js';
import { signalView } from '../../src/posting/signal-view.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { formatScanLine } from '../../src/scan/format.js';
import { SCAN_RULES } from '../../src/scan/rules.js';
import { rawEntryFacts, scanToken } from '../../src/scan/scanner.js';
import { getSignal, upsertApiLaunch, upsertChainLaunch, type SignalRow } from '../../src/scan/store.js';
import { githubFetchMock } from '../fixtures/github/load.js';
import { loadTokenFixture, type FixtureName, type TokenFixture } from '../fixtures/scan/load.js';

const served = new Map<string, TokenFixture>();

function serve(f: TokenFixture): TokenFixture {
  served.set(f.token, f);
  // what the watcher stores before a scan: the chain event, then the API card
  upsertChainLaunch(f.launchEvent, f.launchedAt);
  upsertApiLaunch(f.card, f.launchedAt);
  return f;
}

const load = (name: FixtureName, change?: (f: TokenFixture) => void): TokenFixture => {
  const f = loadTokenFixture(name);
  change?.(f);
  return serve(f);
};

const runs = (token: string): number =>
  (db().prepare('select count(*) n from scan_runs where token = ?').get(token) as { n: number }).n;

const json = <T>(s: string | null): T => JSON.parse(s ?? 'null') as T;

beforeEach(() => {
  useTestDb();
  served.clear();
  vi.clearAllMocks();
  resetGithubStateForTest();
  setGithubTokenForTest(null);
  setHypeUsdForTest({ usd: 62.6, source: 'test', at: Date.now() });
  const by = (t: string): TokenFixture | undefined => served.get(t.toLowerCase());
  vi.mocked(api.getToken).mockImplementation(async (t) => by(t)?.card ?? null);
  vi.mocked(api.getHolders).mockImplementation(async (t) => by(t)?.holders ?? null);
  vi.mocked(api.getTrades).mockImplementation(async (t, o) => by(t)?.trades.slice(0, o?.limit ?? 50) ?? null);
  vi.mocked(api.getLiquidity).mockResolvedValue({ quoteReserve: null, tokenReserve: null, liquidityUsd: null, raw: null });
  vi.mocked(pool.getPoolInfo).mockImplementation(async (t) => by(t)?.pool ?? null);
  vi.mocked(pool.quoteBuy).mockImplementation(async (info) => by(info.token)!.buy);
  vi.mocked(pool.quoteSell).mockImplementation(async (info) => by(info.token)!.sell!);
  vi.mocked(pool.verifyLaunchClone).mockResolvedValue({ ok: true, reason: 'EIP-1167 clone of the token master (test)', tokenMaster: '0x00000000000000000000000000000000000000aa' });
  vi.mocked(fetchPublicText).mockImplementation(async (url) => ({ ok: false, url, reason: 'HTTP 403', transient: false }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  setHypeUsdForTest(undefined);
  setGithubTokenForTest(undefined);
});

// The real-token fixtures were recorded while the entry line was 3x: NIO, the passing
// example, sits at 2.8x the launch. These pipeline tests are about everything but the
// entry line, so they run against the old line; the 2x line itself is tested below and
// in test/scan/checks.test.ts.
const rules = SCAN_RULES as { maxEntryMultiple: number };
const ENTRY_NOW = rules.maxEntryMultiple;

describe('the entry line is 2x the launch', () => {
  it('NIO at 2.8x the launch is pending, not a pass, under the 2x line', async () => {
    expect(ENTRY_NOW).toBe(2);
    const f = load('NIO');
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 1800 });
    expect(o.status).toBe('skip');
    expect(o.reasons.join(' ')).toMatch(/market cap 2\.8x the launch \(above 2x\)/);
  });
});

describe('scanToken on real tokens', () => {
  beforeEach(() => {
    rules.maxEntryMultiple = 3;
  });
  afterEach(() => {
    rules.maxEntryMultiple = ENTRY_NOW;
  });

  it('NIO passes, stores the numbers, and runs the builder check (no GitHub link: none)', async () => {
    const f = load('NIO');
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 1800 });
    expect(o.status).toBe('pass');
    expect(o.mode).toBe('full');
    expect(o.summary).toMatch(
      /^passed: 39 holders, top10 19%, creator 1\.6%, bundles 9\.4% \(2 wallets\), market cap 2\.8x the launch, round trip -2(\.\d)?% at 0\.16 HYPE \(fees 2%\), fee 1%$/,
    );
    // 2.8x the launch is a bare entry pass: it scores little of its weight
    expect(o.score).toBeGreaterThanOrEqual(75);

    const s = getSignal(f.token) as SignalRow;
    expect(s).toMatchObject({ onchain_status: 'pass', onchain_score: o.score, symbol: 'NIO' });
    expect(Object.keys(json<object>(s.checks_json))).toHaveLength(12);
    const raw = json<Record<string, Record<string, unknown>>>(s.raw_json);
    expect(raw.holders).toMatchObject({ count: 39 });
    expect(raw.bundles).toMatchObject({ decided: true, basis: 'trades' });
    // the launch wave is recorded beside the bundles; it decides nothing
    expect(raw.wave).toMatchObject({ windowSec: 60 });
    expect(raw.wave!.boughtPct as number).toBeGreaterThanOrEqual(raw.bundles!.sharePct as number);
    expect(raw.pool).toMatchObject({ hookKnown: true, totalFeePips: 10_000 });
    expect(raw.price).toMatchObject({ usd: 62.6, source: 'test' });
    // entry: the live pool price against the opening price of the seed range (tick 169800)
    expect(raw.entry).toMatchObject({ seedTickUpper: 169800, quoteIsCurrency0: true });
    expect(raw.entry!.multiple as number).toBeCloseTo(2.83, 1);
    expect(runs(f.token)).toBe(1);
    // The pool id the scan read on chain is the one the posts and the site link on DexScreener
    // (the same id the Montra API reports for the token).
    expect(f.pool.poolId).toBe(f.card.poolId);
    expect(signalView(s).poolId).toBe(f.pool.poolId);

    // builder: no link in the API fields, no website, X bio not readable -> none, no score
    expect(o.builder).toMatchObject({ verdict: 'none', score: null });
    expect(s.builder_verdict).toBe('none');
    expect(s.builder_score).toBeNull();
    expect(json<string[]>(s.builder_reasons)).toEqual(['no GitHub link found (x bio not readable)']);
    expect(s.builder_checked_at).not.toBeNull();
    expect(formatScanLine(o)).toMatch(/^PASS \d+ \$NIO 0xbcea\.\.05cd: passed: 39 holders, .* \| no builder evidence$/);
  });

  it('PHNX is refused at 11% bundled (the 10% line) and never reaches GitHub; FALLY passes, the builder reads the website, then the X bio', async () => {
    const phnx = load('PHNX');
    const p = await scanToken(phnx.token, { nowSec: phnx.launchedAt + 1800 });
    expect(p).toMatchObject({ status: 'refused', reasons: ['bundles 11% (4 wallets)'], builder: null });
    expect(fetchPublicText).not.toHaveBeenCalled();

    const fally = load('FALLY');
    const o = await scanToken(fally.token, { nowSec: fally.launchedAt + 1800 });
    expect(o.status).toBe('pass');
    expect(o.reasons).toContain('market cap 1.1x the launch');
    expect(vi.mocked(fetchPublicText).mock.calls.map((c) => c[0])).toEqual(['https://fallyscore.netlify.app/', 'https://x.com/FallyOnElysium']);
    const facts = json<{ discovery: { log: string[] } }>(getSignal(fally.token)!.builder_facts);
    expect(facts.discovery.log).toEqual(['api: no github link', 'website not readable: HTTP 403', 'x bio not readable']);
  });

  it('CAT is refused: creator first buy of 54% in the launch tx, and the sell reverts', async () => {
    const f = load('CAT');
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 1800 });
    expect(o.status).toBe('refused');
    expect(o.reasons).toEqual(['bundles 54% (creator first buy)', 'sell of a 0.16 HYPE buy reverts']);
    expect(formatScanLine(o)).toBe(`REFUSED $CAT 0xda45..8904: bundles 54% (creator first buy), sell of a 0.16 HYPE buy reverts`);
  });

  it('SOCIETY is refused by a light scan: 4 wallets bought 50% in the launch window', async () => {
    const f = load('SOCIETY');
    const o = await scanToken(f.token, { nowSec: f.capturedAt });
    expect(o).toMatchObject({ status: 'refused', mode: 'light', reasons: ['bundles 50% (4 wallets)'] });
    expect(api.getHolders).not.toHaveBeenCalled();
    expect(pool.getPoolInfo).not.toHaveBeenCalled();
    const raw = json<{ bundles: { wallets: Array<{ address: string }> } }>(getSignal(f.token)!.raw_json);
    expect(raw.bundles.wallets).toHaveLength(4);
  });

  it('LENS (5%), FRESH (10%) and OBELISK (MONTRA quote) are refused', async () => {
    const lens = load('LENS');
    expect(await scanToken(lens.token, { nowSec: lens.capturedAt })).toMatchObject({
      status: 'refused',
      reasons: ['fee tier 5% (5% and above refused)'],
    });
    const fresh = load('FRESH');
    expect((await scanToken(fresh.token, { nowSec: fresh.capturedAt })).reasons).toEqual(['fee tier 10% (5% and above refused)']);
    const obelisk = load('OBELISK');
    const o = await scanToken(obelisk.token, { nowSec: obelisk.capturedAt });
    expect(o.status).toBe('refused');
    expect(o.reasons).toEqual(['quote MONTRA, not HYPE', 'fee tier 5% (5% and above refused)']);
  });

  it('HYPERS: the creator first buy of 10.5% refuses it on its own (the 10% line)', async () => {
    const f = load('HYPERS');
    vi.mocked(api.getTrades).mockImplementation(async () => f.trades.slice(0, 200));
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 600 });
    expect(o).toMatchObject({ status: 'refused', reasons: ['bundles 10% (creator first buy)'] });
  });

  it('HYPERS without its first buy: one page of 793 trades leaves the bundles unknown (skip); a decided window is reused; 5.1x the launch skips', async () => {
    const f = load('HYPERS', (x) => {
      x.launchEvent.firstBuyOut = 0n;
      x.card.raw = { ...(x.card.raw as object), firstBuy: { in: '0', out: '0' } };
    });
    vi.mocked(api.getTrades).mockImplementation(async () => f.trades.slice(0, 200));
    const first = await scanToken(f.token, { nowSec: f.launchedAt + 600 });
    expect(first.status).toBe('skip');
    expect(first.reasons).toEqual(['market cap 5.1x the launch (above 3x)', 'bundles unknown: the last 200 trades do not reach the launch block']);
    expect(vi.mocked(api.getTrades).mock.calls[0]![1]).toEqual({ limit: 843 });

    // an earlier scan had decided the launch window: it is reused, no trades call
    const raw = json<Record<string, unknown>>(getSignal(f.token)!.raw_json);
    raw.bundles = { decided: true, sharePct: 5.24, wallets: [{ address: f.card.creator, pct: 5.24, tokens: '1' }], buys: 1, launchBlock: 1, windowEndBlock: 4, basis: 'trades' };
    db().prepare('update signals set raw_json = ?, scanned_at = scanned_at - 600 where token = ?').run(JSON.stringify(raw), f.token);
    vi.mocked(api.getTrades).mockClear();
    const second = await scanToken(f.token, { nowSec: f.launchedAt + 900 });
    expect(api.getTrades).not.toHaveBeenCalled();
    // every other check passes, but the price is already 5.1x the launch: skip, rescanned while young
    expect(second).toMatchObject({ status: 'skip', reasons: ['market cap 5.1x the launch (above 3x)'] });
    expect(json<{ bundles: { sharePct: number } }>(getSignal(f.token)!.raw_json).bundles.sharePct).toBe(5.24);

    // still above 3x once the hour is over: refused
    db().prepare('update signals set scanned_at = scanned_at - 600 where token = ?').run(f.token);
    const third = await scanToken(f.token, { nowSec: f.launchedAt + 3700 });
    expect(third).toMatchObject({ status: 'refused', reasons: ['market cap 5.1x the launch (above 3x) 1h after launch'] });
  });

  it('NEWBORN: skip while young, rescanned, refused once the hour is over; then final', async () => {
    const f = load('NEWBORN');
    const a = await scanToken(f.token, { nowSec: f.capturedAt });
    expect(a).toMatchObject({ status: 'skip', mode: 'light' });
    expect(a.reasons).toEqual(['0 holders (< 20)', 'bundles pending: launch window not indexed yet']);
    expect(formatScanLine(a)).toBe('SKIP $BULLISH 0x3f5d..9891: 0 holders (< 20), bundles pending: launch window not indexed yet');

    const b = await scanToken(f.token, { nowSec: f.launchedAt + 180 });
    expect(b.reasons).toEqual(['0 holders (< 20)']);
    expect(b.changed).toBe(true);
    expect(json<{ bundles: { decided: boolean } }>(getSignal(f.token)!.raw_json).bundles.decided).toBe(true);

    const c = await scanToken(f.token, { nowSec: f.launchedAt + 3700 });
    expect(c).toMatchObject({ status: 'refused', reasons: ['0 holders (< 20) 1h after launch'] });
    expect(runs(f.token)).toBe(3);

    const d = await scanToken(f.token, { nowSec: f.launchedAt + 4000 });
    expect(d).toMatchObject({ status: 'refused', mode: 'final', changed: false });
    expect(runs(f.token)).toBe(3);
  });

  it('a light rescan that finds nothing new refreshes the signal but adds no audit row', async () => {
    const f = load('NEWBORN');
    await scanToken(f.token, { nowSec: f.capturedAt });
    await scanToken(f.token, { nowSec: f.launchedAt + 180 }); // the reasons changed: audited
    expect(runs(f.token)).toBe(2);
    for (const at of [300, 420, 540]) {
      const o = await scanToken(f.token, { nowSec: f.launchedAt + at });
      expect(o).toMatchObject({ status: 'skip', changed: false });
      expect(getSignal(f.token)!.scanned_at).toBe(f.launchedAt + at);
    }
    expect(runs(f.token)).toBe(2);
    // the verdict changing is always audited
    await scanToken(f.token, { nowSec: f.launchedAt + 3700 });
    expect(runs(f.token)).toBe(3);
  });

  it('the launch wave is read once after the first minute, with one more trades read at most', async () => {
    const f = load('NIO', (x) => {
      x.pool = { ...x.pool, antiSnipeActive: true, buyFeePips: 500_000, buyEffectiveTotalFeePips: 500_000, earlyBuyFeeUntil: x.launchedAt + 40 };
    });
    // 30 s old: the bundle window is decided, the first minute is not over, the wave stays unknown
    const a = await scanToken(f.token, { nowSec: f.launchedAt + 30 });
    expect(a.status).toBe('skip');
    const rawA = json<{ bundles: { decided: boolean }; wave: unknown; waveTried: boolean }>(getSignal(f.token)!.raw_json);
    expect(rawA).toMatchObject({ bundles: { decided: true }, wave: null, waveTried: false });
    expect(api.getTrades).toHaveBeenCalledTimes(1);

    // the window closes; the next full scan reads the trades once more for the wave
    served.get(f.token)!.pool = loadTokenFixture('NIO').pool;
    const b = await scanToken(f.token, { nowSec: f.launchedAt + 200, builder: false });
    expect(b.status).toBe('pass');
    expect(api.getTrades).toHaveBeenCalledTimes(2);
    const rawB = json<{ wave: { boughtPct: number; wallets: number }; waveTried: boolean }>(getSignal(f.token)!.raw_json);
    expect(rawB.waveTried).toBe(true);
    expect(rawB.wave.wallets).toBeGreaterThanOrEqual(2);
  });

  it('a wave that cannot be read (trades do not reach the launch) is tried once, stays unknown and costs nothing more', async () => {
    const f = load('HYPERS', (x) => {
      x.launchEvent = { ...x.launchEvent, firstBuyIn: 0n, firstBuyOut: 0n };
      (x.raw as { firstBuy?: unknown }).firstBuy = null;
    });
    vi.mocked(api.getTrades).mockImplementation(async () => f.trades.slice(0, 200));
    const at = f.launchedAt + 1800;
    await scanToken(f.token, { nowSec: at });
    await scanToken(f.token, { nowSec: at + 120 });
    const raw = json<{ wave: unknown; waveTried: boolean }>(getSignal(f.token)!.raw_json);
    expect(raw).toMatchObject({ wave: null, waveTried: true });
  });

  it('an open anti-snipe window skips without quoting (NIO with the window open)', async () => {
    const f = load('NIO', (x) => {
      x.pool = { ...x.pool, antiSnipeActive: true, buyFeePips: 500_000, buyEffectiveTotalFeePips: 500_000, earlyBuyFeeUntil: x.launchedAt + 640 };
    });
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 600 });
    expect(o.status).toBe('skip');
    expect(o.reasons).toEqual(['anti-snipe window open, 40s left', 'not tested while the anti-snipe window is open', 'not tested while the anti-snipe window is open']);
    expect(pool.quoteBuy).not.toHaveBeenCalled();
  });

  it('a quote the layer could not read (it threw) is unknown: skip, never refused', async () => {
    const f = load('NIO');
    vi.mocked(pool.quoteSell).mockRejectedValue(new Error('HTTP request failed: timeout'));
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 600 });
    expect(o.status).toBe('skip');
    expect(o.reasons).toEqual(['sell quote unavailable', 'sell quote unavailable']);
  });

  it('an unknown hook refuses; an unreadable pool skips', async () => {
    const f = load('NIO', (x) => {
      x.pool = { ...x.pool, hookKnown: false };
    });
    expect((await scanToken(f.token, { nowSec: f.launchedAt + 600 })).reasons).toEqual(['pool hook is not a known Montra hook']);

    useTestDb();
    const g = load('FALLY');
    vi.mocked(pool.getPoolInfo).mockRejectedValue(new Error('rpc down'));
    const o = await scanToken(g.token, { nowSec: g.launchedAt + 600 });
    expect(o.status).toBe('skip');
    expect(o.reasons).toContain('pool hook not read');
  });

  it('a launch the API has not indexed yet is a plain skip, rescanned later', async () => {
    const f = loadTokenFixture('NEWBORN');
    upsertChainLaunch(f.launchEvent, f.launchedAt);
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 5 });
    expect(o).toMatchObject({ status: 'skip', reasons: ['not in the Montra API yet'] });
  });

  it('no HYPE/USD price: the round trip is unknown, so no pass', async () => {
    const f = load('NIO');
    setHypeUsdForTest(null);
    const o = await scanToken(f.token, { nowSec: f.launchedAt + 600 });
    expect(o.status).toBe('skip');
    expect(o.reasons).toContain('trade size unknown (no HYPE/USD price)');
  });
});

describe('a fresh on-chain re-check of a stored pass (late confirmation)', () => {
  afterEach(() => {
    rules.maxEntryMultiple = ENTRY_NOW;
  });

  it('re-reads everything, stores nothing, runs no builder check; refused once the entry line fails after the first hour', async () => {
    rules.maxEntryMultiple = 3;
    const f = load('NIO');
    const first = await scanToken(f.token, { nowSec: f.launchedAt + 1800, builder: false });
    expect(first.status).toBe('pass');
    const before = getSignal(f.token) as SignalRow;
    const calls = vi.mocked(pool.getPoolInfo).mock.calls.length;

    // A plain rescan of a pass is final; the fresh one reads the pool and the quotes again.
    expect((await scanToken(f.token, { nowSec: f.launchedAt + 3 * 3600 })).mode).toBe('final');
    const again = await scanToken(f.token, { nowSec: f.launchedAt + 3 * 3600, fresh: true });
    expect(again).toMatchObject({ status: 'pass', mode: 'full', builder: null });
    expect(again.raw).toMatchObject({ holders: { count: 39 }, pool: { hookKnown: true } });
    expect(vi.mocked(pool.getPoolInfo).mock.calls.length).toBeGreaterThan(calls);
    expect(getSignal(f.token)).toEqual(before);
    expect(runs(f.token)).toBe(1);

    // Under the 2x line NIO (2.8x the launch) no longer passes: 3 hours after the launch the pending entry is a refusal.
    rules.maxEntryMultiple = 2;
    const late = await scanToken(f.token, { nowSec: f.launchedAt + 3 * 3600, fresh: true });
    expect(late.status).toBe('refused');
    expect(late.reasons.join(' ')).toMatch(/market cap 2\.8x the launch \(above 2x\) 1h after launch/);
    expect(getSignal(f.token)).toEqual(before);
  });
});

describe('rawEntryFacts', () => {
  it('reads the seed range, the quote side and the API price from the token detail, null when missing', () => {
    const f = loadTokenFixture('NIO');
    expect(rawEntryFacts(f.card)).toEqual({ seedTickLower: -887200, seedTickUpper: 169800, quoteIsCurrency0: true, apiPrice: 0.000000119549339927967998707664670443 });
    expect(rawEntryFacts(null)).toEqual({ seedTickLower: null, seedTickUpper: null, quoteIsCurrency0: null, apiPrice: null });
    expect(rawEntryFacts({ ...f.card, raw: { price: 'abc', pool: { seed: { tickUpper: 1.5 } } } })).toEqual({
      seedTickLower: null,
      seedTickUpper: null,
      quoteIsCurrency0: null,
      apiPrice: null,
    });
  });
});

describe('refused and skipped tokens never reach GitHub', () => {
  it('no GitHub call and no page fetch for refused tokens, even with a token and a GitHub link', async () => {
    setGithubTokenForTest('ghp_test_token_never_used');
    const gh = githubFetchMock([]);
    vi.stubGlobal('fetch', gh.fetch);
    const tokens: string[] = [];
    for (const name of ['CAT', 'SOCIETY', 'LENS', 'OBELISK', 'FRESH'] as const) {
      const f = load(name, (x) => {
        x.card = { ...x.card, links: { ...x.card.links, github: ['https://github.com/SocialsRising/proofofreal'] } };
      });
      const o = await scanToken(f.token, { nowSec: f.launchedAt + 1800 });
      expect(o.status).toBe('refused');
      expect(o.builder).toBeNull();
      tokens.push(f.token);
    }
    const skip = load('NEWBORN');
    expect((await scanToken(skip.token, { nowSec: skip.capturedAt })).status).toBe('skip');
    tokens.push(skip.token);

    expect(gh.calls).toEqual([]);
    expect(fetchPublicText).not.toHaveBeenCalled();
    for (const t of tokens) {
      const s = getSignal(t)!;
      expect(s.builder_verdict).toBeNull();
      expect(s.github_url).toBeNull();
      await expect(runBuilderCheck(t as `0x${string}`)).rejects.toThrow(/runs only after a pass/);
    }
  });
});
