/**
 * The holdings figures of /state.json and /trades.json: what the agent bought, the
 * market cap at the call and now, what went in, what it is worth now, the result in
 * HYPE, USD and percent, and how far each position is from the take-profit. Computed
 * from a seeded database, a mocked sell quote and a mocked live market cache. Also:
 * every token the agent called or holds is always in the live cache's feed, first.
 * No network, no chain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const chain = vi.hoisted(() => ({
  getBalance: vi.fn(async () => {
    throw new Error('no chain in tests');
  }),
  readContract: vi.fn(async () => {
    throw new Error('no chain in tests');
  }),
  simulateContract: vi.fn(async () => {
    throw new Error('no chain in tests');
  }),
}));

/** Sell quotes per token (HYPE wei for all its tokens left); a missing token has no quote. */
const quotes = vi.hoisted(() => new Map<string, bigint>());

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  return { ...actual, publicClient: chain };
});

vi.mock('../../src/ledger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/ledger.js')>();
  return { ...actual, sellValueWei: vi.fn(async (token: string) => quotes.get(token.toLowerCase()) ?? null) };
});

import { db, now, useTestDb } from '../../src/db.js';
import type { ApiToken } from '../../src/montra/api.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { clearQuoteMemoForTest, entryMultiple, fillMarketCapUsd, liveFeedTokens, positionFigures, stateJson, tradesJson } from '../../src/web/data.js';
import { LiveMarket, setLiveMarket, type LiveMarketApi } from '../../src/web/live-market.js';
import { EXIT_RULES_SINCE, plainExitReason } from '../../src/web/plain.js';
import { insertSignal, sampleRows } from '../posting/fixtures.js';

vi.stubGlobal(
  'fetch',
  vi.fn(async () => {
    throw new Error('network is off in tests');
  }),
);

const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
/** Whole amounts to 18-decimal base units, exact. */
const units = (x: string): string => {
  const [i, f = ''] = x.split('.') as [string, string?];
  return (BigInt(i) * 10n ** 18n + BigInt((f + '0'.repeat(18)).slice(0, 18))).toString();
};
const TX = (n: number): string => `0x${n.toString(16).padStart(64, 'a')}`;

const A = addr(0xa1); // open, called at $4,000, now $6,000, sell quote 0.2 HYPE
const B = addr(0xb2); // parked, called at $10,000, now $5,000, no sell quote: market cap estimate
const C = addr(0xc3); // take-profit done at 3x, moonbag kept
const D = addr(0xd4); // closed under the old rules (stop loss)
const E = addr(0xe5); // open, nothing known: no call, no supply, no market cap, no quote
const F = addr(0xf6); // called 2 days ago, never bought
const G = addr(0x97); // called 20 days ago, never bought
const SUPPLY = units('1000000000'); // 1e9 whole tokens
const USD = 40;

function card(token: string, marketCapUsd: number | null): ApiToken {
  return {
    address: token as `0x${string}`,
    name: `Token ${token.slice(-4)}`,
    symbol: `T${token.slice(-4)}`,
    marketCapUsd,
    links: { description: null, website: null, twitter: null, telegram: null, discord: null, extra: null, github: [] },
  } as unknown as ApiToken;
}

function fakeApi(list: ApiToken[], details: Record<string, ApiToken> = {}) {
  const get = vi.fn(async (token: string) => details[token.toLowerCase()] ?? null);
  const listTokens = vi.fn(async (o: { page: number }) => (o.page === 1 ? list : []));
  return { api: { listTokens: listTokens as unknown as LiveMarketApi['listTokens'], getToken: get as unknown as LiveMarketApi['getToken'] }, get, listTokens };
}

let at = now();

