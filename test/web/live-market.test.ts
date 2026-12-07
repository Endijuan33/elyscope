/**
 * The live market cache of the web process: current market caps from a mocked
 * Montra API, the multiple since the scan, "unknown" for anything not fresh,
 * quiet failures, bounded API use, and the project's X link. No network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  return { ...actual, publicClient: chain };
});

import { db, now, useTestDb } from '../../src/db.js';
import type { ApiToken } from '../../src/montra/api.js';
import { buildersJson, callMarketCaps, liveFeedTokens, marketNow, signalsJson, stateJson } from '../../src/web/data.js';
import { LiveMarket, marketMultiple, safeXUrl, setLiveMarket, type FeedToken, type LiveMarketApi } from '../../src/web/live-market.js';
import { insertSignal, sampleRows, T } from '../posting/fixtures.js';

vi.stubGlobal(
  'fetch',
  vi.fn(async () => {
    throw new Error('network is off in tests');
  }),
);

const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;

function card(token: string, marketCapUsd: number | null, twitter: string | null = null): ApiToken {
  return {
    address: token as `0x${string}`,
    name: `Token ${token.slice(-4)}`,
    symbol: `T${token.slice(-4)}`,
    marketCapUsd,
    links: { description: null, website: null, twitter, telegram: null, discord: null, extra: null, github: [] },
  } as unknown as ApiToken;
}

interface FakeApi extends LiveMarketApi {
  list: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  maxInFlight: () => number;
}

/** A mocked API: list pages from `pages`, single tokens from `details`. */
function fakeApi(pages: Array<ApiToken[] | null | Error>, details: Record<string, ApiToken | null | Error> = {}, delayMs = 0): FakeApi {
  let inFlight = 0;
  let max = 0;
  const list = vi.fn(async (opts: { page: number }) => {
    const p = pages[opts.page - 1];
    if (p instanceof Error) throw p;
    return p === undefined ? [] : p;
  });
  const get = vi.fn(async (token: string) => {
    inFlight += 1;
    max = Math.max(max, inFlight);
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const d = details[token.toLowerCase()];
      if (d instanceof Error) throw d;
      return d ?? null;
    } finally {
      inFlight -= 1;
    }
  });
  return {
    listTokens: list as unknown as LiveMarketApi['listTokens'],
    getToken: get as unknown as LiveMarketApi['getToken'],
    list,
    get,
    maxInFlight: () => max,
  };
}

const feedOf = (tokens: string[], linksKnown = true): (() => FeedToken[]) => () => tokens.map((token) => ({ token, linksKnown }));

