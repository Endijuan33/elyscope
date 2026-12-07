/**
 * The free public data sources of the Hyperliquid watcher. Each fetcher is
 * paced and backs off through ./http.ts and never throws: a failed call comes
 * back as null (or an empty list) and the caller treats the data as unknown.
 * The parsers are pure and exported for the tests.
 *
 * - GeckoTerminal (https://api.geckoterminal.com/api/v2, keyless, about 30
 *   calls a minute, 429 earlier under bursts): new HyperEVM pools
 *   (/networks/hyperevm/new_pools) and token info (links, holders, top 10,
 *   honeypot flag) on the networks hyperevm and hyperliquid (HyperCore spot).
 * - DexScreener (https://api.dexscreener.com, keyless, 60 to 300 a minute):
 *   pairs per token (liquidity, volume, trades, links, pair creation time) on
 *   the chains hyperevm and hyperliquid, and the latest token profiles and
 *   boosts (projects that published links) as an extra discovery feed.
 * - Hyperliquid info API (POST https://api.hyperliquid.xyz/info, keyless,
 *   1200 weight a minute): spotMetaAndAssetCtxs (every HyperCore spot token
 *   and pair), tokenDetails (deploy time, deployer, genesis balances) and
 *   l2Book (order book depth).
 */
import { getJson } from './http.js';
import { HL_RULES } from './rules.js';
import { EMPTY_LINKS, EMPTY_MARKET, type CoreDetails, type HlCandidate, type HlLinks, type HlMarket, type HlTokenInfo } from './types.js';

