/**
 * The Hyperliquid watcher end to end on mocked HTTP: discovery on both
 * chains, dedupe, the checks, storage in hl_signals, the builder check with
 * the token's links, and the isolation from the trading agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { candidateSignals, signalByToken } from '../../src/agent/signals.js';
import { db, kvGet, useTestDb } from '../../src/db.js';
import { setHttpTestHooks } from '../../src/hl/http.js';
import { getHl, hlKey, parseJson } from '../../src/hl/store.js';
import { builderLinks, CORE_PENDING_KEY, EVM_CURSOR_KEY, HlWatcher } from '../../src/hl/watcher.js';
import { CORE, dexPairs, EVM, geckoInfo, geckoNewPools, l2Book, makeFetch, NOW, poolLogs, spotMeta, tokenDetails } from './mock.js';

let now = NOW;
let coreFreshReady = false;
const lines: string[] = [];

let rpcCalls: Array<{ method: string; params: unknown[] }> = [];
const LATEST = 53_000_000;

function route(url: string, body: unknown): unknown {
  if (url === 'https://rpc.hyperliquid.xyz/evm') {
    const b = body as { method: string; params: unknown[] };
    rpcCalls.push(b);
    if (b.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: 1, result: `0x${LATEST.toString(16)}` };
    if (b.method === 'eth_getLogs') return { jsonrpc: '2.0', id: 1, result: poolLogs(LATEST - 10) };
  }
  if (url.includes('/networks/hyperevm/new_pools')) return geckoNewPools();
  const info = /\/networks\/(hyperevm|hyperliquid)\/tokens\/(0x[0-9a-f]+)\/info$/.exec(url);
  if (info) {
    if (info[2] === EVM.thin) return geckoInfo({ holders: 12 });
    return geckoInfo();
  }
  if (url.includes('/token-profiles/latest/v1')) return [{ chainId: 'hyperevm', tokenAddress: EVM.profile, links: [{ label: 'Website', url: 'https://p.example' }] }];
  if (url.includes('/token-boosts/latest/v1')) return [];
  const dex = /\/tokens\/v1\/(hyperevm|hyperliquid)\/(.+)$/.exec(url);
  if (dex) {
    const tokens = dex[2]!.split(',');
    if (tokens.includes(EVM.profile)) return dexPairs('hyperevm', [EVM.profile], { createdAt: NOW - 9 * 86_400 });
    if (tokens.includes(EVM.rpcEstablished)) return dexPairs('hyperevm', [EVM.rpcEstablished], { createdAt: NOW - 90 * 86_400 });
    return dexPairs(dex[1] as 'hyperevm' | 'hyperliquid', tokens.filter((t) => t !== EVM.thin && t !== EVM.copy), { github: 'https://github.com/goodbuilder/good' });
  }
  if (url === 'https://api.hyperliquid.xyz/info') {
    const b = body as { type: string; tokenId?: string; coin?: string };
    if (b.type === 'spotMetaAndAssetCtxs') {
      return spotMeta([
        { index: 1301, name: 'CGOOD', tokenId: CORE.good },
        { index: 1302, name: 'CFRESH', tokenId: CORE.fresh },
      ]);
    }
    if (b.type === 'tokenDetails') {
      if (b.tokenId === CORE.fresh) return coreFreshReady ? tokenDetails(NOW - 3 * 86_400, 20) : null;
      return tokenDetails(NOW - 3600, 25);
    }
    if (b.type === 'l2Book') return l2Book(9000);
  }
  return undefined;
}

beforeEach(() => {
  useTestDb();
  now = NOW;
  coreFreshReady = false;
  lines.length = 0;
  rpcCalls = [];
  setHttpTestHooks({ now: () => now * 1000, sleep: async () => undefined });
  vi.stubGlobal('fetch', makeFetch(route).fn);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setHttpTestHooks(null);
});

const watcher = () => new HlWatcher({ nowSec: () => now, onLine: (l) => lines.push(l) });
const row = (chain: 'hyperevm' | 'hypercore', a: string) => getHl(hlKey(chain, a));

describe('HlWatcher', () => {
  it('discovers, checks and stores both chains in hl_signals, never in signals', async () => {
    const r = await watcher().tick();
    expect(r.errors).toBe(0);
    // from the chain: a brand-new token (not on DexScreener yet) and an established one that only got a new pool;
    // GOOD, THIN, HYPE (copycat) from GeckoTerminal; OLDIE and the DexScreener profile are older than a day
    expect(r.discovered).toEqual({ hyperevm: 4, hypercore: 1 });
    expect(r.old).toBe(3);
    expect(row('hyperevm', EVM.rpcNew)).toMatchObject({ source: 'hyperevm_rpc', pool: '0x000000000000000000000000000000000000dd01', created_at: NOW });
    expect(row('hyperevm', EVM.rpcEstablished)!.status).toBe('old');
    // first run: the last 300 blocks in one small eth_getLogs range, both pool events in one filter
    const logs = rpcCalls.find((c) => c.method === 'eth_getLogs')!;
    expect(logs.params[0]).toMatchObject({ fromBlock: `0x${(LATEST - 300).toString(16)}`, toBlock: `0x${LATEST.toString(16)}` });
    expect(kvGet(EVM_CURSOR_KEY)).toBe(String(LATEST));
    expect(row('hyperevm', EVM.old)!.status).toBe('old');
    expect(row('hyperevm', EVM.profile)!.status).toBe('old');

    const good = row('hyperevm', EVM.good)!;
    expect(good.status).toBe('pass');
    expect(good.score).toBeGreaterThanOrEqual(60);
    expect(parseJson<string[]>(good.reasons)).toEqual(['liquidity $45k', 'volume $30k in 24 h (120 trades)', '320 holders', 'top 10 hold 31.5%', 'links: website, X']);
    const thin = row('hyperevm', EVM.thin)!;
    expect(thin.status).toBe('skip');
    expect(parseJson<string[]>(thin.reasons)).toEqual(['thin liquidity $1.5k (needs $10k)', 'low volume $800 in 24 h (needs $5k)', 'only 12 holders (needs 50)']);
    expect(row('hyperevm', EVM.copy)!.status).toBe('refused');
    expect(parseJson<string[]>(row('hyperevm', EVM.copy)!.reasons)).toEqual(['copies the name of a known asset (HYPE)']);

    const cgood = row('hypercore', CORE.good)!;
    expect(cgood).toMatchObject({ status: 'pass', coin: '@1201', symbol: 'CGOOD', created_at: NOW - 3600 });
    expect(parseJson<string[]>(cgood.reasons)![0]).toBe('$9k of bids within 2%');

    // the token still in its deploy auction waits in the pending list, not in the table
    expect(row('hypercore', CORE.fresh)).toBeUndefined();
    expect(Object.keys(JSON.parse(kvGet(CORE_PENDING_KEY)!) as object)).toEqual([CORE.fresh]);

    // the builder check ran on the passes, with the token's links (GitHub found, no token here: unknown)
    const after = row('hyperevm', EVM.good)!;
    expect(after.github_url).toBe('https://github.com/goodbuilder/good');
    expect(after.builder_verdict).toBe('unknown');
    expect(row('hypercore', CORE.good)!.github_url).toBe('https://github.com/goodbuilder/good');

    // nothing reaches the table the agent reads
    expect((db().prepare('select count(*) n from signals').get() as { n: number }).n).toBe(0);
    expect(candidateSignals(NOW, true, 86_400)).toEqual([]);
    expect(candidateSignals(NOW, false, 86_400)).toEqual([]);
    expect(signalByToken(EVM.good)).toBeUndefined();
    expect(lines.some((l) => l.startsWith('PASS') && l.includes('$GOOD hyperevm'))).toBe(true);
  });

  it('dedupes across ticks and stores a pending HyperCore token once it trades, launched when first seen trading', async () => {
    const w = watcher();
    await w.tick();
    const n1 = (db().prepare('select count(*) n from hl_signals').get() as { n: number }).n;
    now += 200;
    coreFreshReady = true;
    const r = await w.tick();
    expect(r.discovered).toEqual({ hyperevm: 0, hypercore: 1 });
    expect((db().prepare('select count(*) n from hl_signals').get() as { n: number }).n).toBe(n1 + 1);
    // deployed 3 days ago, tradeable only now: not 'old', launch = now
    expect(row('hypercore', CORE.fresh)).toMatchObject({ created_at: now });
    expect(row('hypercore', CORE.fresh)!.status).not.toBe('old');
    expect(JSON.parse(kvGet(CORE_PENDING_KEY)!)).toEqual({});
  });

  it('a pending failure is rescanned and refused after the window; pass and refused are final', async () => {
    const w = watcher();
    await w.tick();
    expect(row('hyperevm', EVM.thin)!.status).toBe('skip');
    now = NOW + 3 * 3600;
    await w.tick();
    expect(row('hyperevm', EVM.thin)!.status).toBe('refused');
    expect(parseJson<string[]>(row('hyperevm', EVM.thin)!.reasons)![0]).toMatch(/2h after launch$/);
  });

  it('never throws when every API fails', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('network down');
    });
    const r = await watcher().tick();
    expect(r.errors).toBeGreaterThan(0);
    expect(r.scanned).toBe(0);
  });

  it('hands the builder check the links in the Montra link shape, GitHub links included', () => {
    const l = builderLinks({ website: 'https://a.example', twitter: 'https://x.com/a', telegram: null, discord: null, others: ['https://github.com/a/b', 'https://docs.a.example'], description: 'd' });
    expect(l).toEqual({
      description: 'd',
      website: 'https://a.example',
      twitter: 'https://x.com/a',
      telegram: null,
      discord: null,
      extra: 'https://github.com/a/b https://docs.a.example',
      github: ['https://github.com/a/b'],
    });
  });
});