function seed(): void {
  at = now();
  const d = db();
  const base = sampleRows(at).good;
  const signal = (token: string, symbol: string, supply: string | null, scannedAt = at - 3600) =>
    insertSignal({
      ...base,
      token,
      name: `${symbol} Token`,
      symbol,
      scanned_at: scannedAt,
      raw_json: JSON.stringify({ card: { marketCapUsd: 3_500, supply, burned: supply ? '0' : null } }),
    });
  signal(A, 'AAA', SUPPLY);
  signal(B, 'BBB', SUPPLY);
  signal(C, 'CCC', SUPPLY);
  signal(D, 'DDD', SUPPLY);
  signal(E, 'EEE', null);
  // The latest scans of the launch feed.
  for (let i = 0; i < 5; i++) signal(addr(0x1000 + i), `NEW${i}`, null, at - i);

  const call = (token: string, mcap: number | null, when: number) =>
    d
      .prepare(`insert into decisions (at, token, action, stage, reason, data_json, dry_run) values (?, ?, 'buy', 'post', 'call posted before the buy', ?, 1)`)
      .run(when, token, JSON.stringify({ postId: 1, entryMcapUsd: mcap }));
  call(A, 4_000, at - 7200);
  call(B, 10_000, at - 5 * 86400);
  call(C, 2_000, at - 86400);
  call(D, 5_000, EXIT_RULES_SINCE - 7200);
  call(F, 3_000, at - 2 * 86400);
  call(G, 3_000, at - 20 * 86400);

  const pos = d.prepare(
    `insert into positions (token, opened_at, closed_at, status, dry_run, cost_wei, tokens_bought, tokens_left, proceeds_wei, tp_done, exit_reason, builder_verdict, parked_at)
     values (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'none', ?)`,
  );
  const tenth = units('0.1');
  const million = units('1000000');
  const pA = Number(pos.run(A, at - 7100, null, 'open', tenth, million, million, '0', '[]', null, null).lastInsertRowid);
  pos.run(B, at - 4 * 86400, null, 'parked', tenth, million, million, '0', '[]', null, at - 86400);
  const pC = Number(
    pos.run(C, at - 86000, at - 100, 'closed', tenth, million, units('100000'), units('0.11'), '[3]', 'take profit 3x (the initial + 10%), moonbag kept: 100,000 tokens', null)
      .lastInsertRowid,
  );
  pos.run(D, EXIT_RULES_SINCE - 7000, EXIT_RULES_SINCE - 3600, 'closed', tenth, million, '0', units('0.06'), '[]', 'stop loss -35%', null);
  pos.run(E, at - 600, null, 'open', tenth, million, million, '0', '[]', null, null);

  const trade = d.prepare(
    `insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, usd_per_hype, usd_source, tx_hash, status, reason)
     values (?, ?, ?, ?, 1, ?, ?, ?, 'test', ?, 'simulated', null)`,
  );
  trade.run(pA, A, 'buy', at - 7100, tenth, million, USD, TX(1));
  trade.run(pC, C, 'buy', at - 86000, tenth, million, USD, TX(2));
  trade.run(pC, C, 'sell', at - 100, units('900000'), units('0.11'), USD, TX(3));

  quotes.clear();
  quotes.set(A, BigInt(units('0.2')));
  quotes.set(C, BigInt(units('0.03')));
}