export const GECKO = 'https://api.geckoterminal.com/api/v2';
export const DEXSCREENER = 'https://api.dexscreener.com';
export const HL_INFO = 'https://api.hyperliquid.xyz/info';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** A finite number from a number or a numeric string, else null (never 0 for missing). */
export function numOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(v.trim())) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** ISO time or epoch milliseconds -> unix seconds. */
export function toSec(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v > 1e12 ? v / 1000 : v);
  if (typeof v === 'string' && v.trim()) {
    // Hyperliquid deploy times have nanoseconds and no zone: UTC, trimmed to milliseconds.
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(/(\.\d{3})\d+$/, '$1')}Z`;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? Math.floor(t / 1000) : null;
  }
  return null;
}

export const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;
export const CORE_TOKEN_ID = /^0x[0-9a-f]{32}$/;

/** Quote assets on HyperEVM: when one is the pool's base token, the other side is the new token. */
const QUOTE_SYMBOLS = new Set(['whype', 'hype', 'usdc', 'usdt0', 'usd₮0', 'usdt', 'usdh', 'usde', 'khype', 'sthype', 'ueth', 'ubtc', 'feusd']);

/** An http(s) link, or null. Nothing else is kept. */
function httpUrl(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Merges two link sets: the first known value of each field wins, every other link is kept once. */
export function mergeLinks(a: HlLinks | null, b: HlLinks | null): HlLinks {
  const x = a ?? EMPTY_LINKS;
  const y = b ?? EMPTY_LINKS;
  const out: HlLinks = {
    website: x.website ?? y.website,
    twitter: x.twitter ?? y.twitter,
    telegram: x.telegram ?? y.telegram,
    discord: x.discord ?? y.discord,
    description: x.description ?? y.description,
    others: [],
  };
  const named = new Set([out.website, out.twitter, out.telegram, out.discord].filter((v): v is string => !!v).map((v) => v.toLowerCase()));
  const seen = new Set<string>();
  for (const l of [x.website, y.website, ...x.others, ...y.others]) {
    if (!l) continue;
    const k = l.toLowerCase();
    if (named.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.others.push(l);
  }
  out.others = out.others.slice(0, 12);
  return out;
}

/** True when any link is known. */
export const hasAnyLink = (l: HlLinks | null): boolean => !!l && !!(l.website || l.twitter || l.telegram || l.discord || l.others.length);

// ---------------------------------------------------------------------------
// GeckoTerminal

/** /networks/hyperevm/new_pools?include=base_token,quote_token,dex -> candidates (EVM tokens only). */
export function parseGeckoPools(body: unknown): HlCandidate[] {
  if (!isObj(body)) return [];
  const inc = new Map<string, Obj>();
  for (const x of arr(body.included)) if (isObj(x) && typeof x.id === 'string' && typeof x.type === 'string') inc.set(`${x.type}:${x.id}`, isObj(x.attributes) ? x.attributes : {});
  const out: HlCandidate[] = [];
  const seen = new Set<string>();
  for (const p of arr(body.data)) {
    if (!isObj(p)) continue;
    const a = isObj(p.attributes) ? p.attributes : {};
    const rel = isObj(p.relationships) ? p.relationships : {};
    const relId = (k: string): string | null => {
      const r = rel[k];
      return isObj(r) && isObj(r.data) && typeof r.data.id === 'string' ? r.data.id : null;
    };
    const tokenOf = (id: string | null): { address: string | null; name: string | null; symbol: string | null } => {
      const t = id ? inc.get(`token:${id}`) : undefined;
      const fromId = id && id.includes('_') ? id.slice(id.indexOf('_') + 1) : null;
      return { address: (str(t?.address) ?? fromId)?.toLowerCase() ?? null, name: str(t?.name), symbol: str(t?.symbol) };
    };
    let tok = tokenOf(relId('base_token'));
    const quote = tokenOf(relId('quote_token'));
    if (tok.symbol && QUOTE_SYMBOLS.has(tok.symbol.toLowerCase()) && quote.symbol && !QUOTE_SYMBOLS.has(quote.symbol.toLowerCase())) tok = quote;
    if (!tok.address || !EVM_ADDRESS.test(tok.address) || seen.has(tok.address)) continue;
    seen.add(tok.address);
    const tx = isObj(a.transactions) && isObj(a.transactions.h24) ? a.transactions.h24 : null;
    const buys = numOrNull(tx?.buys);
    const sells = numOrNull(tx?.sells);
    const vol = isObj(a.volume_usd) ? a.volume_usd : {};
    const pool = str(a.address)?.toLowerCase() ?? null;
    out.push({
      chain: 'hyperevm',
      address: tok.address,
      name: tok.name,
      symbol: tok.symbol,
      createdAt: toSec(a.pool_created_at),
      source: 'geckoterminal',
      pool,
      dex: relId('dex'),
      market: {
        ...EMPTY_MARKET,
        liquidityUsd: numOrNull(a.reserve_in_usd),
        volume24hUsd: numOrNull(vol.h24),
        volume1hUsd: numOrNull(vol.h1),
        trades24h: buys !== null && sells !== null ? buys + sells : null,
        marketCapUsd: numOrNull(a.market_cap_usd),
        fdvUsd: numOrNull(a.fdv_usd),
        priceUsd: numOrNull(tok === quote ? a.quote_token_price_usd : a.base_token_price_usd),
        pair: pool,
      },
      links: null,
    });
  }
  return out;
}

export async function geckoNewPools(network: 'hyperevm', page = 1): Promise<HlCandidate[] | null> {
  const r = await getJson(`${GECKO}/networks/${network}/new_pools?include=base_token,quote_token,dex&page=${page}`);
  return r.ok ? parseGeckoPools(r.body) : null;
}

const twitterUrl = (handle: unknown): string | null => {
  const h = str(handle)?.replace(/^@/, '');
  return h && /^[A-Za-z0-9_]{1,15}$/.test(h) ? `https://x.com/${h}` : null;
};
const telegramUrl = (handle: unknown): string | null => {
  const h = str(handle)?.replace(/^@/, '');
  return h && /^[A-Za-z0-9_]{3,64}$/.test(h) ? `https://t.me/${h}` : null;
};

