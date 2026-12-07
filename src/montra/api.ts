/**
 * Montra public REST API client (read-only, no key): https://api.montramarkets.xyz
 * Docs: docs/montra/pages/22-public-api.md. Sample: docs/montra/sample_tokens_new.json.
 * Real responses: test/fixtures/montra/api/.
 *
 * Normalized shapes over the raw JSON (raw kept for audit). Every reader
 * returns null when the API fails or does not know the token: never invent
 * data, never turn "missing" into 0.
 *
 * Readers: 10 s timeout, one retry (network errors, timeouts, 429 and 5xx; a
 * 400 or 404 is an answer and is not retried), then null. They never throw.
 * The two upload calls (phase 5) throw on any error instead.
 *
 * As-built notes (checked against the live API on 2026-12-06):
 * - Times are milliseconds in the API; every time here is unix seconds.
 * - The API reports no dollar liquidity anywhere, so ApiToken.liquidityUsd and
 *   ApiLiquidity.liquidityUsd are always null, and ApiLiquidity.tokenReserve too.
 * - ApiLiquidity.quoteReserve is the native HYPE held by the token's Montra
 *   pool: `hypeWei` of that pool in /api/directory/tokens/{token} (it matched
 *   the seed plus open outside positions, worked out from the pool's ticks, to
 *   the wei on two pools). Null for a pool not quoted in HYPE.
 * - The holder list leaves out the token, its hook and the pool manager, so
 *   ApiHolder.isPool is true only for an address that is one of those.
 * - /api/wallets/{w}/trades rows carry no `sender`: their trader is the wallet.
 *
 * INTERFACE OWNED BY CORE (keep these names and shapes). Bodies: montra layer.
 */
import type { Address } from '../config.js';
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import { MONTRA } from './addresses.js';
import { githubRepos } from './github.js';

type Hex32 = `0x${string}`;

export interface ApiQuote {
  address: Address;
  symbol: string;
  decimals: number;
  native: boolean;
  usd: number | null;
}

/** Links a project published at launch. `github` lists every github.com link found in any field. */
export interface ApiLinks {
  description: string | null;
  website: string | null;
  twitter: string | null;
  telegram: string | null;
  discord: string | null;
  extra: string | null;
  github: string[];
}

export interface ApiToken {
  address: Address;
  name: string;
  symbol: string;
  creator: Address | null;
  poolId: Hex32 | null;
  quote: ApiQuote | null;
  supply: string | null;
  burned: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  swaps: number | null;
  /** Unix seconds. */
  launchedAt: number | null;
  totalFeePips: number | null;
  recipient: Address | null;
  recipientKind: string | null;
  splitter: Address | null;
  stage: string | null;
  links: ApiLinks;
  raw: unknown;
}

export interface ApiHolder {
  address: Address;
  pct: number | null;
  balance: string | null;
  isPool: boolean;
  isCreator: boolean;
}

export interface ApiHolders {
  count: number | null;
  top10Pct: number | null;
  creatorPct: number | null;
  inPoolPct: number | null;
  top: ApiHolder[];
  raw: unknown;
}

export interface ApiTrade {
  txHash: Hex32;
  /** The traded token: the queried token for token trades, raw.token for wallet trades. */
  token: Address | null;
  blockNumber: number | null;
  /** Unix seconds. */
  timestamp: number | null;
  trader: Address | null;
  side: 'buy' | 'sell';
  quoteAmount: string | null;
  tokenAmount: string | null;
  raw: unknown;
}

export interface ApiLiquidity {
  quoteReserve: string | null;
  tokenReserve: string | null;
  liquidityUsd: number | null;
  raw: unknown;
}

export interface MetadataDoc {
  name: string;
  symbol: string;
  description: string;
  image: string;
  website?: string;
  twitter?: string;
  telegram?: string;
  discord?: string;
}

const log = logger('montra-api');

const READ_TIMEOUT_MS = 10_000;
const UPLOAD_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 400;
const MAX_RETRY_AFTER_MS = 5_000;
const HOLDERS_LIMIT = 100;
const TRADES_PAGE_MAX = 200;
const TRADES_TOTAL_MAX = 5_000;
const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const ZERO = '0x0000000000000000000000000000000000000000';

// ---------------------------------------------------------------------------
// Value helpers (pure). Anything that is not what it should be is null.

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT_RE = /^\d+$/;

