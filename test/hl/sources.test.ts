/**
 * The Hyperliquid data sources: the parsers on answers shaped like the real
 * ones, and the polite client (pacing per host, back-off on 429, never throws).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getJson, hostBlocked, setHttpTestHooks } from '../../src/hl/http.js';
import {
  coreSpotMeta,
  dexTokens,
  geckoNewPools,
  parseBidDepth,
  parseDexProfiles,
  parseDexTokens,
  parseGeckoInfo,
  parseGeckoPools,
  parsePoolLogs,
  ALGEBRA_POOL,
  parseSpotMeta,
  parseTokenDetails,
  toSec,
} from '../../src/hl/sources.js';
import { CORE, dexPairs, EVM, geckoInfo, geckoNewPools as poolsFixture, l2Book, makeFetch, NOW, poolLogs, spotMeta, tokenDetails, WHYPE } from './mock.js';

let clock = 0;
const slept: number[] = [];
beforeEach(() => {
  clock = 1_000_000;
  slept.length = 0;
  setHttpTestHooks({
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setHttpTestHooks(null);
});

describe('parsers', () => {
  it('GeckoTerminal new pools: the new token (never WHYPE), pool, launch time, liquidity, volume and trades', () => {
    const c = parseGeckoPools(poolsFixture());
    expect(c.map((x) => x.address)).toEqual([EVM.good, EVM.thin, EVM.copy, EVM.old]);
    const good = c[0]!;
    expect(good).toMatchObject({ chain: 'hyperevm', symbol: 'GOOD', name: 'Good Builder', createdAt: NOW - 3600, source: 'geckoterminal', dex: 'hyperswap-v2' });
    expect(good.market).toMatchObject({ liquidityUsd: 42000.12, volume24hUsd: 25000.5, trades24h: 100, marketCapUsd: null, fdvUsd: 120000.5 });
    expect(parseGeckoPools({ data: [] })).toEqual([]);
    expect(parseGeckoPools('garbage')).toEqual([]);
  });

  it('GeckoTerminal token info: links, holders, top 10, honeypot; unknown stays null', () => {
    const i = parseGeckoInfo(geckoInfo({ honeypot: 'no' }))!;
    expect(i.links).toMatchObject({ website: 'https://good.example/', twitter: 'https://x.com/goodbuilder', telegram: null });
    expect(i).toMatchObject({ holders: 320, top10Pct: 31.5, honeypot: false });
    const none = parseGeckoInfo(geckoInfo({ website: null, twitter: null, holders: null, top10: null }))!;
    expect(none).toMatchObject({ holders: null, top10Pct: null, honeypot: null });
    expect(none.links.website).toBeNull();
    expect(parseGeckoInfo({})).toBeNull();
  });

  it('DexScreener pairs: deepest pair, earliest creation, links merged; only DexScreener pages on the Hyperliquid chains', () => {
    const m = parseDexTokens(dexPairs('hyperevm', [EVM.good], { github: 'https://github.com/good/builder' }));
    const d = m.get(EVM.good)!;
    expect(d.createdAt).toBe(NOW - 3600);
    expect(d.market).toMatchObject({ liquidityUsd: 45000.5, volume24hUsd: 30000.25, trades24h: 120 });
    expect(d.market.dexscreenerUrl).toMatch(/^https:\/\/dexscreener\.com\/hyperevm\/0xcccc/);
    expect(d.links.twitter).toBe('https://x.com/goodbuilder');
    expect(d.links.others).toContain('https://github.com/good/builder');
    const evil = parseDexTokens([{ ...dexPairs('hyperevm', [EVM.thin])[0], url: 'https://evil.example/x' }]);
    expect(evil.get(EVM.thin)!.market.dexscreenerUrl).toBeNull();
  });

  it('DexScreener profiles: only hyperevm and hyperliquid tokens, with their links', () => {
    const c = parseDexProfiles([
      { chainId: 'solana', tokenAddress: 'So1111', links: [] },
      { chainId: 'hyperevm', tokenAddress: EVM.profile.toUpperCase().replace('0X', '0x'), description: 'x', links: [{ label: 'Website', url: 'https://p.example' }, { type: 'twitter', url: 'https://x.com/p' }] },
      { chainId: 'hyperliquid', tokenAddress: CORE.fresh, links: [] },
      { chainId: 'hyperevm', tokenAddress: 'not-an-address' },
    ]);
    expect(c.map((x) => [x.chain, x.address])).toEqual([
      ['hyperevm', EVM.profile],
      ['hypercore', CORE.fresh],
    ]);
    expect(c[0]!.links).toMatchObject({ website: 'https://p.example/', twitter: 'https://x.com/p' });
  });

  it('HyperEVM pool logs: v2 pair and v3 pool addresses, both tokens, the factory', () => {
    expect(parsePoolLogs(poolLogs(100))).toEqual([
      { pool: '0x000000000000000000000000000000000000dd01', factory: '0xfac0000000000000000000000000000000000001', tokens: [EVM.rpcNew, WHYPE], block: 100 },
      { pool: '0x000000000000000000000000000000000000dd02', factory: '0xfac0000000000000000000000000000000000002', tokens: [WHYPE, EVM.rpcEstablished], block: 100 },
    ]);
    expect(parsePoolLogs([{ topics: [], data: '0x' }, 'x'])).toEqual([]);
    const algebra = parsePoolLogs([
      {
        address: '0xfac0000000000000000000000000000000000003',
        topics: [ALGEBRA_POOL, `0x${EVM.rpcNew.slice(2).padStart(64, '0')}`, `0x${WHYPE.slice(2).padStart(64, '0')}`],
        data: `0x${'dd03'.padStart(64, '0')}`,
        blockNumber: '0x10',
      },
    ]);
    expect(algebra).toEqual([{ pool: '0x000000000000000000000000000000000000dd03', factory: '0xfac0000000000000000000000000000000000003', tokens: [EVM.rpcNew, WHYPE], block: 16 }]);
  });

  it('HyperCore spot metadata, token details and the order book', () => {
    const t = parseSpotMeta(spotMeta([{ index: 1344, name: 'BACKKK', tokenId: CORE.fresh }]));
    expect(t.find((x) => x.name === 'BACKKK')).toMatchObject({ index: 1344, tokenId: CORE.fresh, coin: '@1244', dayVolumeUsd: 12000.5, markPx: 0.5 });
    const d = parseTokenDetails(tokenDetails(NOW - 7200, 98.8))!;
    expect(d.deployTime).toBe(NOW - 7200);
    expect(d.topGenesisPct).toBe(98.8);
    expect(parseTokenDetails(null)).toBeNull();
    expect(parseBidDepth(l2Book(6000))).toBeCloseTo(6000, 0);
    expect(parseBidDepth({ levels: [[], [{ px: '1', sz: '1' }]] })).toBe(0);
    expect(toSec('2026-12-04T20:07:50.316584084')).toBe(Math.floor(Date.parse('2026-12-04T20:07:50.316Z') / 1000));
  });
});

describe('the polite client', () => {
  it('paces one host, backs off after a 429 (Retry-After) and never throws', async () => {
    let n = 0;
    const { fn, calls } = makeFetch((url) => {
      n += 1;
      if (n === 2) return new Response('slow down', { status: 429, headers: { 'retry-after': '30' } });
      return url.includes('new_pools') ? poolsFixture() : {};
    });
    vi.stubGlobal('fetch', fn);
    expect((await geckoNewPools('hyperevm'))!.length).toBe(4);
    expect(await geckoNewPools('hyperevm')).toBeNull(); // 429
    expect(slept.some((ms) => ms >= 6000)).toBe(true); // the second call waited for the gap
    expect(hostBlocked('https://api.geckoterminal.com/x')).toBe(true);
    expect(await geckoNewPools('hyperevm')).toBeNull(); // still backing off: no request at all
    expect(calls.length).toBe(2);
    clock += 31_000;
    expect((await geckoNewPools('hyperevm'))!.length).toBe(4);
  });

  it('a network error or bad JSON is a failed result, not an exception', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNRESET');
    });
    const r = await getJson('https://api.dexscreener.com/x');
    expect(r.ok).toBe(false);
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 200 }));
    clock += 600_000;
    const b = await getJson('https://api.dexscreener.com/y');
    expect(b).toMatchObject({ ok: false });
    expect(await dexTokens('hyperevm', [])).toEqual(new Map());
  });

  it('a 500 from the info API (a token still being deployed) does not stop the other info calls', async () => {
    let first = true;
    const { fn } = makeFetch((_url, body) => {
      if (first) {
        first = false;
        return new Response('err', { status: 500 });
      }
      return (body as { type: string }).type === 'spotMetaAndAssetCtxs' ? spotMeta([{ index: 1300, name: 'AAA', tokenId: CORE.good }]) : null;
    });
    vi.stubGlobal('fetch', fn);
    expect(await coreSpotMeta()).toBeNull();
    expect(hostBlocked('https://api.hyperliquid.xyz/info')).toBe(false);
    expect((await coreSpotMeta())!.some((t) => t.name === 'AAA')).toBe(true);
  });
});