/** /networks/{hyperevm|hyperliquid}/tokens/{address}/info -> links, holders, top 10, honeypot flag. */
export function parseGeckoInfo(body: unknown): HlTokenInfo | null {
  if (!isObj(body) || !isObj(body.data)) return null;
  const a = isObj(body.data.attributes) ? body.data.attributes : null;
  if (!a) return null;
  const sites = arr(a.websites).map(httpUrl).filter((u): u is string => !!u);
  const links: HlLinks = {
    website: sites[0] ?? null,
    twitter: twitterUrl(a.twitter_handle),
    telegram: telegramUrl(a.telegram_handle),
    discord: httpUrl(a.discord_url),
    others: sites.slice(1),
    description: str(a.description)?.slice(0, 2000) ?? null,
  };
  const h = isObj(a.holders) ? a.holders : {};
  const dist = isObj(h.distribution_percentage) ? h.distribution_percentage : {};
  const hp = a.is_honeypot;
  return {
    links,
    holders: numOrNull(h.count),
    top10Pct: numOrNull(dist.top_10),
    honeypot: hp === true || hp === 'yes' || hp === 'true' ? true : hp === false || hp === 'no' || hp === 'false' ? false : null,
  };
}

export async function geckoTokenInfo(network: 'hyperevm' | 'hyperliquid', address: string): Promise<HlTokenInfo | null> {
  const r = await getJson(`${GECKO}/networks/${network}/tokens/${address}/info`);
  return r.ok ? parseGeckoInfo(r.body) : null;
}

// ---------------------------------------------------------------------------
// DexScreener

export interface DexTokenData {
  name: string | null;
  symbol: string | null;
  /** Earliest pair creation among the pairs where the token is the base token. */
  createdAt: number | null;
  market: HlMarket;
  links: HlLinks;
  pairs: number;
}

/** DexScreener pair `info` -> links. */
function dexLinks(info: unknown): HlLinks {
  if (!isObj(info)) return EMPTY_LINKS;
  const sites = arr(info.websites).map((w) => httpUrl(isObj(w) ? w.url : null)).filter((u): u is string => !!u);
  const out: HlLinks = { ...EMPTY_LINKS, website: sites[0] ?? null, others: sites.slice(1) };
  for (const s of arr(info.socials)) {
    if (!isObj(s)) continue;
    const url = httpUrl(s.url);
    if (!url) continue;
    const type = str(s.type)?.toLowerCase() ?? '';
    if (type === 'twitter' || type === 'x') out.twitter ??= url;
    else if (type === 'telegram') out.telegram ??= url;
    else if (type === 'discord') out.discord ??= url;
    else out.others.push(url);
  }
  return out;
}

/** /tokens/v1/{chain}/{a,b,...} -> one entry per token (lowercase), from its deepest pair. */
export function parseDexTokens(body: unknown): Map<string, DexTokenData> {
  const by = new Map<string, Obj[]>();
  for (const p of arr(body)) {
    if (!isObj(p) || !isObj(p.baseToken)) continue;
    const addr = str(p.baseToken.address)?.toLowerCase();
    if (!addr) continue;
    by.set(addr, [...(by.get(addr) ?? []), p]);
  }
  const out = new Map<string, DexTokenData>();
  for (const [addr, pairs] of by) {
    const depth = (p: Obj): number => numOrNull(isObj(p.liquidity) ? p.liquidity.usd : null) ?? -1;
    const vol = (p: Obj): number => numOrNull(isObj(p.volume) ? p.volume.h24 : null) ?? -1;
    const best = [...pairs].sort((x, y) => depth(y) - depth(x) || vol(y) - vol(x))[0]!;
    const created = pairs.map((p) => toSec(p.pairCreatedAt)).filter((t): t is number => t !== null);
    const tx = isObj(best.txns) && isObj(best.txns.h24) ? best.txns.h24 : null;
    const buys = numOrNull(tx?.buys);
    const sells = numOrNull(tx?.sells);
    let links = EMPTY_LINKS;
    for (const p of pairs) links = mergeLinks(links, dexLinks(p.info));
    const base = best.baseToken as Obj;
    out.set(addr, {
      name: str(base.name),
      symbol: str(base.symbol),
      createdAt: created.length ? Math.min(...created) : null,
      market: {
        ...EMPTY_MARKET,
        liquidityUsd: depth(best) >= 0 ? depth(best) : null,
        volume24hUsd: vol(best) >= 0 ? vol(best) : null,
        volume1hUsd: numOrNull(isObj(best.volume) ? best.volume.h1 : null),
        trades24h: buys !== null && sells !== null ? buys + sells : null,
        marketCapUsd: numOrNull(best.marketCap),
        fdvUsd: numOrNull(best.fdv),
        priceUsd: numOrNull(best.priceUsd),
        pair: str(best.pairAddress)?.toLowerCase() ?? null,
        dexscreenerUrl: dexscreenerPageUrl(best.url),
      },
      links,
      pairs: pairs.length,
    });
  }
  return out;
}

