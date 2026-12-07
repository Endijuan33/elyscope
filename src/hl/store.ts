/**
 * Storage of the Hyperliquid watcher: the hl_signals table (src/db.ts).
 * Signals only. Nothing here touches `signals`, `launches`, `positions` or any
 * table the trading agent reads, and the agent never reads hl_signals.
 * Addresses lowercase, times unix seconds, unknown values NULL.
 */
import { db, now, toJson } from '../db.js';
import type { BuilderOutcome } from '../builder/index.js';
import type { HlChecks, HlStatus } from './checks.js';
import { HL_RULES, type HlChain } from './rules.js';
import type { HlCandidate, HlLinks, HlMarket } from './types.js';

export interface HlRow {
  key: string;
  chain: HlChain;
  address: string;
  name: string | null;
  symbol: string | null;
  coin: string | null;
  pool: string | null;
  dex: string | null;
  source: string;
  created_at: number | null;
  first_seen_at: number;
  status: 'new' | 'old' | HlStatus;
  score: number | null;
  reasons: string | null;
  checks_json: string | null;
  market_json: string | null;
  links_json: string | null;
  raw_json: string | null;
  scanned_at: number | null;
  info_at: number | null;
  first_pass_at: number | null;
  github_url: string | null;
  github_source: string | null;
  github_others: string | null;
  builder_score: number | null;
  builder_verdict: string | null;
  builder_reasons: string | null;
  builder_facts: string | null;
  builder_checked_at: number | null;
  updated_at: number;
}

export const hlKey = (chain: HlChain, address: string): string => `${chain}:${address.toLowerCase()}`;

export function getHl(key: string): HlRow | undefined {
  return db().prepare('select * from hl_signals where key = ?').get(key) as HlRow | undefined;
}

export function parseJson<T>(v: string | null | undefined): T | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

/**
 * Stores a discovered token once. Returns 'inserted' for a new token ('new',
 * or 'old' when its launch is already older than HL_RULES.maxNewAgeSec), or
 * 'known' (then only missing name, symbol, pool and launch time are filled).
 */
export function upsertCandidate(c: HlCandidate, at: number = now(), extra: { coin?: string | null } = {}): 'inserted' | 'known' {
  const key = hlKey(c.chain, c.address);
  const existed = isKnown(key);
  const old = c.createdAt !== null && at - c.createdAt > HL_RULES.maxNewAgeSec;
  db()
    .prepare(
      `insert into hl_signals (key, chain, address, name, symbol, coin, pool, dex, source, created_at, first_seen_at, status, market_json, links_json, updated_at)
       values (@key, @chain, @address, @name, @symbol, @coin, @pool, @dex, @source, @created, @at, @status, @market, @links, @at)
       on conflict(key) do update set
         name = coalesce(hl_signals.name, excluded.name), symbol = coalesce(hl_signals.symbol, excluded.symbol),
         coin = coalesce(hl_signals.coin, excluded.coin), pool = coalesce(hl_signals.pool, excluded.pool),
         dex = coalesce(hl_signals.dex, excluded.dex), created_at = coalesce(hl_signals.created_at, excluded.created_at),
         links_json = coalesce(hl_signals.links_json, excluded.links_json)`,
    )
    .run({
      key,
      chain: c.chain,
      address: c.address.toLowerCase(),
      name: c.name,
      symbol: c.symbol,
      coin: extra.coin ?? null,
      pool: c.pool,
      dex: c.dex,
      source: c.source,
      created: c.createdAt,
      at,
      status: old ? 'old' : 'new',
      market: c.market ? toJson(c.market) : null,
      links: c.links ? toJson(c.links) : null,
    });
  return existed ? 'known' : 'inserted';
}

/** True when the key is stored already (any status). */
export function isKnown(key: string): boolean {
  return !!db().prepare('select 1 from hl_signals where key = ?').get(key);
}

/** A launch time learned later (DexScreener pair creation): a token found to be old is marked 'old' before any scan. */
export function setCreatedAt(key: string, createdAt: number, at: number = now()): void {
  db().prepare('update hl_signals set created_at = coalesce(created_at, ?) where key = ?').run(createdAt, key);
  db()
    .prepare(`update hl_signals set status = 'old', updated_at = ? where key = ? and status = 'new' and created_at is not null and ? - created_at > ?`)
    .run(at, key, at, HL_RULES.maxNewAgeSec);
}