beforeAll(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterAll(() => {
  setLiveMarket(null);
  vi.restoreAllMocks();
});

describe('safeXUrl: only a real x.com or twitter.com profile link', () => {
  it('accepts profile links and normalizes them to https://x.com/<handle>', () => {
    expect(safeXUrl('https://x.com/HypersELY')).toBe('https://x.com/HypersELY');
    expect(safeXUrl('https://twitter.com/hermesliquid')).toBe('https://x.com/hermesliquid');
    expect(safeXUrl('https://www.twitter.com/hermes_liquid/')).toBe('https://x.com/hermes_liquid');
    expect(safeXUrl('https://mobile.x.com/Nio_montra')).toBe('https://x.com/Nio_montra');
    expect(safeXUrl('  https://x.com/pumpcat2026?s=11  ')).toBe('https://x.com/pumpcat2026');
    expect(safeXUrl('https://X.COM/abc#top')).toBe('https://x.com/abc');
  });

  it('refuses anything else', () => {
    for (const bad of [
      null,
      undefined,
      42,
      '',
      '@hermesliquid',
      'hermesliquid',
      'x.com/hermesliquid',
      'http://x.com/hermesliquid',
      'https://x.com/',
      'https://x.com/i/web/status/1',
      'https://x.com/hermes/status/123',
      'https://x.com/home',
      'https://x.com/intent',
      'https://x.com/this_handle_is_way_too_long',
      'https://x.com/bad-handle',
      'https://x.com.evil.example/hermes',
      'https://evilx.com/hermes',
      'https://user:pw@x.com/hermes',
      'https://x.com:8443/hermes',
      'javascript:alert(1)//x.com/a',
      'https://t.me/hermes',
      `https://x.com/${'a'.repeat(300)}`,
    ]) {
      expect(safeXUrl(bad), String(bad)).toBeNull();
    }
  });
});

describe('marketMultiple: now over at scan', () => {
  it('divides and keeps 4 significant digits', () => {
    expect(marketMultiple(24_000, 10_000)).toBe(2.4);
    expect(marketMultiple(5_000, 10_000)).toBe(0.5);
    expect(marketMultiple(10_000, 10_000)).toBe(1);
    expect(marketMultiple(1, 3)).toBe(0.3333);
    expect(marketMultiple(1_234_567, 1_000)).toBe(1235);
  });

  it('is null when either side is unknown, zero, negative or not a number', () => {
    expect(marketMultiple(null, 10_000)).toBeNull();
    expect(marketMultiple(10_000, null)).toBeNull();
    expect(marketMultiple('unknown', 10_000)).toBeNull();
    expect(marketMultiple(10_000, 'unknown')).toBeNull();
    expect(marketMultiple(10_000, 0)).toBeNull();
    expect(marketMultiple(0, 10_000)).toBeNull();
    expect(marketMultiple(-5, 10_000)).toBeNull();
    expect(marketMultiple(Number.NaN, 10_000)).toBeNull();
    expect(marketMultiple(Number.POSITIVE_INFINITY, 10_000)).toBeNull();
    expect(marketMultiple('24000', '10000')).toBeNull();
  });
});

describe('LiveMarket: the in-memory cache', () => {
  let clock = 1_800_000_000;
  const nowSec = (): number => clock;
  beforeEach(() => {
    clock = 1_800_000_000;
  });

  it('reads the newest list once and serves the market cap without calling the API again', async () => {
    const a = addr(1);
    const b = addr(2);
    const api = fakeApi([[card(a, 12_000), card(b, 3_000)]]);
    const m = new LiveMarket({ api, feed: feedOf([a, b]), nowSec });
    expect(m.quote(a)).toBeNull();
    const stats = await m.refresh();
    expect(stats).toMatchObject({ listCalls: 1, detailCalls: 0, failed: 0 });
    expect(api.list).toHaveBeenCalledWith({ sort: 'new', limit: 100, page: 1 });
    expect(m.quote(a)).toEqual({ marketCapUsd: 12_000, at: clock });
    expect(m.quote(b.toUpperCase().replace('0X', '0x'))).toEqual({ marketCapUsd: 3_000, at: clock });
    expect(api.get).not.toHaveBeenCalled();
    expect(m.refreshedAt).toBe(clock);
  });

  it('reads single tokens only for feed tokens the list missed, at most 4 at a time and within the budget', async () => {
    const listed = addr(1);
    const missing = Array.from({ length: 30 }, (_, i) => addr(100 + i));
    const details = Object.fromEntries(missing.map((t, i) => [t, card(t, 1_000 + i)]));
    const api = fakeApi([[card(listed, 5_000), card(addr(999), 1)]], details, 5);
    const m = new LiveMarket({ api, feed: feedOf([listed, ...missing]), nowSec, detailBudget: 20 });
    const stats = await m.refresh();
    expect(stats.detailCalls).toBe(20);
    expect(api.get).toHaveBeenCalledTimes(20);
    expect(api.maxInFlight()).toBeLessThanOrEqual(4);
    expect(api.maxInFlight()).toBeGreaterThan(1);
    // A short list page means there is no next page to read.
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalledWith(listed);
    // Not in the feed: never read on its own, but its list value is kept.
    expect(api.get).not.toHaveBeenCalledWith(addr(999));
    expect(m.quote(addr(999))?.marketCapUsd).toBe(1);

    // The next refresh reads the ones not read yet first.
    clock += 60;
    api.get.mockClear();
    await m.refresh();
    const second = api.get.mock.calls.map((c) => c[0] as string);
    expect(second.slice(0, 10).sort()).toEqual(missing.slice(20).sort());
  });

  it('reads a further list page only while feed tokens are missing, and at most maxListPages', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => card(addr(1_000 + i), 100 + i));
    const page2 = Array.from({ length: 100 }, (_, i) => card(addr(2_000 + i), 200 + i));
    const page3 = Array.from({ length: 100 }, (_, i) => card(addr(3_000 + i), 300 + i));

    const covered = fakeApi([page1, page2, page3]);
    await new LiveMarket({ api: covered, feed: feedOf([addr(1_000), addr(1_050)]), nowSec }).refresh();
    expect(covered.list).toHaveBeenCalledTimes(1);

    const deeper = fakeApi([page1, page2, page3]);
    const m = new LiveMarket({ api: deeper, feed: feedOf([addr(1_000), addr(2_005)]), nowSec });
    await m.refresh();
    expect(deeper.list).toHaveBeenCalledTimes(2);
    expect(m.quote(addr(2_005))?.marketCapUsd).toBe(205);

    // A page that covers none of the missing tokens ends the paging; then single reads.
    const old = fakeApi([page1, page2, page3], { [addr(9_000)]: card(addr(9_000), 7) });
    const m2 = new LiveMarket({ api: old, feed: feedOf([addr(9_000)]), nowSec, maxListPages: 3 });
    await m2.refresh();
    expect(old.list).toHaveBeenCalledTimes(2);
    expect(old.get).toHaveBeenCalledTimes(1);
    expect(m2.quote(addr(9_000))?.marketCapUsd).toBe(7);
  });

  it('a value older than staleAfterSec is unknown; the peak since start is kept', async () => {
    const a = addr(1);
    const api = fakeApi([[card(a, 10_000)]]);
    const m = new LiveMarket({ api, feed: feedOf([a]), nowSec, staleAfterSec: 300 });
    await m.refresh();
    api.list.mockResolvedValueOnce([card(a, 40_000)]);
    clock += 60;
    await m.refresh();
    api.list.mockResolvedValueOnce([card(a, 25_000)]);
    clock += 60;
    await m.refresh();
    expect(m.quote(a)?.marketCapUsd).toBe(25_000);
    expect(m.peak(a)).toBe(40_000);

    // The API goes away: the last value is served until it is stale, then unknown.
    api.list.mockResolvedValue(null);
    clock += 300;
    await m.refresh();
    expect(m.quote(a)?.marketCapUsd).toBe(25_000);
    clock += 1;
    expect(m.quote(a)).toBeNull();
    expect(m.peak(a)).toBe(40_000);
  });

  it('a card without a market cap does not overwrite a value or count as fresh', async () => {
    const a = addr(1);
    const api = fakeApi([[card(a, null)]]);
    const m = new LiveMarket({ api, feed: feedOf([a]), nowSec });
    await m.refresh();
    expect(m.quote(a)).toBeNull();
    expect(m.peak(a)).toBeNull();
  });

  it('API errors and timeouts are quiet: no throw, nothing invented', async () => {
    const a = addr(1);
    const b = addr(2);
    const api = fakeApi([new Error('timeout')], { [a]: new Error('socket hang up'), [b]: null });
    const m = new LiveMarket({ api, feed: feedOf([a, b]), nowSec });
    const stats = await m.refresh();
    expect(stats.failed).toBe(3);
    expect(m.quote(a)).toBeNull();
    expect(m.quote(b)).toBeNull();

    // A detail answer for another token is not stored under the asked one.
    const c = addr(3);
    const wrong = fakeApi([[]], { [c]: card(addr(4), 99) });
    const m2 = new LiveMarket({ api: wrong, feed: feedOf([c]), nowSec });
    await m2.refresh();
    expect(m2.quote(c)).toBeNull();

    // A feed that cannot be read is a skipped refresh, not a crash.
    const broken = new LiveMarket({
      api,
      feed: () => {
        throw new Error('database is locked');
      },
      nowSec,
    });
    await expect(broken.refresh()).resolves.toMatchObject({ listCalls: 0, detailCalls: 0 });
  });

  it('a refresh that is still running is joined, not started twice', async () => {
    const a = addr(1);
    const api = fakeApi([[]], { [a]: card(a, 5) }, 20);
    const m = new LiveMarket({ api, feed: feedOf([a]), nowSec });
    const [s1, s2] = await Promise.all([m.refresh(), m.refresh()]);
    expect(s1).toBe(s2);
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('reads the project links once per token when they are not stored, and keeps only a valid X link', async () => {
    const a = addr(1);
    const b = addr(2);
    const c = addr(3);
    const api = fakeApi([[card(a, 10), card(b, 20), card(c, 30)]], {
      [a]: card(a, 11, 'https://twitter.com/alpha_token'),
      [b]: card(b, 21, 'https://evil.example/x.com/beta'),
    });
    const m = new LiveMarket({
      api,
      feed: () => [
        { token: a, linksKnown: false },
        { token: b, linksKnown: false },
        { token: c, linksKnown: true },
      ],
      nowSec,
    });
    await m.refresh();
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(m.xUrl(a)).toBe('https://x.com/alpha_token');
    expect(m.xUrl(b)).toBeNull();
    expect(m.xUrl(c)).toBeNull();
    expect(m.quote(a)?.marketCapUsd).toBe(11);
    clock += 60;
    api.get.mockClear();
    await m.refresh();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('forgets tokens that left the feed and were not seen for an hour', async () => {
    const a = addr(1);
    const b = addr(2);
    const api = fakeApi([[card(a, 1), card(b, 2)]]);
    let feed = [a, b];
    const m = new LiveMarket({ api, feed: () => feed.map((token) => ({ token, linksKnown: true })), nowSec, forgetAfterSec: 3600 });
    await m.refresh();
    expect(m.size).toBe(2);
    feed = [a];
    api.list.mockResolvedValue([card(a, 1)]);
    clock += 3601;
    await m.refresh();
    expect(m.size).toBe(1);
    expect(m.peak(b)).toBeNull();
  });

  it('start runs a refresh at once and then on the interval; stop ends it', async () => {
    vi.useFakeTimers();
    try {
      const a = addr(1);
      const api = fakeApi([[card(a, 1)]]);
      const m = new LiveMarket({ api, feed: feedOf([a]), intervalMs: 60_000 });
      m.start();
      m.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.list).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.list).toHaveBeenCalledTimes(2);
      m.stop();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(api.list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('/signals.json and /builders.json with the live cache', () => {
  const at = now();
  const SUPPLY = '1000000000000000000000000000'; // 1e9 whole tokens

  beforeEach(() => {
    useTestDb();
    const rows = sampleRows(at);
    const withCap = (rawJson: string, cap: number | null, supply: string | null = null): string =>
      JSON.stringify({ ...JSON.parse(rawJson), card: { marketCapUsd: cap, supply, burned: supply ? '0' : null } });
    insertSignal({ ...rows.good, raw_json: withCap(rows.good.raw_json, 10_000, SUPPLY) });
    insertSignal({ ...rows.noGithub, raw_json: withCap(rows.noGithub.raw_json, null), scanned_at: at - 10 });
    insertSignal({ ...rows.redFlag, raw_json: withCap(rows.redFlag.raw_json, 8_000), scanned_at: at - 20 });
    const launch = db().prepare(`insert into launches (token, launched_at, source, api_json, first_seen_at) values (?, ?, 'api', ?, ?)`);
    // good: a detail card with an X link; noGithub: a list card without links; redFlag: a broken row.
    launch.run(T.good, at - 600, JSON.stringify({ links: { twitter: 'https://twitter.com/zelysium' }, raw: { metadataUri: 'ipfs://x' } }), at - 600);
    launch.run(T.noGithub, at - 600, JSON.stringify({ links: { twitter: null }, raw: {} }), at - 600);
    launch.run(T.redFlag, at - 600, '{not json', at - 600);
  });

  afterEach(() => setLiveMarket(null));

  it('without a cache (another process, or a fresh start): MCap now and the multiple are unknown, the stored X link is served', () => {
    setLiveMarket(null);
    const out = signalsJson({ status: 'all', limit: 100 });
    expect(out.liveMarket).toBe('unknown');
    const good = out.signals.find((s) => s.token === T.good)!;
    expect(good.numbers).toMatchObject({ marketCapUsd: 10_000, marketCapNowUsd: 'unknown', multiple: 'unknown', mcapNowAt: 'unknown', peakMultiple: 'unknown' });
    expect(good.xUrl).toBe('https://x.com/zelysium');
    const red = out.signals.find((s) => s.token === T.redFlag)!;
    expect(red.xUrl).toBeNull();
    expect(marketNow(T.good, 10_000)).toEqual({
      marketCapNowUsd: 'unknown',
      callMarketCapUsd: 'unknown',
      multipleBase: 'scan',
      multiple: 'unknown',
      mcapNowAt: 'unknown',
      peakMultiple: 'unknown',
    });
  });

  it('liveFeedTokens: the latest scans, with whether the stored card has the project links', () => {
    expect(liveFeedTokens(100)).toEqual([
      { token: T.good, linksKnown: true },
      { token: T.noGithub, linksKnown: false },
      { token: T.redFlag, linksKnown: false },
    ]);
    expect(liveFeedTokens(2)).toHaveLength(2);
  });

  it('with the cache: MCap now, the multiple, when it was read, the peak and the live X link', async () => {
    const api = fakeApi([[card(T.good, 24_000), card(T.noGithub, 5_000), card(T.redFlag, 4_000)]], {
      [T.noGithub]: card(T.noGithub, 5_000, 'https://x.com/nogithub_token'),
    });
    const live = new LiveMarket({ api, feed: () => liveFeedTokens(100) });
    setLiveMarket(live);
    await live.refresh();
    // noGithub and redFlag have no stored links: read once each.
    expect(api.get).toHaveBeenCalledWith(T.noGithub);
    expect(api.get).not.toHaveBeenCalledWith(T.good);

    const out = signalsJson({ status: 'all', limit: 100 });
    expect(out.liveMarket).toMatchObject({ since: live.startedAt, refreshSec: 60, staleAfterSec: 300 });
    const good = out.signals.find((s) => s.token === T.good)!;
    expect(good.numbers).toMatchObject({ marketCapUsd: 10_000, marketCapNowUsd: 24_000, multipleBase: 'scan', multiple: 2.4, peakMultiple: 2.4 });
    expect(typeof good.numbers.mcapNowAt).toBe('number');
    expect(good.xUrl).toBe('https://x.com/zelysium');
    const red = out.signals.find((s) => s.token === T.redFlag)!;
    expect(red.numbers).toMatchObject({ marketCapUsd: 8_000, marketCapNowUsd: 4_000, multipleBase: 'scan', multiple: 0.5 });
    // The scan stored no market cap: the multiple stays unknown, MCap now is still shown.
    const noGh = out.signals.find((s) => s.token === T.noGithub)!;
    expect(noGh.numbers).toMatchObject({ marketCapUsd: 'unknown', marketCapNowUsd: 5_000, multipleBase: 'unknown', multiple: 'unknown', peakMultiple: 'unknown' });
    expect(noGh.xUrl).toBe('https://x.com/nogithub_token');

    const b = buildersJson(100);
    const listed = b.builders.find((x) => x.token === T.good);
    expect(listed).toMatchObject({ marketCapUsd: 10_000, marketCapNowUsd: 24_000, multiple: 2.4, xUrl: 'https://x.com/zelysium' });
    expect(b.liveMarket).toMatchObject({ refreshSec: 60 });
  });

  /** A buy of `hype` HYPE for `tokens` whole tokens at `usd` per HYPE, after a call post (unless `call` is false). */
  function buy(token: string, hype: string, tokens: string, opts: { usd?: number | null; status?: string; dryRun?: number; call?: boolean } = {}): void {
    const d = db();
    const wei = (x: string): string => (BigInt(Math.round(Number(x) * 1e6)) * 10n ** 12n).toString();
    if (opts.call !== false) {
      d.prepare(`insert or ignore into posts (kind, ref, channel, dry_run, message_id, body, created_at) values ('call', ?, 'console', ?, null, 'call', ?)`).run(
        token,
        opts.dryRun ?? 1,
        at - 100,
      );
    }
    d.prepare(
      `insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, usd_per_hype, usd_source, tx_hash, status, reason)
       values (null, ?, 'buy', ?, ?, ?, ?, ?, 'test', null, ?, null)`,
    ).run(token, at - 90, opts.dryRun ?? 1, wei(hype), wei(tokens), opts.usd === undefined ? 40 : opts.usd, opts.status ?? 'simulated');
  }

  it('callMarketCaps: the lowest market cap at the agent calls, from the buy fill and the stored supply', () => {
    // 0.1 HYPE for 1,000,000 tokens at $40: $0.000004 a token, times 1e9 tokens = $4,000.
    buy(T.good, '0.1', '1000000');
    // A later buy at twice the price: $8,000. The lowest call wins.
    buy(T.good, '0.1', '500000');
    // Not counted: a failed buy, a buy in the other mode, a buy without a USD rate.
    buy(T.good, '0.1', '10000000', { status: 'failed' });
    buy(T.good, '0.1', '10000000', { dryRun: 0 });
    buy(T.good, '0.1', '10000000', { usd: null });
    const caps = callMarketCaps([T.good, T.noGithub, T.redFlag], 'dry_run');
    expect(caps.get(T.good)).toBeCloseTo(4_000, 6);

    // No call post: no call market cap, even with a buy.
    buy(T.noGithub, '0.1', '1000000', { call: false });
    // No supply stored anywhere (the launch row is broken JSON): not derivable, never guessed.
    buy(T.redFlag, '0.1', '1000000');
    const again = callMarketCaps([T.good, T.noGithub, T.redFlag], 'dry_run');
    expect(again.has(T.noGithub)).toBe(false);
    expect(again.has(T.redFlag)).toBe(false);

    // The supply can come from the stored API card when the scan did not keep it; burned is taken off.
    db()
      .prepare(`update launches set api_json = ? where token = ?`)
      .run(JSON.stringify({ supply: SUPPLY, burned: '500000000000000000000000000', links: {} }), T.redFlag);
    expect(callMarketCaps([T.redFlag], 'dry_run').get(T.redFlag)).toBeCloseTo(2_000, 6);
  });

  it('the multiple is from the lowest call when there was one, else from the scan; the open position shows it too', async () => {
    buy(T.good, '0.1', '1000000'); // call market cap $4,000
    db()
      .prepare(
        `insert into positions (token, opened_at, closed_at, status, dry_run, cost_wei, tokens_bought, tokens_left, proceeds_wei, builder_verdict)
         values (?, ?, null, 'open', 1, '100000000000000000', '1000000000000000000000000', '1000000000000000000000000', '0', 'ok')`,
      )
      .run(T.good, at - 90);
    const api = fakeApi([[card(T.good, 24_000), card(T.redFlag, 4_000)]]);
    const live = new LiveMarket({ api, feed: () => liveFeedTokens(100), detailBudget: 0 });
    setLiveMarket(live);
    await live.refresh();

    const out = signalsJson({ status: 'all', limit: 100 });
    const good = out.signals.find((s) => s.token === T.good)!;
    expect(good.numbers.multipleBase).toBe('call');
    expect(good.numbers.callMarketCapUsd).toBeCloseTo(4_000, 6);
    expect(good.numbers.multiple).toBe(6);
    expect(good.numbers.peakMultiple).toBe(6);
    const red = out.signals.find((s) => s.token === T.redFlag)!;
    expect(red.numbers).toMatchObject({ multipleBase: 'scan', callMarketCapUsd: 'unknown', multiple: 0.5 });

    const b = buildersJson(100).builders.find((x) => x.token === T.good)!;
    expect(b).toMatchObject({ multipleBase: 'call', multiple: 6 });

    const st = await stateJson();
    const pos = st.positions.open.find((p) => p.token === T.good)!;
    expect(pos).toMatchObject({ marketCapNowUsd: 24_000, multipleBase: 'call', multiple: 6 });
  });
});