function addr(v: unknown): Address | null {
  return typeof v === 'string' && ADDRESS_RE.test(v) ? (v.toLowerCase() as Address) : null;
}

function hash32(v: unknown): Hex32 | null {
  return typeof v === 'string' && HASH_RE.test(v) ? (v.toLowerCase() as Hex32) : null;
}

/** An integer amount in base units, kept as a decimal string (bigint safe). */
function uintStr(v: unknown): string | null {
  if (typeof v === 'string' && UINT_RE.test(v)) return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function int(v: unknown): number | null {
  const n = num(v);
  return n !== null && Number.isInteger(n) ? n : null;
}

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** API times are milliseconds since 1970; anything that already looks like seconds is kept. */
function unixSeconds(v: unknown): number | null {
  const n = num(v);
  if (n === null || n <= 0) return null;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

const lower = (v: unknown): string => (typeof v === 'string' ? v.toLowerCase() : '');

// ---------------------------------------------------------------------------
// Pure mappers

function mapQuote(raw: unknown): ApiQuote | null {
  if (!isObj(raw)) return null;
  const address = addr(raw.address);
  const decimals = int(raw.decimals);
  if (!address || typeof raw.symbol !== 'string' || decimals === null || typeof raw.native !== 'boolean') return null;
  const usd = num(raw.usd);
  return { address, symbol: raw.symbol, decimals, native: raw.native, usd: usd !== null && usd > 0 ? usd : null };
}

/** Links from a token card or detail: the metadata document first, then any on-chain profile socials. */
export function mapLinks(raw: unknown): ApiLinks {
  const r = isObj(raw) ? raw : {};
  const meta = isObj(r.metadata) ? r.metadata : {};
  const profile = isObj(r.profile) ? r.profile : {};
  const socials = isObj(r.socials) ? r.socials : isObj(profile.socials) ? profile.socials : {};
  return {
    description: text(r.description) ?? text(meta.description) ?? text(profile.description),
    website: text(meta.website) ?? text(meta.external_url) ?? text(socials.website) ?? text(r.website),
    twitter: text(meta.twitter) ?? text(socials.twitter) ?? text(r.twitter),
    telegram: text(meta.telegram) ?? text(socials.telegram) ?? text(r.telegram),
    discord: text(meta.discord) ?? text(socials.discord) ?? text(r.discord),
    extra: text(meta.extra) ?? text(socials.extra) ?? text(r.extra),
    github: githubRepos(
      r.description,
      r.metadata,
      r.profile,
      r.socials,
      r.links,
      r.website,
      r.twitter,
      r.telegram,
      r.discord,
      r.extra,
    ),
  };
}

/** Pure mapper from one raw API token object (list or detail) to ApiToken. */
export function mapToken(raw: unknown): ApiToken | null {
  if (!isObj(raw)) return null;
  const address = addr(raw.address);
  if (!address || typeof raw.name !== 'string' || typeof raw.symbol !== 'string') return null;
  const recipient = addr(raw.recipient);
  const recipientKind = text(raw.recipientKind);
  const splitterDetail = isObj(raw.splitter) ? addr(raw.splitter.address) : null;
  const graduation = isObj(raw.graduation) ? raw.graduation : {};
  return {
    address,
    name: raw.name,
    symbol: raw.symbol,
    creator: addr(raw.creator),
    poolId: hash32(raw.poolId),
    quote: mapQuote(raw.quote),
    supply: uintStr(raw.supply),
    burned: uintStr(raw.burned),
    priceUsd: num(raw.priceUsd),
    marketCapUsd: num(raw.marketCapUsd),
    liquidityUsd: null,
    holders: int(raw.holders),
    swaps: int(raw.swaps),
    launchedAt: unixSeconds(raw.launchedAt),
    totalFeePips: int(raw.totalFeePips),
    recipient,
    recipientKind,
    // The detail names the splitter; on a card, a recipient of kind "splitter" is the splitter.
    splitter: splitterDetail ?? (recipientKind === 'splitter' ? recipient : null),
    stage: text(graduation.stage),
    links: mapLinks(raw),
    raw,
  };
}

const POOL_CUSTODY = new Set([MONTRA.PoolManager.toLowerCase(), MONTRA.LaunchHook.toLowerCase()]);

/** Pure mapper for /api/tokens/{token}/holders. Null when the shape is not a holders answer. */
export function mapHolders(raw: unknown, token?: Address): ApiHolders | null {
  if (!isObj(raw) || !Array.isArray(raw.holders)) return null;
  const custody = new Set(POOL_CUSTODY);
  if (token) custody.add(token.toLowerCase());
  const top: ApiHolder[] = [];
  for (const h of raw.holders) {
    if (!isObj(h)) continue;
    const address = addr(h.address);
    if (!address) continue;
    top.push({
      address,
      pct: num(h.pct),
      balance: uintStr(h.balance),
      isPool: h.isPool === true || custody.has(address),
      isCreator: h.isCreator === true,
    });
  }
  return {
    count: int(raw.count),
    top10Pct: num(raw.top10Pct),
    creatorPct: num(raw.creatorPct),
    inPoolPct: num(raw.inPoolPct),
    top,
    raw,
  };
}

/** Pure mapper for one trade row (token trades, or a wallet's trades with `wallet` as the trader). */
export function mapTrade(raw: unknown, wallet: Address | null = null, token: Address | null = null): ApiTrade | null {
  if (!isObj(raw)) return null;
  const txHash = hash32(raw.txHash);
  if (!txHash || typeof raw.isBuy !== 'boolean') return null;
  return {
    txHash,
    token: addr(raw.token) ?? (token ? (token.toLowerCase() as Address) : null),
    blockNumber: int(raw.block),
    timestamp: unixSeconds(raw.t),
    trader: addr(raw.sender) ?? (wallet ? (wallet.toLowerCase() as Address) : null),
    side: raw.isBuy ? 'buy' : 'sell',
    quoteAmount: uintStr(raw.quoteAmount),
    tokenAmount: uintStr(raw.tokenAmount),
    raw,
  };
}

/**
 * Pure mapper for /liquidity plus the directory entry. quoteReserve is the
 * directory's `hypeWei` for the token's own Montra pool (the pinned launch hook,
 * paired with native HYPE); null when that pool or figure is missing.
 */
export function mapLiquidity(token: Address, liquidity: unknown, directory: unknown): ApiLiquidity {
  const t = token.toLowerCase();
  let quoteReserve: string | null = null;
  if (isObj(directory) && Array.isArray(directory.pools)) {
    const hook = MONTRA.LaunchHook.toLowerCase();
    const pool = directory.pools.find(
      (p): p is Json =>
        isObj(p) &&
        lower(p.hooks) === hook &&
        ((lower(p.currency0) === ZERO && lower(p.currency1) === t) ||
          (lower(p.currency1) === ZERO && lower(p.currency0) === t)),
    );
    quoteReserve = pool ? uintStr(pool.hypeWei) : null;
  }
  return {
    quoteReserve,
    tokenReserve: null,
    liquidityUsd: null,
    raw: { liquidity, directory: directory ?? null },
  };
}

// ---------------------------------------------------------------------------
// HTTP

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** GET JSON with a 10 s timeout and one retry. Null on any failure; never throws. */
async function getJson(path: string): Promise<unknown | null> {
  const url = `${config.montraApi}${path}`;
  let lastError = 'unknown';
  for (let attempt = 1; attempt <= 2; attempt++) {
    let delay = RETRY_DELAY_MS;
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (res.ok) return (await res.json()) as unknown;
      if (res.status === 400 || res.status === 404) {
        log.debug('montra api: no such resource', { path, status: res.status });
        return null;
      }
      lastError = `HTTP ${res.status}`;
      const retryAfter = Number(res.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) delay = Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
    } catch (e) {
      lastError = errMsg(e);
    }
    if (attempt === 1) await sleep(delay);
  }
  log.warn('montra api read failed', { path, error: lastError });
  return null;
}

function tokenPath(token: Address): string | null {
  return ADDRESS_RE.test(token) ? token.toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// Readers (never throw)

/**
 * A page of token cards, newest first by default (`sort=new`, 100 cards, the API's most). `page` counts from 1.
 * `quote` keeps one quote asset (a lowercase address; the zero address is native HYPE). The API answers
 * at most 24 pages of 100 for any sort (checked 2026-12-07): page 25 is an error, read here as null.
 */
export async function listTokens(
  opts: {
    sort?: 'new' | 'trending' | 'progress' | 'graduated' | 'volume' | 'holders' | 'mcap';
    limit?: number;
    page?: number;
    quote?: Address;
  } = {},
): Promise<ApiToken[] | null> {
  const sort = opts.sort ?? 'new';
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 100), 1), 100);
  const page = Math.min(Math.max(Math.floor(opts.page ?? 1), 1), 1_000);
  const quote = opts.quote && ADDRESS_RE.test(opts.quote) ? `&quote=${opts.quote.toLowerCase()}` : '';
  const json = await getJson(`/api/tokens?sort=${sort}&limit=${limit}${page > 1 ? `&page=${page}` : ''}${quote}`);
  if (!isObj(json) || !Array.isArray(json.tokens)) return null;
  return json.tokens.map((t) => mapToken(t)).filter((t): t is ApiToken => t !== null);
}

