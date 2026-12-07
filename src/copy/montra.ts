/**
 * Copy trading data from the Montra public API (read-only, no key).
 *
 * Elysium (chain 99901) is not an SQD dataset (src/copy/sqd.ts), so the trade
 * history comes from Montra:
 *   1. the universe: HYPE-quoted launches of the lookback with at least
 *      minTokenSwaps trades, read from five board orders (24 pages of 100 each,
 *      the API's most). A launch that never made any board is not in it;
 *   2. every trade of those tokens in the lookback, cached by trade id
 *      (src/copy/cache.ts) and fetched incrementally: only trades newer than
 *      the newest cached one.
 * Readers never throw: a failed page leaves that token for the next run.
 */
import type { Address } from '../config.js';
import { errMsg, logger } from '../log.js';
import * as api from '../montra/api.js';
import { cacheDb, units18, type CacheDb } from './cache.js';
import { COPY_PARAMS } from './params.js';

const log = logger('copy');
const NATIVE = '0x0000000000000000000000000000000000000000' as Address;

let rps: number = COPY_PARAMS.maxRequestsPerSec;
let nextSlot = 0;

/** Scripts run by hand (not on the server) may read faster. Tests: 0 = no pacing. */
export function setCopyRequestRate(perSec: number): void {
  rps = perSec;
}

