/**
 * A fake of the three public APIs the Hyperliquid watcher reads (GeckoTerminal,
 * DexScreener, the Hyperliquid info API), shaped like their real answers
 * (sampled read-only on 2026-12-07). No test ever touches the network.
 */
export const NOW = 1_796_660_000; // 2026-12-07, unix seconds
export const iso = (sec: number): string => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');

export const EVM = {
  good: '0xaaaa000000000000000000000000000000000001',
  thin: '0xaaaa000000000000000000000000000000000002',
  copy: '0xaaaa000000000000000000000000000000000003',
  old: '0xaaaa000000000000000000000000000000000004',
  profile: '0xaaaa000000000000000000000000000000000005',
  rpcNew: '0xaaaa000000000000000000000000000000000006',
  rpcEstablished: '0xaaaa000000000000000000000000000000000007',
} as const;
export const WHYPE = '0x5555555555555555555555555555555555555555';
export const CORE = {
  fresh: '0x1ed0d4f4d3ddde3c8da891478c6cb11b',
  good: '0x2ed0d4f4d3ddde3c8da891478c6cb11b',
  older: '0x3ed0d4f4d3ddde3c8da891478c6cb11b',
} as const;

function pool(addr: string, token: string, symbol: string, createdAt: number, reserve: string | null, vol24: string, buys: number, sells: number) {
  return {
    id: `hyperevm_${addr}`,
    type: 'pool',
    attributes: {
      address: addr,
      name: `${symbol} / WHYPE`,
      pool_created_at: iso(createdAt),
      base_token_price_usd: '0.0012',
      quote_token_price_usd: '59.1',
      fdv_usd: '120000.5',
      market_cap_usd: null,
      reserve_in_usd: reserve,
      volume_usd: { m5: '0', h1: '1200.5', h24: vol24 },
      transactions: { h24: { buys, sells, buyers: 10, sellers: 8 } },
    },
    relationships: {
      base_token: { data: { id: `hyperevm_${token}`, type: 'token' } },
      quote_token: { data: { id: `hyperevm_${WHYPE}`, type: 'token' } },
      dex: { data: { id: 'hyperswap-v2', type: 'dex' } },
    },
  };
}

const token = (address: string, symbol: string, name = symbol) => ({ id: `hyperevm_${address}`, type: 'token', attributes: { address, name, symbol, decimals: 18 } });

export const geckoNewPools = () => ({
  data: [
    pool('0xbbbb000000000000000000000000000000000001', EVM.good, 'GOOD', NOW - 3600, '42000.12', '25000.5', 60, 40),
    pool('0xbbbb000000000000000000000000000000000002', EVM.thin, 'THIN', NOW - 3600, '1500.0', '800.0', 5, 3),
    pool('0xbbbb000000000000000000000000000000000003', EVM.copy, 'HYPE', NOW - 3600, '90000.0', '50000.0', 90, 80),
    pool('0xbbbb000000000000000000000000000000000004', EVM.old, 'OLDIE', NOW - 5 * 86_400, '90000.0', '50000.0', 90, 80),
  ],
  included: [token(EVM.good, 'GOOD', 'Good Builder'), token(EVM.thin, 'THIN'), token(EVM.copy, 'HYPE'), token(EVM.old, 'OLDIE'), token(WHYPE, 'WHYPE', 'Wrapped HYPE')],
});

export const geckoInfo = (opts: { website?: string | null; twitter?: string | null; holders?: number | null; top10?: string | null; honeypot?: string } = {}) => ({
  data: {
    id: 'x',
    type: 'token',
    attributes: {
      websites: opts.website === null ? [] : [opts.website ?? 'https://good.example'],
      twitter_handle: opts.twitter === undefined ? 'goodbuilder' : opts.twitter,
      telegram_handle: null,
      discord_url: null,
      description: 'A real project.',
      holders: { count: opts.holders === undefined ? 320 : opts.holders, distribution_percentage: opts.top10 === null ? null : { top_10: opts.top10 ?? '31.5', '11_30': '20' } },
      is_honeypot: opts.honeypot ?? 'unknown',
    },
  },
});