/** Only a dexscreener.com page on one of the two Hyperliquid chains is kept as a link. */
export function dexscreenerPageUrl(v: unknown): string | null {
  const u = httpUrl(v);
  return u && /^https:\/\/dexscreener\.com\/(hyperevm|hyperliquid)\/0x[0-9a-fA-F]{32,64}$/.test(u) ? u.toLowerCase() : null;
}

/** Pairs of up to 30 tokens in one call. */
export async function dexTokens(chain: 'hyperevm' | 'hyperliquid', addresses: string[]): Promise<Map<string, DexTokenData> | null> {
  const list = [...new Set(addresses.map((a) => a.toLowerCase()))].slice(0, 30);
  if (!list.length) return new Map();
  const r = await getJson(`${DEXSCREENER}/tokens/v1/${chain}/${list.join(',')}`);
  return r.ok ? parseDexTokens(r.body) : null;
}

/** /token-profiles/latest/v1 and /token-boosts/latest/v1 -> Hyperliquid tokens with their links. */
export function parseDexProfiles(body: unknown): HlCandidate[] {
  const out: HlCandidate[] = [];
  for (const p of arr(body)) {
    if (!isObj(p)) continue;
    const chainId = str(p.chainId);
    const chain = chainId === 'hyperevm' ? 'hyperevm' : chainId === 'hyperliquid' ? 'hypercore' : null;
    const address = str(p.tokenAddress)?.toLowerCase() ?? null;
    if (!chain || !address || !(chain === 'hyperevm' ? EVM_ADDRESS : CORE_TOKEN_ID).test(address)) continue;
    const links: HlLinks = { ...EMPTY_LINKS, description: str(p.description)?.slice(0, 2000) ?? null, others: [] };
    for (const l of arr(p.links)) {
      if (!isObj(l)) continue;
      const url = httpUrl(l.url);
      if (!url) continue;
      const kind = (str(l.type) ?? str(l.label) ?? '').toLowerCase();
      if (kind === 'twitter' || kind === 'x') links.twitter ??= url;
      else if (kind === 'telegram') links.telegram ??= url;
      else if (kind === 'discord') links.discord ??= url;
      else if (kind === 'website' && !links.website) links.website = url;
      else links.others.push(url);
    }
    out.push({ chain, address, name: null, symbol: null, createdAt: null, source: 'dexscreener', pool: null, dex: null, market: null, links });
  }
  return out;
}

export async function dexProfiles(): Promise<HlCandidate[] | null> {
  const a = await getJson(`${DEXSCREENER}/token-profiles/latest/v1`);
  const b = await getJson(`${DEXSCREENER}/token-boosts/latest/v1`);
  if (!a.ok && !b.ok) return null;
  return [...(a.ok ? parseDexProfiles(a.body) : []), ...(b.ok ? parseDexProfiles(b.body) : [])];
}

// ---------------------------------------------------------------------------
// HyperEVM RPC: new pools straight from the chain

export const HYPEREVM_RPC = 'https://rpc.hyperliquid.xyz/evm';
/** Uniswap v2 style PairCreated(token0, token1, pair, n), v3 style PoolCreated(token0, token1, fee, tickSpacing, pool) and Algebra Pool: every DEX that copies them. */
export const PAIR_CREATED = '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9';
export const POOL_CREATED = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118';
/** Algebra style Pool(token0, token1, pool) (Kittenswap Algebra and its forks). */
export const ALGEBRA_POOL = '0x91ccaa7a278130b65168c3a0c8d3bcae84cf5e43704342bd3ec0b59e59c036db';
/** WHYPE, the quote of most new pools: never the new token. */
export const WHYPE = '0x5555555555555555555555555555555555555555';