/**
 * One page of the token's trades, newest first: up to 200 with ids below `before`
 * (all when null). Null when the page fails. The row id, the pool price after the
 * swap and the hook fee stay in `raw` (see src/copy/montra.ts).
 */
export async function getTradesPage(token: Address, before: number | null, limit = TRADES_PAGE_MAX): Promise<ApiTrade[] | null> {
  const t = tokenPath(token);
  if (!t) return null;
  const size = Math.min(Math.max(Math.floor(limit), 1), TRADES_PAGE_MAX);
  const json = await getJson(`/api/tokens/${t}/trades?limit=${size}${before !== null ? `&before=${before}` : ''}`);
  if (!isObj(json) || !Array.isArray(json.trades)) return null;
  return json.trades.map((row) => mapTrade(row, null, t as Address)).filter((x): x is ApiTrade => x !== null);
}

/** How many tokens the wallet launched on Montra (`total` of /launches), null when unknown. */
export async function getWalletLaunchCount(wallet: Address): Promise<number | null> {
  const w = tokenPath(wallet);
  if (!w) return null;
  const json = await getJson(`/api/wallets/${w}/launches?limit=1`);
  return isObj(json) ? int(json.total) : null;
}

/** One swap of a wallet from /api/wallets/{w}/swaps (Montra's pools and plain Uniswap pools). */
export interface ApiWalletSwap {
  kind: string | null;
  txHash: Hex32;
  blockNumber: number | null;
  /** Unix seconds. */
  timestamp: number | null;
  trader: Address | null;
  inToken: Address | null;
  inAmount: string | null;
  outToken: Address | null;
  outAmount: string | null;
}