/** DexScreener /tokens/v1 pairs for the given tokens. */
export function dexPairs(chain: 'hyperevm' | 'hyperliquid', tokens: string[], opts: { github?: string; createdAt?: number } = {}) {
  return tokens.map((t, i) => ({
    chainId: chain,
    dexId: chain === 'hyperevm' ? 'hyperswap' : 'hyperliquid',
    url: `https://dexscreener.com/${chain}/0xcccc${String(i).padStart(chain === 'hyperevm' ? 36 : 28, '0')}`,
    pairAddress: `0xcccc${String(i).padStart(chain === 'hyperevm' ? 36 : 28, '0')}`,
    baseToken: { address: t, name: `Token ${i}`, symbol: `TK${i}` },
    quoteToken: { address: WHYPE, symbol: 'WHYPE' },
    priceUsd: '0.0012',
    txns: { h24: { buys: 70, sells: 50 } },
    volume: { h24: 30000.25, h1: 2000 },
    liquidity: chain === 'hyperevm' ? { usd: 45000.5 } : undefined,
    fdv: 150000,
    marketCap: 150000,
    pairCreatedAt: (opts.createdAt ?? NOW - 3600) * 1000,
    info: {
      websites: [{ url: 'https://good.example', label: 'Website' }],
      socials: [{ type: 'twitter', url: 'https://x.com/goodbuilder' }, ...(opts.github ? [{ type: 'github', url: opts.github }] : [])],
    },
  }));
}

export const spotMeta = (tokens: Array<{ index: number; name: string; tokenId: string }>) => [
  {
    tokens: [{ name: 'USDC', index: 0, tokenId: '0x6d1e7cde53ba9467b783cb7c530ce054', szDecimals: 8, weiDecimals: 8, evmContract: null }, ...tokens.map((t) => ({ ...t, szDecimals: 2, weiDecimals: 8, evmContract: null, fullName: null }))],
    universe: tokens.map((t) => ({ tokens: [t.index, 0], name: `@${t.index - 100}`, index: t.index - 100, isCanonical: false })),
  },
  tokens.map((t) => ({ coin: `@${t.index - 100}`, dayNtlVlm: '12000.5', markPx: '0.5', circulatingSupply: '1000000.0', totalSupply: '1000000.0' })),
];

export const tokenDetails = (deployTime: number, deployerShare: number) => ({
  name: 'X',
  maxSupply: '1000000.0',
  circulatingSupply: '1000000.0',
  genesis: {
    userBalances: [
      ['0x44093620b0cdb06d9b28e4f84b74c7f9cc8bee68', String(deployerShare * 10_000)],
      ['0xffffffffffffffffffffffffffffffffffffffff', String((100 - deployerShare) * 10_000)],
    ],
    existingTokenBalances: [],
    blacklistUsers: [],
  },
  deployer: '0x44093620b0cdb06d9b28e4f84b74c7f9cc8bee68',
  deployTime: new Date(deployTime * 1000).toISOString().replace('Z', '123456'),
});

export const l2Book = (bidUsdNearMid: number) => ({
  coin: '@1',
  levels: [
    [{ px: '0.5', sz: String(bidUsdNearMid / 0.5), n: 1 }, { px: '0.1', sz: '1000000', n: 1 }],
    [{ px: '0.501', sz: '5000', n: 1 }],
  ],
});

export type Route = (url: string, body: unknown) => unknown | Response | undefined;

/** A fetch mock: each call goes to `route` with the URL and the parsed JSON body (info API POSTs). */
export function makeFetch(route: Route) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
    calls.push({ url, body });
    const out = route(url, body);
    if (out instanceof Response) return out;
    if (out === undefined) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fn, calls };
}

const word = (a: string): string => `0x${a.slice(2).padStart(64, '0')}`;
export const PAIR_CREATED = '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9';
export const POOL_CREATED = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118';

/** eth_getLogs answer: a v2 pair of a brand-new token with WHYPE, a v3 pool of an established token with WHYPE. */
export const poolLogs = (block: number) => [
  {
    address: '0xfac0000000000000000000000000000000000001',
    topics: [PAIR_CREATED, word(EVM.rpcNew), word(WHYPE)],
    data: `0x${'dd01'.padStart(64, '0')}${'1'.padStart(64, '0')}`,
    blockNumber: `0x${block.toString(16)}`,
  },
  {
    address: '0xfac0000000000000000000000000000000000002',
    topics: [POOL_CREATED, word(WHYPE), word(EVM.rpcEstablished), word('0xbb8')],
    data: `0x${'3c'.padStart(64, '0')}${'dd02'.padStart(64, '0')}`,
    blockNumber: `0x${block.toString(16)}`,
  },
];