export interface EvmPoolEvent {
  pool: string;
  factory: string;
  tokens: [string, string];
  block: number;
}

const topicAddr = (t: unknown): string | null => {
  const s = str(t)?.toLowerCase();
  return s && /^0x[0-9a-f]{64}$/.test(s) ? `0x${s.slice(26)}` : null;
};

/** eth_getLogs results of PairCreated / PoolCreated / Algebra Pool -> pools with their two tokens. */
export function parsePoolLogs(logs: unknown): EvmPoolEvent[] {
  const out: EvmPoolEvent[] = [];
  for (const l of arr(logs)) {
    if (!isObj(l)) continue;
    const topics = arr(l.topics);
    const t0 = topicAddr(topics[1]);
    const t1 = topicAddr(topics[2]);
    const data = str(l.data)?.toLowerCase() ?? '';
    const factory = str(l.address)?.toLowerCase() ?? '';
    const block = typeof l.blockNumber === 'string' ? Number.parseInt(l.blockNumber, 16) : NaN;
    if (!t0 || !t1 || !EVM_ADDRESS.test(factory) || !Number.isFinite(block)) continue;
    // v2 and Algebra: the pair is the first data word; v3: the pool is the second (after tickSpacing)
    const word = topics[0] === POOL_CREATED ? 1 : 0;
    const hex = data.slice(2 + word * 64, 2 + (word + 1) * 64);
    const pool = hex.length === 64 ? `0x${hex.slice(24)}` : null;
    if (!pool || !EVM_ADDRESS.test(pool)) continue;
    out.push({ pool, factory, tokens: [t0, t1], block });
  }
  return out;
}

export async function evmLatestBlock(): Promise<number | null> {
  const r = await getJson<{ result?: unknown }>(HYPEREVM_RPC, { method: 'POST', json: { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] } });
  const v = r.ok ? str(r.body?.result) : null;
  const n = v ? Number.parseInt(v, 16) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** New pools in [from, to] (keep the range small: the public RPC caps it). Null when the RPC refused. */
export async function evmNewPools(from: number, to: number): Promise<EvmPoolEvent[] | null> {
  const r = await getJson<{ result?: unknown; error?: unknown }>(HYPEREVM_RPC, {
    method: 'POST',
    json: { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, topics: [[PAIR_CREATED, POOL_CREATED, ALGEBRA_POOL]] }] },
  });
  if (!r.ok || !r.body || !Array.isArray(r.body.result)) return null;
  return parsePoolLogs(r.body.result);
}

// ---------------------------------------------------------------------------
// Hyperliquid info API (HyperCore)

export interface CoreToken {
  index: number;
  name: string;
  fullName: string | null;
  tokenId: string;
  /** The linked HyperEVM contract, when the deployer linked one. */
  evmContract: string | null;
  /** The token's spot pair against USDC (token index 0), e.g. "@1199", or null when it has none yet. */
  coin: string | null;
  dayVolumeUsd: number | null;
  markPx: number | null;
  circulatingSupply: number | null;
}