beforeAll(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterAll(() => {
  setLiveMarket(null);
  setHypeUsdForTest(undefined);
  vi.restoreAllMocks();
});

beforeEach(async () => {
  useTestDb();
  seed();
  clearQuoteMemoForTest();
  setHypeUsdForTest({ usd: USD, source: 'test source', at: Date.now() });
  const { api } = fakeApi([card(A, 6_000), card(B, 5_000), card(C, 15_000), card(D, 1_000)]);
  const live = new LiveMarket({ api, feed: () => liveFeedTokens(100) });
  setLiveMarket(live);
  await live.refresh();
});

describe('/state.json holdings', () => {
  it('an open position: market cap at the call and now, invested, worth now, result and take-profit progress', async () => {
    const st = await stateJson();
    const a = st.positions.held.find((p) => p.token === A)!;
    expect(a).toMatchObject({
      status: 'open',
      callMcapUsd: 4_000,
      mcapNowUsd: 6_000,
      multipleFromCall: 1.5,
      investedHype: '0.1',
      investedUsd: '4.00',
      valueHype: '0.2',
      valueUsd: '8.00',
      valueEstimated: false,
      pnlHype: '0.1',
      pnlUsd: '4.00',
      pnlPct: 100,
      takeProfitProgress: { targetMultiple: 3, multiple: 2, progress: 0.6667, basis: 'sell_quote', reached: false },
      buyTxUrl: expect.stringContaining(TX(1)),
    });
    // The open list (open and parked, oldest first) carries the same figures.
    expect(st.positions.open.find((p) => p.token === A)).toMatchObject({ pnlUsd: '4.00', multipleFromCall: 1.5 });
  });

  it('a parked position without a sell quote: value and progress estimated from the market cap, and flagged', async () => {
    const st = await stateJson();
    const b = st.positions.held.find((p) => p.token === B)!;
    // Entry: 0.1 HYPE for 1,000,000 tokens of 1e9 = 100 HYPE market cap. Now $5,000 / $40 = 125 HYPE: 1.25x.
    expect(b).toMatchObject({
      status: 'parked',
      callMcapUsd: 10_000,
      mcapNowUsd: 5_000,
      multipleFromCall: 0.5,
      valueHype: '0.125',
      valueUsd: '5.00',
      valueEstimated: true,
      pnlHype: '0.025',
      pnlPct: 25,
      takeProfitProgress: { multiple: 1.25, basis: 'market_cap', reached: false },
    });
    expect(typeof b.parkedAt).toBe('number');
  });

  it('a moonbag: the take-profit is reached, the tokens kept are valued, realized and total results apart', async () => {
    const st = await stateJson();
    const c = st.positions.held.find((p) => p.token === C)!;
    expect(c).toMatchObject({
      status: 'moonbag',
      tokensLeft: '100000',
      valueHype: '0.03',
      proceedsHype: '0.11',
      pnlHype: '0.04',
      pnlPct: 40,
      realizedPnlHype: '0.01',
      realizedPnlUsd: '0.40',
      realizedPnlPct: 10,
      exitReason: 'Took profit at 3x, moonbag kept',
      oldRules: false,
      takeProfitProgress: { targetMultiple: 3, multiple: 3, progress: 1, basis: 'sell_quote', reached: true },
    });
    // Sold 900,000 tokens for 0.11 HYPE at $40: 1.2222e-7 HYPE x 1e9 tokens x 40.
    expect(c.soldMcapUsd).toBeCloseTo(4_888.89, 2);
    // A moonbag is not an open position: it takes no slot and is not in the open list.
    expect(st.positions.open.some((p) => p.token === C)).toBe(false);
    expect(st.positions.moonbagCount).toBe(1);
  });

  it('nothing known stays "unknown", never 0', async () => {
    const st = await stateJson();
    const e = st.positions.held.find((p) => p.token === E)!;
    expect(e).toMatchObject({
      callMcapUsd: 'unknown',
      mcapNowUsd: 'unknown',
      multipleFromCall: 'unknown',
      investedHype: '0.1',
      valueHype: 'unknown',
      valueUsd: 'unknown',
      pnlHype: 'unknown',
      pnlUsd: 'unknown',
      pnlPct: 'unknown',
      soldMcapUsd: 'unknown',
      takeProfitProgress: { multiple: 'unknown', progress: 'unknown', basis: 'unknown' },
    });
    // One open position has no value: the total is unknown, and the count says how many do.
    expect(st.summary).toMatchObject({ valueHype: 'unknown', unrealizedPnlHype: 'unknown', valuedCount: 2, openCount: 2, parkedCount: 1, moonbagCount: 1 });
  });

  it('the summary: invested, worth now, unrealized and realized results in HYPE, USD and percent', async () => {
    quotes.set(E, BigInt(units('0.05')));
    const st = await stateJson();
    expect(st.summary).toMatchObject({
      usdPerHype: USD,
      walletSimulated: true,
      openCount: 2,
      parkedCount: 1,
      moonbagCount: 1,
      investedHype: '0.3',
      investedUsd: '12.00',
      valueHype: '0.375',
      valueUsd: '15.00',
      valuedCount: 3,
      valueEstimated: true,
      unrealizedPnlHype: '0.075',
      unrealizedPnlUsd: '3.00',
      unrealizedPnlPct: 25,
      moonbagValueHype: '0.03',
      moonbagValueUsd: '1.20',
      realizedPnlHype: '-0.03',
      realizedPnlUsd: '-1.20',
      closedCount: 2,
      wins: 1,
    });
    // Held: newest buy first.
    expect(st.positions.held.map((p) => p.token)).toEqual([E, A, C, B]);
  });

  it('closed trades: newest first, bought and sold market caps, realized result and the reason in plain words', async () => {
    const st = await stateJson();
    expect(st.positions.closed.map((p) => p.token)).toEqual([C, D]);
    const d = st.positions.closed[1]!;
    expect(d).toMatchObject({
      status: 'closed',
      callMcapUsd: 5_000,
      mcapNowUsd: 1_000,
      multipleFromCall: 0.2,
      valueHype: '0',
      realizedPnlHype: '-0.04',
      realizedPnlUsd: '-1.60',
      realizedPnlPct: -40,
      pnlHype: '-0.04',
      exitReason: 'Sold under old rules: stop loss at -35%',
      oldRules: true,
      soldMcapUsd: 'unknown',
      takeProfitProgress: { reached: false, multiple: 'unknown' },
    });
  });
});

describe('/trades.json figures', () => {
  it('every trade carries its position figures and the market cap at its own fill', async () => {
    const t = await tradesJson({ mode: 'dry_run', limit: 100, before: null });
    const buyA = t.trades.find((x) => x.token === A && x.side === 'buy')!;
    expect(buyA).toMatchObject({
      positionStatus: 'open',
      callMcapUsd: 4_000,
      mcapNowUsd: 6_000,
      multipleFromCall: 1.5,
      investedHype: '0.1',
      investedUsd: '4.00',
      valueHype: '0.2',
      valueUsd: '8.00',
      pnlHype: '0.1',
      pnlUsd: '4.00',
      pnlPct: 100,
      takeProfitProgress: { multiple: 2, progress: 0.6667 },
    });
    // 0.1 HYPE for 1,000,000 tokens of 1e9 at $40.
    expect(buyA.fillMcapUsd).toBeCloseTo(4_000, 6);
    const sellC = t.trades.find((x) => x.token === C && x.side === 'sell')!;
    expect(sellC).toMatchObject({ positionStatus: 'moonbag', callMcapUsd: 2_000, mcapNowUsd: 15_000, multipleFromCall: 7.5, pnlHype: '0.04' });
    expect(sellC.fillMcapUsd).toBeCloseTo(4_888.89, 2);
  });
});

describe('the pure figures', () => {
  it('entryMultiple and fillMarketCapUsd', () => {
    expect(entryMultiple(200n, 1_000n, 100n, 1_000n)).toBe(2);
    expect(entryMultiple(30n, 100n, 100n, 1_000n)).toBe(3);
    expect(entryMultiple(1n, 0n, 100n, 1_000n)).toBeNull();
    expect(fillMarketCapUsd(10n ** 17n, 10n ** 24n, 1e9, 40)).toBe(4_000);
    expect(fillMarketCapUsd(10n ** 17n, 10n ** 24n, null, 40)).toBeNull();
    expect(fillMarketCapUsd(10n ** 17n, 10n ** 24n, 1e9, null)).toBeNull();
    expect(fillMarketCapUsd(null, 10n ** 24n, 1e9, 40)).toBeNull();
  });

  it('positionFigures without a price or targets keeps every unknown as "unknown"', () => {
    const f = positionFigures(
      { cost_wei: units('0.1'), tokens_bought: units('1'), tokens_left: units('1'), proceeds_wei: '0', tp_done: '[]', status: 'open' },
      { quoteWei: BigInt(units('0.2')), usdPerHype: null, callMcapUsd: null, mcapNowUsd: null, circulating: null, targets: [] },
    );
    expect(f).toMatchObject({ valueHype: '0.2', valueUsd: 'unknown', investedUsd: 'unknown', pnlHype: '0.1', pnlUsd: 'unknown', pnlPct: 100, callMcapUsd: 'unknown', multipleFromCall: 'unknown' });
    expect(f.takeProfitProgress).toEqual({ targetMultiple: 'unknown', multiple: 2, progress: 'unknown', basis: 'sell_quote', reached: false });
  });

  it('plainExitReason: plain words for every exit', () => {
    expect(plainExitReason('take profit 3x (the initial + 10%), moonbag kept: 1,000 tokens', EXIT_RULES_SINCE + 1, true)).toBe('Took profit at 3x, moonbag kept');
    expect(plainExitReason('take profit 3x (the initial + 10%)', EXIT_RULES_SINCE + 1, false)).toBe('Took profit at 3x');
    expect(plainExitReason('stop loss -35%', EXIT_RULES_SINCE - 1, false)).toBe('Sold under old rules: stop loss at -35%');
    expect(plainExitReason('trailing stop', EXIT_RULES_SINCE - 1, false)).toBe('Sold under old rules: trailing stop');
    expect(plainExitReason('liquidity break', EXIT_RULES_SINCE - 1, false)).toBe('Sold under old rules: the pool could not take a bigger sale');
    expect(plainExitReason('void: the buy reverted on chain (0xabc), no tokens; its gas is the only cost', EXIT_RULES_SINCE + 1, false)).toBe(
      'The buy failed on chain, only the gas was spent',
    );
    expect(plainExitReason(null, EXIT_RULES_SINCE - 1, false)).toBe('Sold under old rules');
    expect(plainExitReason(null, EXIT_RULES_SINCE + 1, false)).toBe('Sold');
  });
});

describe('called and held tokens are always in the live market feed', () => {
  it('held first, then every bought token and the calls of the last 14 days, then the launch feed', () => {
    const feed = liveFeedTokens(100);
    const prio = (t: string) => feed.find((f) => f.token === t)?.priority;
    for (const t of [A, B, C, E]) expect(prio(t), t).toBe(2);
    expect(prio(D)).toBe(1); // bought and closed
    expect(prio(F)).toBe(1); // called 2 days ago, never bought
    // Called 20 days ago and never bought: not a priority any more (only in the feed as a scan, which it is not).
    expect(prio(G)).toBeUndefined();
    const found = feed.findIndex((f) => f.priority === 0);
    const firstFeed = found < 0 ? feed.length : found;
    expect(feed.slice(0, firstFeed).every((f) => (f.priority ?? 0) > 0)).toBe(true);
    expect(feed.slice(firstFeed).every((f) => f.priority === 0)).toBe(true);
    // Held before bought or called.
    const lastHeld = feed.map((f) => f.priority).lastIndexOf(2);
    expect(feed.slice(0, lastHeld + 1).every((f) => f.priority === 2)).toBe(true);
  });

  it('the limit caps only the launch feed: called and held tokens are never cut off', () => {
    const feed = liveFeedTokens(1);
    for (const t of [A, B, C, D, E, F]) expect(feed.some((f) => f.token === t), t).toBe(true);
    // The launch feed part (scans that are not a pass of the last 24 h) is capped at 1.
    const launchFeed = liveFeedTokens(100).filter((f) => f.priority === 0).length;
    expect(feed.filter((f) => f.priority === 0)).toHaveLength(Math.min(1, launchFeed));
    expect(liveFeedTokens(0).filter((f) => f.priority === 0)).toHaveLength(0);
  });

  it('the cache reads priority tokens the list missed first, with their own budget, so they never stay unknown', async () => {
    const newLaunches = Array.from({ length: 30 }, (_, i) => addr(0x2000 + i));
    const details: Record<string, ApiToken> = { [A]: card(A, 6_000), [B]: card(B, 5_000), [C]: card(C, 15_000), [D]: card(D, 1_000), [E]: card(E, 900), [F]: card(F, 2_500) };
    for (const t of newLaunches) details[t] = card(t, 100);
    // The list returns nothing: every token needs a single read. The launch feed alone would use the detail budget.
    const { api, get } = fakeApi([], details);
    const feed = () => [...liveFeedTokens(100), ...newLaunches.map((token) => ({ token, linksKnown: true, priority: 0 }))];
    const live = new LiveMarket({ api, feed, detailBudget: 5, priorityBudget: 20 });
    setLiveMarket(live);
    await live.refresh();
    const read = get.mock.calls.map((c) => String(c[0]));
    // Every priority token was read, held ones first, on top of the launch feed's 5.
    const priority = liveFeedTokens(100).filter((f) => (f.priority ?? 0) > 0).map((f) => f.token);
    expect(priority.length).toBeLessThanOrEqual(20);
    for (const t of priority) expect(read, t).toContain(t);
    expect(read.slice(0, 4).sort()).toEqual([A, B, C, E].sort());
    const feedTokens = new Set(feed().filter((f) => !f.priority).map((f) => f.token));
    expect(read.filter((t) => feedTokens.has(t))).toHaveLength(5);
    expect(live.quote(E)?.marketCapUsd).toBe(900);
    expect(live.quote(F)?.marketCapUsd).toBe(2_500);

    // A fresh priority value is not read again on the next refresh; the launch feed still is.
    get.mockClear();
    await live.refresh();
    const again = get.mock.calls.map((c) => String(c[0]));
    // (A priority token whose read failed, here a pass with no card in the fake API, is retried.)
    const fresh = priority.filter((t) => live.quote(t) !== null);
    expect(fresh.length).toBeGreaterThanOrEqual(6);
    expect(again.some((t) => fresh.includes(t))).toBe(false);
    expect(again.length).toBeGreaterThan(0);
  });
});
