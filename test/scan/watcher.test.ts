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
  return { ...actual, fetchPublicText: vi.fn(async (url: string) => ({ ok: false, url, reason: 'HTTP 403', transient: false })) };
});

import * as api from '../../src/montra/api.js';
import * as events from '../../src/montra/events.js';
import * as pool from '../../src/montra/pool.js';
import type { LaunchEvent } from '../../src/montra/events.js';
import { resetGithubStateForTest, setGithubTokenForTest } from '../../src/builder/github.js';
import { db, kvGet, useTestDb } from '../../src/db.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { CURSOR_KEY, SCAN_RULES } from '../../src/scan/rules.js';
import { dueTokens, getLaunch } from '../../src/scan/store.js';
import { Watcher } from '../../src/scan/watcher.js';
import { loadTokenFixture, SCAN_FIXTURES, type TokenFixture } from '../fixtures/scan/load.js';

const fixtures = new Map<string, TokenFixture>(SCAN_FIXTURES.map((n) => [loadTokenFixture(n).token, loadTokenFixture(n)]));
const byName = (n: (typeof SCAN_FIXTURES)[number]): TokenFixture => [...fixtures.values()].find((f) => f.name === n)!;
const chainEvents: LaunchEvent[] = [...fixtures.values()].map((f) => f.launchEvent).sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : 1));

let head = 0n;
let failNextFetch = 0;
let brokenOnce: LaunchEvent | null = null;
const fetchCalls: Array<[bigint, bigint]> = [];

const quiet = (): void => undefined;
const count = (sql: string, ...p: unknown[]): number => (db().prepare(sql).get(...p) as { n: number }).n;

beforeEach(() => {
  useTestDb();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date((byName('NEWBORN').capturedAt + 60) * 1000));
  resetGithubStateForTest();
  setGithubTokenForTest(null);
  setHypeUsdForTest({ usd: 62.6, source: 'test', at: Date.now() });
  head = 0n;
  failNextFetch = 0;
  brokenOnce = null;
  fetchCalls.length = 0;
  vi.mocked(events.latestBlock).mockImplementation(async () => head);
  vi.mocked(events.startBlock).mockResolvedValue(18_690_000n);
  vi.mocked(events.fetchLaunchEvents).mockImplementation(async (from, to) => {
    fetchCalls.push([from, to]);
    if (failNextFetch > 0) {
      failNextFetch--;
      throw new Error('TokenLaunched logs could not be read: timeout');
    }
    const out = chainEvents.filter((e) => e.blockNumber >= from && e.blockNumber <= to);
    if (brokenOnce && out.some((e) => e.token === brokenOnce!.token)) {
      const b = brokenOnce;
      brokenOnce = null;
      return [...out.filter((e) => e !== b), { ...b, token: undefined as unknown as LaunchEvent['token'] }];
    }
    return out;
  });
  vi.mocked(api.listTokens).mockResolvedValue([]);
  const by = (t: string): TokenFixture | undefined => fixtures.get(t.toLowerCase());
  vi.mocked(api.getToken).mockImplementation(async (t) => by(t)?.card ?? null);
  vi.mocked(api.getHolders).mockImplementation(async (t) => by(t)?.holders ?? null);
  vi.mocked(api.getTrades).mockImplementation(async (t, o) => by(t)?.trades.slice(0, o?.limit ?? 50) ?? null);
  vi.mocked(api.getLiquidity).mockResolvedValue(null);
  vi.mocked(pool.getPoolInfo).mockImplementation(async (t) => by(t)?.pool ?? null);
  vi.mocked(pool.quoteBuy).mockImplementation(async (info) => by(info.token)!.buy);
  vi.mocked(pool.quoteSell).mockImplementation(async (info) => by(info.token)!.sell!);
  vi.mocked(pool.verifyLaunchClone).mockResolvedValue({ ok: true, reason: 'clone (test)', tokenMaster: null });
});

afterEach(() => {
  vi.useRealTimers();
  setHypeUsdForTest(undefined);
  setGithubTokenForTest(undefined);
});

