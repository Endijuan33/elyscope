/**
 * The copy-trading trade cache: Montra trades of HYPE-quoted launches over the
 * lookback, in its OWN SQLite file next to the main database
 * (data/copy-cache.sqlite by default). It is a disposable read cache (about a
 * million rows a week): never backed up, rebuilt from the Montra API when lost,
 * and kept out of the main database the backups and the web server read.
 */
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import type { CopyToken, CopyTrade } from './discover.js';

export type CacheDb = Database.Database;

const SCHEMA = `
create table if not exists copy_tokens (
  token text primary key,
  symbol text,
  creator text,
  launched_at integer,
  fee_pips integer,
  swaps integer,
  last_trade_at integer,
  max_id integer,                        -- newest cached trade id (null: never fetched)
  complete integer not null default 0,   -- 1 when the cache holds every trade back to the launch
  launch_block integer,
  github integer,                        -- 1 when the card names a GitHub link
  listed_at integer not null,            -- last time a universe read listed it
  fetched_at integer
);
-- analysis only (floats): never a ledger amount
create table if not exists copy_trades (
  id integer primary key,                -- Montra trade row id
  token text not null,
  wallet text not null,
  is_buy integer not null,
  quote real not null,                   -- HYPE paid (buy, fee included) or received (sale)
  amount real not null,                  -- whole tokens (18 decimals)
  price real,                            -- pool price after the swap, HYPE per token
  block integer,
  t integer not null
);
create index if not exists copy_trades_t on copy_trades(t);
create index if not exists copy_trades_token on copy_trades(token, id);
`;

let instance: CacheDb | null = null;

/** The cache path: data/copy-cache.sqlite beside DB_PATH (in memory when DB_PATH is). */
export function cachePath(): string {
  return config.dbPath === ':memory:' ? ':memory:' : join(dirname(config.dbPath), 'copy-cache.sqlite');
}

export function openCache(path: string = cachePath()): CacheDb {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const d = new Database(path);
  d.pragma('busy_timeout = 5000');
  d.pragma('journal_mode = WAL');
  // The first layout kept amounts as wei strings (about 3x the size): it is a cache, so start over.
  const cols = d.pragma('table_info(copy_trades)') as Array<{ name: string; type: string }>;
  if (cols.some((c) => c.name === 'quote' && c.type.toLowerCase() === 'text')) {
    d.exec('drop table copy_trades; update copy_tokens set max_id = null, fetched_at = null, complete = 0, launch_block = null');
  }
  d.exec(SCHEMA);
  return d;
}

export function cacheDb(): CacheDb {
  if (!instance) instance = openCache();
  return instance;
}

/** Tests only. */
export function useTestCache(): CacheDb {
  instance = openCache(':memory:');
  return instance;
}

export interface CachedTokenRow {
  token: string;
  symbol: string | null;
  creator: string | null;
  launched_at: number | null;
  fee_pips: number | null;
  swaps: number | null;
  last_trade_at: number | null;
  max_id: number | null;
  complete: number;
  launch_block: number | null;
  github: number | null;
  listed_at: number;
  fetched_at: number | null;
}

export function cachedTokens(d: CacheDb = cacheDb()): CachedTokenRow[] {
  return d.prepare('select * from copy_tokens').all() as CachedTokenRow[];
}

interface TradeRow {
  id: number;
  token: string;
  wallet: string;
  is_buy: number;
  quote: number;
  amount: number;
  price: number | null;
  block: number | null;
  t: number;
}

/** A decimal string of 18-decimal base units as a float of whole units (analysis only). */
export function units18(v: string): number {
  if (!/^\d+$/.test(v)) return 0;
  const n = Number(v) / 1e18;
  return Number.isFinite(n) ? n : 0;
}

/** Cached trades with fromT <= t < toT. Addresses are interned (one string per wallet). */
export function loadTrades(fromT: number, toT: number, d: CacheDb = cacheDb()): CopyTrade[] {
  const out: CopyTrade[] = [];
  const names = new Map<string, string>();
  const intern = (s: string): string => {
    const v = names.get(s);
    if (v !== undefined) return v;
    names.set(s, s);
    return s;
  };
  const it = d.prepare('select * from copy_trades where t >= ? and t < ?').iterate(fromT, toT) as IterableIterator<TradeRow>;
  for (const r of it) {
    out.push({
      id: r.id,
      token: intern(r.token),
      wallet: intern(r.wallet),
      isBuy: r.is_buy === 1,
      quote: r.quote,
      amount: r.amount,
      price: r.price,
      block: r.block,
      t: r.t,
    });
  }
  return out;
}

/** Launch facts of every cached token; the launch block only when its whole history is cached. */
export function loadTokens(d: CacheDb = cacheDb()): CopyToken[] {
  return cachedTokens(d).map((r) => ({
    token: r.token,
    creator: r.creator,
    launchedAt: r.launched_at,
    launchBlock: r.complete === 1 ? r.launch_block : null,
  }));
}