export interface HlScanRecord {
  key: string;
  at: number;
  status: HlStatus;
  score: number;
  reasons: string[];
  checks: HlChecks;
  market: HlMarket | null;
  links: HlLinks | null;
  raw: Record<string, unknown>;
  name?: string | null;
  symbol?: string | null;
  infoAt?: number | null;
}

export function saveHlScan(r: HlScanRecord): void {
  db()
    .prepare(
      `update hl_signals set status = @status, score = @score, reasons = @reasons, checks_json = @checks,
         market_json = coalesce(@market, market_json), links_json = coalesce(@links, links_json), raw_json = @raw,
         scanned_at = @at, info_at = coalesce(@infoAt, info_at),
         first_pass_at = case when @status = 'pass' then coalesce(first_pass_at, @at) else first_pass_at end,
         name = coalesce(name, @name), symbol = coalesce(symbol, @symbol), updated_at = @at
       where key = @key`,
    )
    .run({
      key: r.key,
      at: r.at,
      status: r.status,
      score: r.score,
      reasons: JSON.stringify(r.reasons),
      checks: toJson(r.checks),
      market: r.market ? toJson(r.market) : null,
      links: r.links ? toJson(r.links) : null,
      raw: toJson(r.raw),
      infoAt: r.infoAt ?? null,
      name: r.name ?? null,
      symbol: r.symbol ?? null,
    });
}

export function saveHlBuilder(key: string, o: BuilderOutcome, facts: Record<string, unknown>, at: number = now()): void {
  db()
    .prepare(
      `update hl_signals set github_url = ?, github_source = ?, github_others = ?, builder_score = ?, builder_verdict = ?,
         builder_reasons = ?, builder_facts = ?, builder_checked_at = ?, updated_at = ? where key = ?`,
    )
    .run(o.githubUrl, o.githubSource, JSON.stringify(o.githubOthers), o.score, o.verdict, JSON.stringify(o.reasons), toJson(facts), at, at, key);
}

/**
 * Tokens to scan now, first scans before rescans, newest first:
 * - 'new' (never scanned) and not older than maxNewAgeSec;
 * - 'skip' rescanned every rescanEverySec inside the window, plus one last
 *   scan once the window has closed (pending failures become refusals).
 * 'pass', 'refused' and 'old' are final.
 */
export function hlDue(nowSec: number, limit: number): HlRow[] {
  return db()
    .prepare(
      `select * from hl_signals
       where (status = 'new' and coalesce(created_at, first_seen_at) >= @maxAgeAt)
          or (status = 'skip' and scanned_at <= @rescanAt
              and (coalesce(created_at, first_seen_at) >= @windowStart
                   or scanned_at < coalesce(created_at, first_seen_at) + @window))
       order by (status = 'new') desc, coalesce(created_at, first_seen_at) desc
       limit @limit`,
    )
    .all({
      maxAgeAt: nowSec - HL_RULES.maxNewAgeSec,
      rescanAt: nowSec - HL_RULES.rescanEverySec,
      windowStart: nowSec - HL_RULES.rescanWindowSec,
      window: HL_RULES.rescanWindowSec,
      limit,
    }) as HlRow[];
}

/** Passes whose builder check is missing, or 'unknown' after a transient failure and due for a retry. */
export function hlBuilderDue(nowSec: number, limit: number): HlRow[] {
  return db()
    .prepare(
      `select * from hl_signals where status = 'pass' and (
         builder_checked_at is null or (
           builder_verdict = 'unknown' and json_extract(builder_facts, '$.retryable') = 1
           and builder_checked_at <= ? and coalesce(json_extract(builder_facts, '$.attempts'), 1) < ?))
       order by scanned_at desc limit ?`,
    )
    .all(nowSec - HL_RULES.builderRetryEverySec, HL_RULES.builderMaxAttempts, limit) as HlRow[];
}

/** An earlier Hyperliquid token (either chain) with the same ticker, for the copycat check. */
export function earlierSameTicker(key: string, symbol: string | null, launchedAt: number): { symbol: string; firstSeenAt: number } | null {
  if (!symbol) return null;
  const r = db()
    .prepare(
      `select symbol, first_seen_at from hl_signals
       where lower(symbol) = lower(?) and key <> ? and coalesce(created_at, first_seen_at) < ?
       order by coalesce(created_at, first_seen_at) asc limit 1`,
    )
    .get(symbol, key, launchedAt) as { symbol: string; first_seen_at: number } | undefined;
  return r ? { symbol: r.symbol, firstSeenAt: r.first_seen_at } : null;
}