describe('Watcher: cursor, restart, idempotency', () => {
  it('a restart with the saved cursor neither misses nor doubles a launch', async () => {
    const lines: string[] = [];
    head = 18_740_000n;
    const a = new Watcher({ onLine: (l) => lines.push(l) });
    const r1 = await a.tick();
    expect(fetchCalls).toEqual([
      [18_690_000n, 18_709_999n],
      [18_710_000n, 18_729_999n],
      [18_730_000n, 18_740_000n],
    ]);
    expect(r1.events).toBe(3); // SOCIETY, HYPERS, OBELISK
    expect(kvGet(CURSOR_KEY)).toBe('18740000');

    // "crash" and restart: a new watcher on the same database, the chain moved on
    head = 18_790_000n;
    const b = new Watcher({ onLine: (l) => lines.push(l) });
    const r2 = await b.tick();
    expect(fetchCalls.slice(3)).toEqual([
      [18_740_001n, 18_760_000n],
      [18_760_001n, 18_780_000n],
      [18_780_001n, 18_790_000n],
    ]);
    expect(r2.events).toBe(3); // LENS, FRESH, NEWBORN
    expect(kvGet(CURSOR_KEY)).toBe('18790000');

    // every launch in range exactly once, each scanned exactly once
    const inRange = chainEvents.filter((e) => e.blockNumber >= 18_690_000n && e.blockNumber <= 18_790_000n);
    expect(count('select count(*) n from launches')).toBe(inRange.length);
    for (const e of inRange) {
      expect(getLaunch(e.token)).toMatchObject({ source: 'chain', block_number: Number(e.blockNumber) });
      expect(count('select count(*) n from scan_runs where token = ?', e.token)).toBe(1);
    }
    expect(lines).toHaveLength(inRange.length);

    // a third pass at the same moment: nothing new, nothing rescanned, nothing printed
    const r3 = await new Watcher({ onLine: (l) => lines.push(l) }).tick();
    expect(r3).toMatchObject({ events: 0, scanned: 0 });
    expect(count('select count(*) n from scan_runs')).toBe(inRange.length);
  });

  it('a failed read keeps the cursor; the next tick reads the same blocks again', async () => {
    head = 18_740_000n;
    await new Watcher({ onLine: quiet }).tick();
    head = 18_745_000n;
    failNextFetch = 1;
    const w = new Watcher({ onLine: quiet });
    const r = await w.tick();
    expect(r.errors).toBe(1);
    expect(kvGet(CURSOR_KEY)).toBe('18740000');
    await w.tick();
    expect(fetchCalls.slice(-2)).toEqual([
      [18_740_001n, 18_745_000n],
      [18_740_001n, 18_745_000n],
    ]);
    expect(kvGet(CURSOR_KEY)).toBe('18745000');
  });

  it('a batch is stored with its cursor or not at all', async () => {
    head = 18_740_000n;
    brokenOnce = chainEvents.find((e) => e.token === byName('HYPERS').token)!;
    const w = new Watcher({ onLine: quiet });
    const r = await w.tick();
    // the broken event made the second batch roll back: SOCIETY's batch is kept, HYPERS's batch is not
    expect(r.errors).toBe(1);
    expect(kvGet(CURSOR_KEY)).toBe('18709999');
    expect(getLaunch(byName('HYPERS').token)).toBeUndefined();
    await w.tick();
    expect(kvGet(CURSOR_KEY)).toBe('18740000');
    expect(getLaunch(byName('HYPERS').token)).toMatchObject({ source: 'chain' });
    expect(count('select count(*) n from launches')).toBe(3);
  });

  it('an API-only token is stored with source api, scanned, and confirmed later without a double', async () => {
    head = 18_740_000n;
    const lens = byName('LENS'); // its event is at block 18,761,765: not read yet
    vi.mocked(api.listTokens).mockResolvedValue([lens.card]);
    const w = new Watcher({ onLine: quiet });
    const r1 = await w.tick();
    expect(r1.apiOnly).toBe(1);
    expect(getLaunch(lens.token)).toMatchObject({ source: 'chain' }); // the scan read its event from the block the API names
    expect(count('select count(*) n from scan_runs where token = ?', lens.token)).toBe(1);

    head = 18_790_000n;
    await w.tick();
    expect(count('select count(*) n from launches where token = ?', lens.token)).toBe(1);
    expect(count('select count(*) n from scan_runs where token = ?', lens.token)).toBe(1);
  });

  it('a token only the API lists, with no event found, stays source api', async () => {
    head = 18_740_000n;
    const lens = byName('LENS');
    vi.mocked(api.listTokens).mockResolvedValue([lens.card]);
    vi.mocked(events.fetchLaunchEvents).mockResolvedValue([]);
    await new Watcher({ onLine: quiet }).tick();
    expect(getLaunch(lens.token)).toMatchObject({ source: 'api', block_number: null });
    expect(count('select count(*) n from signals where token = ?', lens.token)).toBe(1);
  });

  it('--since-blocks starts that far back from the head, ignoring the saved cursor', async () => {
    head = 18_740_000n;
    await new Watcher({ onLine: quiet }).tick();
    head = 18_790_000n;
    fetchCalls.length = 0;
    const r = await new Watcher({ sinceBlocks: 5_000, onLine: quiet }).tick();
    expect(fetchCalls[0]).toEqual([18_785_001n, 18_790_000n]);
    expect(r.events).toBe(1); // NEWBORN
  });

  it('--once prints every token it scans and leaves no batch behind', async () => {
    head = 18_790_000n;
    vi.mocked(events.startBlock).mockResolvedValue(18_000_000n);
    const lines: string[] = [];
    const [r] = await new Watcher({ once: true, onLine: (l) => lines.push(l) }).run();
    expect(r!.toBlock).toBe(18_790_000n);
    expect(kvGet(CURSOR_KEY)).toBe('18790000');
    // SOCIETY, HYPERS, OBELISK, LENS, FRESH, NEWBORN launched in 18.0M-18.79M
    expect(r!.scanned).toBe(6);
    expect(lines).toHaveLength(6);
    expect(lines.filter((l) => l.startsWith('REFUSED'))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^REFUSED \$SOCIETY 0x322b\.\.37e6: bundles 50% \(4 wallets\)$/)]),
    );
  });

  it('tailing prints a token when first seen and when its status changes, not on every rescan', async () => {
    const newborn = byName('NEWBORN');
    head = 18_790_000n;
    vi.mocked(events.startBlock).mockResolvedValue(18_785_000n);
    const lines: string[] = [];
    const w = new Watcher({ onLine: (l) => lines.push(l) });
    await w.tick();
    expect(lines).toEqual(['SKIP $BULLISH 0x3f5d..9891: 0 holders (< 20), bundles pending: launch window not indexed yet']);

    vi.setSystemTime(new Date((newborn.launchedAt + 600) * 1000)); // rescanned: the reasons change, the status does not
    const r = await w.tick();
    expect(r.scanned).toBe(1);
    expect(lines).toHaveLength(1);

    vi.setSystemTime(new Date((newborn.launchedAt + 3700) * 1000)); // the hour is over
    await w.tick();
    expect(lines.slice(1)).toEqual(['REFUSED $BULLISH 0x3f5d..9891: 0 holders (< 20) 1h after launch']);
    expect(count('select count(*) n from scan_runs where token = ?', newborn.token)).toBe(3);
  });
});