/** spotMetaAndAssetCtxs -> every spot token with its USDC pair and 24 h numbers. */
export function parseSpotMeta(body: unknown): CoreToken[] {
  if (!Array.isArray(body) || !isObj(body[0])) return [];
  const meta = body[0];
  const ctxs = new Map<string, Obj>();
  for (const c of arr(body[1])) if (isObj(c) && typeof c.coin === 'string') ctxs.set(c.coin, c);
  const pairOf = new Map<number, string>();
  for (const u of arr(meta.universe)) {
    if (!isObj(u) || typeof u.name !== 'string') continue;
    const t = arr(u.tokens);
    if (typeof t[0] === 'number' && t[1] === 0 && !pairOf.has(t[0])) pairOf.set(t[0], u.name);
  }
  const out: CoreToken[] = [];
  for (const t of arr(meta.tokens)) {
    if (!isObj(t) || typeof t.index !== 'number' || typeof t.name !== 'string') continue;
    const tokenId = str(t.tokenId)?.toLowerCase();
    if (!tokenId || !CORE_TOKEN_ID.test(tokenId)) continue;
    const coin = pairOf.get(t.index) ?? null;
    const ctx = coin ? ctxs.get(coin) : undefined;
    const evm = isObj(t.evmContract) ? str(t.evmContract.address) : str(t.evmContract);
    out.push({
      index: t.index,
      name: t.name,
      fullName: str(t.fullName),
      tokenId,
      evmContract: evm && EVM_ADDRESS.test(evm.toLowerCase()) ? evm.toLowerCase() : null,
      coin,
      dayVolumeUsd: numOrNull(ctx?.dayNtlVlm),
      markPx: numOrNull(ctx?.markPx),
      circulatingSupply: numOrNull(ctx?.circulatingSupply),
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

export async function coreSpotMeta(): Promise<CoreToken[] | null> {
  const r = await getJson(HL_INFO, { method: 'POST', json: { type: 'spotMetaAndAssetCtxs' } });
  return r.ok ? parseSpotMeta(r.body) : null;
}

/** The address that holds the Hyperliquidity (protocol market making) genesis share. */
const HYPERLIQUIDITY = '0xffffffffffffffffffffffffffffffffffffffff';

/** tokenDetails -> deploy time, deployer and the largest genesis balance. */
export function parseTokenDetails(body: unknown): CoreDetails | null {
  if (!isObj(body)) return null;
  const max = numOrNull(body.maxSupply);
  let top: { wallet: string; amount: number } | null = null;
  const g = isObj(body.genesis) ? body.genesis : {};
  for (const b of arr(g.userBalances)) {
    const pair = arr(b);
    const wallet = str(pair[0])?.toLowerCase();
    const amount = numOrNull(pair[1]);
    if (!wallet || amount === null || wallet === HYPERLIQUIDITY) continue;
    if (!top || amount > top.amount) top = { wallet, amount };
  }
  return {
    deployTime: toSec(body.deployTime),
    deployer: str(body.deployer)?.toLowerCase() ?? null,
    maxSupply: max,
    circulatingSupply: numOrNull(body.circulatingSupply),
    topGenesisPct: top && max && max > 0 ? Math.round((top.amount / max) * 10_000) / 100 : null,
    topGenesisWallet: top?.wallet ?? null,
  };
}

export async function coreTokenDetails(tokenId: string): Promise<CoreDetails | null> {
  const r = await getJson(HL_INFO, { method: 'POST', json: { type: 'tokenDetails', tokenId } });
  return r.ok ? parseTokenDetails(r.body) : null;
}

/** l2Book -> USD of bids within pct below the mid (null when the book has no mid). */
export function parseBidDepth(body: unknown, pct: number = HL_RULES.bookDepthPct): number | null {
  if (!isObj(body)) return null;
  const levels = arr(body.levels);
  const bids = arr(levels[0]).filter(isObj);
  const asks = arr(levels[1]).filter(isObj);
  const bestBid = numOrNull(bids[0]?.px);
  const bestAsk = numOrNull(asks[0]?.px);
  if (bestBid === null || bestAsk === null || bestBid <= 0 || bestAsk <= 0) return bestBid === null ? 0 : null;
  const mid = (bestBid + bestAsk) / 2;
  const floor = mid * (1 - pct / 100);
  let usd = 0;
  for (const b of bids) {
    const px = numOrNull(b.px);
    const sz = numOrNull(b.sz);
    if (px === null || sz === null || px < floor) continue;
    usd += px * sz;
  }
  return Math.round(usd * 100) / 100;
}

export async function coreBidDepth(coin: string): Promise<number | null> {
  const r = await getJson(HL_INFO, { method: 'POST', json: { type: 'l2Book', coin } });
  return r.ok ? parseBidDepth(r.body) : null;
}