/** A page of the wallet's swaps, newest first (up to 100), with the cursor of the next page (null at the end). */
export async function getWalletSwaps(
  wallet: Address,
  cursor: string | null = null,
  limit = 100,
): Promise<{ swaps: ApiWalletSwap[]; next: string | null } | null> {
  const w = tokenPath(wallet);
  if (!w) return null;
  const size = Math.min(Math.max(Math.floor(limit), 1), 100);
  const c = cursor !== null && /^[\d:]{1,80}$/.test(cursor) ? `&cursor=${encodeURIComponent(cursor)}` : '';
  const json = await getJson(`/api/wallets/${w}/swaps?limit=${size}${c}`);
  if (!isObj(json) || !Array.isArray(json.swaps)) return null;
  const swaps: ApiWalletSwap[] = [];
  for (const s of json.swaps) {
    if (!isObj(s)) continue;
    const txHash = hash32(s.txHash);
    if (!txHash) continue;
    const i = isObj(s.in) ? s.in : {};
    const o = isObj(s.out) ? s.out : {};
    swaps.push({
      kind: text(s.kind),
      txHash,
      blockNumber: int(s.block),
      timestamp: unixSeconds(s.at),
      trader: addr(s.trader),
      inToken: addr(i.address),
      inAmount: uintStr(i.amount),
      outToken: addr(o.address),
      outAmount: uintStr(o.amount),
    });
  }
  return { swaps, next: typeof json.next === 'string' && json.next ? json.next : null };
}

/** One token in full (card + metadata + pool + splitter), or null if unknown or on failure. */
export async function getToken(token: Address): Promise<ApiToken | null> {
  const t = tokenPath(token);
  if (!t) return null;
  return mapToken(await getJson(`/api/tokens/${t}`));
}

/** The largest holders (up to 100) with count, top-10, creator and in-pool shares, in percent of circulating. */
export async function getHolders(token: Address): Promise<ApiHolders | null> {
  const t = tokenPath(token);
  if (!t) return null;
  return mapHolders(await getJson(`/api/tokens/${t}/holders?limit=${HOLDERS_LIMIT}`), t as Address);
}

/**
 * The token's trades, newest first (50 by default). A limit above 200 pages back
 * with `before` (up to 5,000). Null if any page fails: a partial list would
 * hide the launch block's trades from the bundle check.
 */