describe('Watcher: API budget', () => {
  it('a launch the newest list does not show yet waits for its first scan, but not forever', async () => {
    const newborn = byName('NEWBORN');
    const other = byName('NIO');
    head = 18_790_000n;
    vi.mocked(events.startBlock).mockResolvedValue(18_785_000n);
    vi.mocked(api.listTokens).mockImplementation(async (o) => ((o?.page ?? 1) === 1 ? [other.card] : []));
    const w = new Watcher({ onLine: quiet });
    const r1 = await w.tick();
    // the list answers and does not show NEWBORN: the indexer is behind, no detail or trades call is spent on it
    expect(r1.newLaunches).toBe(1);
    expect(count('select count(*) n from signals where token = ?', newborn.token)).toBe(0);
    expect(vi.mocked(api.getToken).mock.calls.filter(([t]) => t.toLowerCase() === newborn.token)).toHaveLength(0);

    vi.setSystemTime(new Date(Date.now() + (SCAN_RULES.firstScanDelaySec + 1) * 1000));
    await w.tick();
    expect(count('select count(*) n from signals where token = ?', newborn.token)).toBe(1);
  });

  it('dueTokens: a listed launch is scanned at once, deferral is opt-in', async () => {
    const newborn = byName('NEWBORN');
    head = 18_790_000n;
    vi.mocked(events.startBlock).mockResolvedValue(18_785_000n);
    await new Watcher({ onLine: quiet }).ingest({ fromBlock: null, toBlock: null, events: 0, newLaunches: 0, apiOnly: 0, scanned: 0, pass: 0, refused: 0, skip: 0, builder: 0, errors: 0 });
    const nowSec = Math.floor(Date.now() / 1000);
    const base = { nowSec, latestBlock: Number(head) };
    const tokens = (p: Parameters<typeof dueTokens>[0]): string[] => dueTokens(p).map((d) => d.token);
    expect(tokens({ ...base, listed: new Set() })).toContain(newborn.token);
    expect(tokens({ ...base, listed: new Set(), deferUnlisted: true })).not.toContain(newborn.token);
    expect(tokens({ ...base, listed: new Set([newborn.token]), deferUnlisted: true })).toContain(newborn.token);
    expect(tokens({ ...base, nowSec: nowSec + SCAN_RULES.firstScanDelaySec, listed: new Set(), deferUnlisted: true })).toContain(newborn.token);
  });

  it('reads the newest list past page 1 once a minute, so a rescan needs no detail call', async () => {
    const newborn = byName('NEWBORN');
    head = 18_790_000n;
    vi.mocked(events.startBlock).mockResolvedValue(18_785_000n);
    const nowSec = (): number => Math.floor(Date.now() / 1000);
    // page 1: 100 newer launches, refused on sight (10% fee tier) so they are final; page 2 holds NEWBORN
    const filler = (i: number) => ({
      ...newborn.card,
      address: `0x${(i + 1).toString(16).padStart(40, '0')}` as typeof newborn.card.address,
      launchedAt: nowSec() - 30,
      totalFeePips: 100_000,
    });
    const page1 = Array.from({ length: 100 }, (_, i) => filler(i));
    const pages: number[] = [];
    vi.mocked(api.listTokens).mockImplementation(async (o) => {
      const page = o?.page ?? 1;
      pages.push(page);
      return page === 1 ? page1 : page === 2 ? [newborn.card] : [];
    });
    vi.mocked(api.getToken).mockImplementation(async (t) => (t.toLowerCase() === newborn.token ? newborn.card : null));
    vi.mocked(api.getTrades).mockImplementation(async (t) => (t.toLowerCase() === newborn.token ? newborn.trades : []));
    const w = new Watcher({ onLine: quiet });
    await w.tick();
    expect(pages).toEqual([1, 2]); // page 2 came back short: nothing older to read
    for (let i = 0; i < 3; i++) await w.tick(); // 30 scans a tick: the 100 newer launches go first
    expect(pages).toEqual([1, 2, 1, 1, 1]);
    expect(count('select count(*) n from signals where token = ?', newborn.token)).toBe(1);
    const detailCalls = (): number => vi.mocked(api.getToken).mock.calls.filter(([t]) => t.toLowerCase() === newborn.token).length;
    const before = detailCalls();

    // 2 minutes later NEWBORN is rescanned from its page 2 card: listed cadence, no detail call
    vi.setSystemTime(new Date(Date.now() + 121_000));
    pages.length = 0;
    await w.tick();
    expect(pages).toEqual([1, 2]);
    expect((db().prepare('select scanned_at s from signals where token = ?').get(newborn.token) as { s: number }).s).toBe(nowSec());
    expect(detailCalls()).toBe(before);

    // inside the same minute the deeper pages are not read again
    vi.setSystemTime(new Date(Date.now() + 5_000));
    pages.length = 0;
    await w.tick();
    expect(pages).toEqual([1]);
  });
});