/** Waits for the next request slot: at most `rps` Montra reads a second from copy trading. */
export async function throttle(): Promise<void> {
  if (!(rps > 0)) return;
  const gap = 1000 / rps;
  const t = Date.now();
  const at = Math.max(t, nextSlot);
  nextSlot = at + gap;
  if (at > t) await new Promise((r) => setTimeout(r, at - t));
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A number field of a raw API object, or null. */
function rawNum(raw: unknown, key: string): number | null {
  if (!isObj(raw)) return null;
  const v = raw[key];
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** The trade's Montra row id (what `before` pages by). */
export const tradeId = (t: api.ApiTrade): number | null => {
  const n = rawNum(t.raw, 'id');
  return n !== null && Number.isSafeInteger(n) ? n : null;
};

/** The pool price after the trade, HYPE per whole token (the API's decimal string), or null. */
export const tradePrice = (t: api.ApiTrade): number | null => {
  const n = rawNum(t.raw, 'price');
  return n !== null && n > 0 ? n : null;
};

/** True when a wallet trade (/api/wallets/{w}/trades) is quoted in native HYPE. */
export function tradeIsHype(t: api.ApiTrade): boolean {
  const raw = t.raw;
  if (!isObj(raw) || !isObj(raw.quote)) return false;
  return raw.quote.native === true || String(raw.quote.address ?? '').toLowerCase() === NATIVE;
}

export interface UniverseResult {
  listed: number;
  requests: number;
  failedPages: number;
}

/** Runs `fn` over items with at most `n` at once. */
export async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async (): Promise<void> => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
}

/** Reads the universe into copy_tokens. */
export async function refreshUniverse(o: { nowSec: number; lookbackSec: number; d?: CacheDb; stop?: () => boolean }): Promise<UniverseResult> {
  const d = o.d ?? cacheDb();
  const since = o.nowSec - o.lookbackSec;
  const cards = new Map<string, api.ApiToken>();
  let requests = 0;
  let failedPages = 0;
  const jobs: Array<{ sort: (typeof COPY_PARAMS.universeSorts)[number]; page: number }> = [];
  for (const sort of COPY_PARAMS.universeSorts) for (let page = 1; page <= COPY_PARAMS.universePages; page++) jobs.push({ sort, page });
  await pool(jobs, COPY_PARAMS.concurrency, async ({ sort, page }) => {
    if (o.stop?.()) return;
    requests += 1;
    await throttle();
    const list = await api.listTokens({ sort, page, limit: 100, quote: NATIVE });
    if (list === null) {
      failedPages += 1;
      return;
    }
    for (const c of list) {
      if (!c.quote?.native) continue;
      if (c.launchedAt === null || c.launchedAt < since) continue;
      if ((c.swaps ?? 0) < COPY_PARAMS.minTokenSwaps) continue;
      cards.set(c.address.toLowerCase(), c);
    }
  });
  const up = d.prepare(
    `insert into copy_tokens (token, symbol, creator, launched_at, fee_pips, swaps, last_trade_at, github, listed_at)
     values (@token, @symbol, @creator, @launched_at, @fee_pips, @swaps, @last_trade_at, @github, @listed_at)
     on conflict(token) do update set symbol = excluded.symbol, creator = coalesce(excluded.creator, copy_tokens.creator),
       launched_at = coalesce(excluded.launched_at, copy_tokens.launched_at), fee_pips = excluded.fee_pips, swaps = excluded.swaps,
       last_trade_at = excluded.last_trade_at, github = excluded.github, listed_at = excluded.listed_at`,
  );
  d.transaction(() => {
    for (const [token, c] of cards) {
      const last = rawNum(c.raw, 'lastTradeAt');
      up.run({
        token,
        symbol: c.symbol,
        creator: c.creator?.toLowerCase() ?? null,
        launched_at: c.launchedAt,
        fee_pips: c.totalFeePips,
        swaps: c.swaps,
        last_trade_at: last === null ? null : Math.floor(last > 1e11 ? last / 1000 : last),
        github: c.links.github.length > 0 ? 1 : 0,
        listed_at: o.nowSec,
      });
    }
  })();
  if (failedPages) log.warn('copy universe: some pages failed', { failedPages });
  return { listed: cards.size, requests, failedPages };
}

export interface SyncResult {
  tokens: number;
  fetchedTokens: number;
  newTrades: number;
  requests: number;
  failed: number;
}

export interface TokenState {
  token: string;
  max_id: number | null;
  last_trade_at?: number | null;
  fetched_at?: number | null;
}

type Row = [number, string, string, number, number, number, number | null, number | null, number];

/**
 * Fetches one token's trades newer than its newest cached one (all of them on the
 * first fetch), back to windowStart, and stores them in one transaction. A failed
 * page stores nothing: the token waits for the next run.
 */
export async function syncToken(d: CacheDb, tok: TokenState, o: { nowSec: number; windowStart: number }): Promise<{ ok: boolean; newTrades: number; requests: number }> {
  const rows: Row[] = [];
  let before: number | null = null;
  let newest: number | null = tok.max_id;
  let reachedEnd = false;
  let requests = 0;
  for (;;) {
    requests += 1;
    await throttle();
    const page = await api.getTradesPage(tok.token as Address, before, 200);
    if (page === null) return { ok: false, newTrades: 0, requests };
    let stop = false;
    let lastId: number | null = null;
    for (const t of page) {
      const id = tradeId(t);
      if (id === null) continue;
      lastId = id;
      if (tok.max_id !== null && id <= tok.max_id) {
        stop = true;
        break;
      }
      if (t.timestamp === null) continue;
      if (t.timestamp < o.windowStart) {
        stop = true;
        break;
      }
      if (!t.trader || t.quoteAmount === null || t.tokenAmount === null) continue;
      if (newest === null || id > newest) newest = id;
      rows.push([id, tok.token, t.trader.toLowerCase(), t.side === 'buy' ? 1 : 0, units18(t.quoteAmount), units18(t.tokenAmount), tradePrice(t), t.blockNumber, t.timestamp]);
    }
    if (page.length < 200) {
      reachedEnd = !stop;
      break;
    }
    if (stop || lastId === null || (before !== null && lastId >= before)) break;
    if (rows.length >= COPY_PARAMS.maxTradesPerToken) break;
    before = lastId;
  }
  // Complete: the first fetch reached the token's first trade (its launch).
  const complete = tok.max_id === null && reachedEnd ? 1 : 0;
  const insert = d.prepare(
    `insert or ignore into copy_trades (id, token, wallet, is_buy, quote, amount, price, block, t) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const done = d.prepare(
    `update copy_tokens set max_id = ?, fetched_at = ?, complete = case when ? then 1 else complete end,
       launch_block = case when ? then (select min(block) from copy_trades where token = ?) else launch_block end
     where token = ?`,
  );
  d.transaction(() => {
    for (const r of rows) insert.run(...r);
    done.run(newest, o.nowSec, complete, complete, tok.token, tok.token);
  })();
  return { ok: true, newTrades: rows.length, requests };
}

/**
 * Fetches the trades of every universe token listed since `listedSince` that
 * traded after its last fetch (syncToken), a few tokens at a time.
 */
export async function syncTrades(o: {
  nowSec: number;
  windowStart: number;
  listedSince: number;
  d?: CacheDb;
  onProgress?: (done: number, total: number) => void;
  stop?: () => boolean;
}): Promise<SyncResult> {
  const d = o.d ?? cacheDb();
  const due = d
    .prepare(
      `select token, max_id, last_trade_at, fetched_at from copy_tokens
       where listed_at >= ? and (max_id is null or fetched_at is null or last_trade_at is null or last_trade_at >= fetched_at - 60)`,
    )
    .all(o.listedSince) as TokenState[];
  const res: SyncResult = { tokens: due.length, fetchedTokens: 0, newTrades: 0, requests: 0, failed: 0 };
  let n = 0;
  await pool(due, COPY_PARAMS.concurrency, async (tok) => {
    if (o.stop?.()) return;
    try {
      const r = await syncToken(d, tok, o);
      res.requests += r.requests;
      if (!r.ok) {
        res.failed += 1;
        return;
      }
      res.fetchedTokens += 1;
      res.newTrades += r.newTrades;
    } catch (e) {
      res.failed += 1;
      log.warn('copy trades fetch failed', { token: tok.token, error: errMsg(e) });
    } finally {
      n += 1;
      o.onProgress?.(n, due.length);
    }
  });
  return res;
}

/** Drops cached trades older than keepSec and tokens no universe listed since then. */
export function pruneCache(nowSec: number, d: CacheDb = cacheDb()): { trades: number; tokens: number } {
  const cut = nowSec - COPY_PARAMS.keepSec;
  const t = d.prepare('delete from copy_trades where t < ?').run(cut).changes;
  const k = d.prepare('delete from copy_tokens where listed_at < ? and (launched_at is null or launched_at < ?)').run(cut, cut).changes;
  return { trades: t, tokens: k };
}