export async function getTrades(token: Address, opts: { limit?: number } = {}): Promise<ApiTrade[] | null> {
  const t = tokenPath(token);
  if (!t) return null;
  const want = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), TRADES_TOTAL_MAX);
  const out: ApiTrade[] = [];
  let before: number | null = null;
  while (out.length < want) {
    const pageSize = Math.min(TRADES_PAGE_MAX, want - out.length);
    const json = await getJson(`/api/tokens/${t}/trades?limit=${pageSize}${before !== null ? `&before=${before}` : ''}`);
    if (!isObj(json) || !Array.isArray(json.trades)) return null;
    const page: unknown[] = json.trades;
    for (const row of page) {
      const trade = mapTrade(row, null, t as Address);
      if (trade) out.push(trade);
    }
    if (page.length < pageSize) break;
    const last = page[page.length - 1];
    const lastId = isObj(last) ? int(last.id) : null;
    if (lastId === null || (before !== null && lastId >= before)) break;
    before = lastId;
  }
  return out;
}

/** /liquidity (raw) plus the HYPE held by the token's Montra pool from the directory. Null if /liquidity fails. */
export async function getLiquidity(token: Address): Promise<ApiLiquidity | null> {
  const t = tokenPath(token);
  if (!t) return null;
  const [liquidity, directory] = await Promise.all([
    getJson(`/api/tokens/${t}/liquidity`),
    getJson(`/api/directory/tokens/${t}`),
  ]);
  if (!isObj(liquidity)) return null;
  return mapLiquidity(t as Address, liquidity, directory);
}

/** The wallet's last 100 trades across every token, newest first. Each trade's token is in `token`. */
export async function getWalletTrades(wallet: Address): Promise<ApiTrade[] | null> {
  const w = tokenPath(wallet);
  if (!w) return null;
  const json = await getJson(`/api/wallets/${w}/trades`);
  if (!isObj(json) || !Array.isArray(json.trades)) return null;
  return json.trades.map((r) => mapTrade(r, w as Address)).filter((t): t is ApiTrade => t !== null);
}

// ---------------------------------------------------------------------------
// Uploads (phase 5): throw on any error

async function postedUri(res: Response, what: string): Promise<{ uri: string }> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const reason = isObj(body) && typeof body.error === 'string' ? body.error : res.statusText;
    throw new Error(`${what} failed: HTTP ${res.status}${reason ? ` ${reason}` : ''}`);
  }
  const uri = isObj(body) ? text(body.uri) : null;
  if (!uri || !/^(https:\/\/|ipfs:\/\/)/i.test(uri)) throw new Error(`${what} failed: the answer has no https:// or ipfs:// uri`);
  return { uri };
}

/** POST /api/metadata/image with the raw bytes (PNG, JPEG, WebP or GIF, 2 MB at most). */
export async function uploadImage(bytes: Uint8Array, contentType: string): Promise<{ uri: string }> {
  const type = contentType.trim().toLowerCase();
  if (!IMAGE_TYPES.has(type)) throw new Error(`uploadImage: ${contentType} is not one of ${[...IMAGE_TYPES].join(', ')}`);
  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_MAX_BYTES) {
    throw new Error(`uploadImage: the image is ${bytes.byteLength} bytes, it must be 1 byte to 2 MB`);
  }
  const res = await fetch(`${config.montraApi}/api/metadata/image`, {
    method: 'POST',
    headers: { 'content-type': type },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  return postedUri(res, 'uploadImage');
}

/** POST /api/metadata with the document naming the uploaded image. Empty optional links are left out. */
export async function uploadMetadata(doc: MetadataDoc): Promise<{ uri: string }> {
  for (const key of ['name', 'symbol', 'image'] as const) {
    if (typeof doc[key] !== 'string' || doc[key].trim() === '') throw new Error(`uploadMetadata: ${key} is required`);
  }
  if (typeof doc.description !== 'string') throw new Error('uploadMetadata: description must be a string');
  const body: Record<string, string> = {
    name: doc.name,
    symbol: doc.symbol,
    description: doc.description,
    image: doc.image,
  };
  for (const key of ['website', 'twitter', 'telegram', 'discord'] as const) {
    const v = doc[key];
    if (typeof v === 'string' && v.trim() !== '') body[key] = v.trim();
  }
  const res = await fetch(`${config.montraApi}/api/metadata`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  return postedUri(res, 'uploadMetadata');
}
