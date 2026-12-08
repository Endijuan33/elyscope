/**
 * Scanner storage on the core schema (src/db.ts): launches, signals, scan_runs.
 * Addresses lowercase, amounts as decimal strings, times in unix seconds,
 * unknown values NULL (never 0).
 */
import { db, now, toJson } from '../db.js';
import type { ApiToken } from '../montra/api.js';
import type { LaunchEvent } from '../montra/events.js';
import type { BundleValue, Checks } from './checks.js';
import { SCAN_RULES } from './rules.js';
import type { ScanStatus } from './score.js';

export interface LaunchRow {
  token: string;
  creator: string | null;
  pool_id: string | null;
  config_id: number | null;
  quote: string | null;
  fee_recipient: string | null;
  fee_locked: number | null;
  first_buy_in: string | null;
  first_buy_out: string | null;
  block_number: number | null;
  tx_hash: string | null;
  log_index: number | null;
  launched_at: number | null;
  hook: string | null;
  hook_known: number | null;
  /** 'chain' once the TokenLaunched event was seen, 'api' while only the Montra API listed it. */
  source: string;
  api_json: string | null;
  first_seen_at: number;
}

export interface SignalRow {
  token: string;
  name: string | null;
  symbol: string | null;
  scanned_at: number;
  onchain_status: ScanStatus;
  onchain_score: number;
  onchain_reasons: string;
  checks_json: string;
  raw_json: string;
  github_url: string | null;
  github_source: string | null;
  github_others: string | null;
  builder_score: number | null;
  builder_verdict: string | null;
  builder_reasons: string | null;
  builder_facts: string | null;
  builder_checked_at: number | null;
  updated_at: number;
  /** Late confirmation (src/builder/confirm.ts); null when it was never involved. */
  confirmed_at?: number | null;
  confirm_state?: string | null;
}

const lc = (v: string | null | undefined): string | null => (v ? v.toLowerCase() : null);

export function getLaunch(token: string): LaunchRow | undefined {
  return db().prepare('select * from launches where token = ?').get(token.toLowerCase()) as LaunchRow | undefined;
}

/** Idempotent: one row per token; a chain event fills or confirms the chain fields. */
export function upsertChainLaunch(ev: LaunchEvent, at: number = now()): 'inserted' | 'updated' {
  const token = ev.token.toLowerCase();
  const existed = !!db().prepare('select 1 from launches where token = ?').get(token);
  db()
    .prepare(
      `insert into launches (token, creator, pool_id, config_id, quote, fee_recipient, fee_locked, first_buy_in, first_buy_out,
         block_number, tx_hash, log_index, source, first_seen_at)
       values (@token, @creator, @pool_id, @config_id, @quote, @fee_recipient, @fee_locked, @first_buy_in, @first_buy_out,
         @block_number, @tx_hash, @log_index, 'chain', @at)
       on conflict(token) do update set
         creator = excluded.creator, pool_id = excluded.pool_id, config_id = excluded.config_id, quote = excluded.quote,
         fee_recipient = excluded.fee_recipient, fee_locked = excluded.fee_locked,
         first_buy_in = excluded.first_buy_in, first_buy_out = excluded.first_buy_out,
         block_number = excluded.block_number, tx_hash = excluded.tx_hash, log_index = excluded.log_index,
         source = 'chain'`,
    )
    .run({
      token,
      creator: lc(ev.creator),
      pool_id: lc(ev.poolId),
      config_id: Number(ev.configId),
      quote: lc(ev.quote),
      fee_recipient: lc(ev.feeRecipient),
      fee_locked: ev.feeLocked ? 1 : 0,
      first_buy_in: ev.firstBuyIn.toString(),
      first_buy_out: ev.firstBuyOut.toString(),
      block_number: Number(ev.blockNumber),
      tx_hash: lc(ev.txHash),
      log_index: ev.logIndex,
      at,
    });
  return existed ? 'updated' : 'inserted';
}

export interface ApiLaunchResult {
  action: 'inserted' | 'filled';
  /** Fields where the chain and the API disagree (logged, chain kept). */
  mismatches: string[];
}

/** Cross-check and fill from an API card. A token the chain has not shown yet is stored with source 'api'. */
export function upsertApiLaunch(card: ApiToken, at: number = now()): ApiLaunchResult {
  const token = card.address.toLowerCase();
  const row = getLaunch(token);
  const apiJson = toJson(card);
  if (!row) {
    db()
      .prepare(
        `insert into launches (token, creator, pool_id, quote, launched_at, source, api_json, first_seen_at)
         values (?, ?, ?, ?, ?, 'api', ?, ?)`,
      )
      .run(token, lc(card.creator), lc(card.poolId), lc(card.quote?.address), card.launchedAt, apiJson, at);
    return { action: 'inserted', mismatches: [] };
  }
  const mismatches: string[] = [];
  if (row.creator && card.creator && row.creator !== card.creator.toLowerCase()) mismatches.push('creator');
  if (row.pool_id && card.poolId && row.pool_id !== card.poolId.toLowerCase()) mismatches.push('poolId');
  if (row.quote && card.quote?.address && row.quote !== card.quote.address.toLowerCase()) mismatches.push('quote');
  db()
    .prepare(
      `update launches set launched_at = coalesce(launched_at, ?), api_json = ?, creator = coalesce(creator, ?),
         pool_id = coalesce(pool_id, ?), quote = coalesce(quote, ?) where token = ?`,
    )
    .run(card.launchedAt, apiJson, lc(card.creator), lc(card.poolId), lc(card.quote?.address), token);
  return { action: 'filled', mismatches };
}

export function setLaunchedAt(token: string, launchedAt: number): void {
  db().prepare('update launches set launched_at = coalesce(launched_at, ?) where token = ?').run(launchedAt, token.toLowerCase());
}

export function setLaunchHook(token: string, hook: string, known: boolean): void {
  db().prepare('update launches set hook = ?, hook_known = ? where token = ?').run(hook.toLowerCase(), known ? 1 : 0, token.toLowerCase());
}

export function getSignal(token: string): SignalRow | undefined {
  return db().prepare('select * from signals where token = ?').get(token.toLowerCase()) as SignalRow | undefined;
}

export interface ScanRecord {
  token: string;
  name: string | null;
  symbol: string | null;
  at: number;
  status: ScanStatus;
  score: number;
  reasons: string[];
  checks: Checks;
  raw: Record<string, unknown>;
}

/**
 * Upserts the signals row and appends the scan_runs audit row, atomically. Builder fields are left alone.
 * `audit: false` leaves the scan_runs row out: a rescan that found nothing new (same status, same
 * reasons) only refreshes the signals row, so the audit table holds changes, not repeats.
 */
export function saveScan(r: ScanRecord, opts: { audit?: boolean } = {}): void {
  const token = r.token.toLowerCase();
  const reasons = JSON.stringify(r.reasons);
  const checks = toJson(r.checks);
  const raw = toJson(r.raw);
  db().transaction(() => {
    db()
      .prepare(
        `insert into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json, updated_at)
         values (@token, @name, @symbol, @at, @status, @score, @reasons, @checks, @raw, @at)
         on conflict(token) do update set
           name = coalesce(excluded.name, signals.name), symbol = coalesce(excluded.symbol, signals.symbol),
           scanned_at = excluded.scanned_at, onchain_status = excluded.onchain_status, onchain_score = excluded.onchain_score,
           onchain_reasons = excluded.onchain_reasons, checks_json = excluded.checks_json, raw_json = excluded.raw_json,
           updated_at = excluded.updated_at`,
      )
      .run({ token, name: r.name, symbol: r.symbol, at: r.at, status: r.status, score: r.score, reasons, checks, raw });
    if (opts.audit === false) return;
    db()
      .prepare('insert into scan_runs (token, at, status, score, reasons, checks_json, raw_json) values (?, ?, ?, ?, ?, ?, ?)')
      .run(token, r.at, r.status, r.score, reasons, checks, raw);
  }).immediate();
}

/**
 * Appends a scan_runs audit row only, the signals row untouched: a fresh
 * on-chain re-check that did not pass (src/builder/confirm.ts) is kept for the
 * audit without rewriting the stored pass the site shows.
 */
export function auditScan(r: ScanRecord): void {
  db()
    .prepare('insert into scan_runs (token, at, status, score, reasons, checks_json, raw_json) values (?, ?, ?, ?, ?, ?, ?)')
    .run(r.token.toLowerCase(), r.at, r.status, r.score, JSON.stringify(r.reasons), toJson(r.checks), toJson(r.raw));
}

export interface BuilderRecord {
  githubUrl: string | null;
  githubSource: string | null;
  githubOthers: string[];
  score: number | null;
  verdict: 'ok' | 'weak' | 'none' | 'unknown' | 'red_flag';
  reasons: string[];
  facts: Record<string, unknown>;
  at: number;
}

export function saveBuilder(token: string, b: BuilderRecord): void {
  db()
    .prepare(
      `update signals set github_url = ?, github_source = ?, github_others = ?, builder_score = ?, builder_verdict = ?,
         builder_reasons = ?, builder_facts = ?, builder_checked_at = ?, updated_at = ? where token = ?`,
    )
    .run(
      b.githubUrl,
      b.githubSource,
      JSON.stringify(b.githubOthers),
      b.score,
      b.verdict,
      JSON.stringify(b.reasons),
      toJson(b.facts),
      b.at,
      b.at,
      token.toLowerCase(),
    );
}

/** The launch-window bundle result an earlier scan decided (the window never changes). */
export function priorBundles(sig: SignalRow | undefined): BundleValue | null {
  if (!sig) return null;
  try {
    const raw = JSON.parse(sig.raw_json) as { bundles?: BundleValue | null };
    const b = raw.bundles;
    return b && b.decided === true && typeof b.sharePct === 'number' && Array.isArray(b.wallets) ? b : null;
  } catch {
    return null;
  }
}

export interface DueToken {
  token: string;
  first: boolean;
  launchedAt: number | null;
  block: number | null;
  scannedAt: number | null;
}

/**
 * Tokens to scan now, newest first, first scans before rescans:
 * - never scanned and not older than maxScanAge (by time, or by block distance while the time is unknown);
 *   with deferUnlisted, a launch the newest list does not show yet waits firstScanDelaySec (the indexer is a few seconds behind)
 * - 'skip' and still inside the rescan window: every 2 min while the API card is in the newest list, else every 6 min
 * - 'skip' whose last scan was inside the window that has now closed: one final scan
 *   (pending failures become refusals, unknowns stay skip)
 * 'pass' and 'refused' are final for the scanner.
 */
export function dueTokens(p: {
  nowSec: number;
  latestBlock: number | null;
  listed: ReadonlySet<string>;
  /** Hold back first scans of launches the newest list does not show yet (default false). */
  deferUnlisted?: boolean;
}): DueToken[] {
  const rows = db()
    .prepare(
      `select l.token as token, l.launched_at as launchedAt, l.first_seen_at as firstSeenAt, l.block_number as block,
              s.onchain_status as status, s.scanned_at as scannedAt
       from launches l left join signals s on s.token = l.token
       where (s.token is null
              and (l.launched_at is null or l.launched_at >= @maxAgeAt)
              and (l.launched_at is not null or l.block_number is null or l.block_number >= @minBlock))
          or (s.onchain_status = 'skip' and s.scanned_at <= @rescanAt
              and (coalesce(l.launched_at, l.first_seen_at) >= @windowStart
                   -- one last scan once the window has closed: pending failures become refusals
                   or s.scanned_at < coalesce(l.launched_at, l.first_seen_at) + @window))
       order by (s.token is null) desc, coalesce(l.launched_at, l.first_seen_at) desc, l.block_number desc`,
    )
    .all({
      maxAgeAt: p.nowSec - SCAN_RULES.maxScanAgeSec,
      minBlock: p.latestBlock === null ? 0 : p.latestBlock - SCAN_RULES.maxScanAgeBlocks,
      rescanAt: p.nowSec - SCAN_RULES.rescanEverySec,
      windowStart: p.nowSec - SCAN_RULES.rescanWindowSec,
      window: SCAN_RULES.rescanWindowSec,
    }) as Array<{
    token: string;
    launchedAt: number | null;
    firstSeenAt: number;
    block: number | null;
    status: string | null;
    scannedAt: number | null;
  }>;
  return rows
    .filter((r) =>
      r.status === null
        ? !p.deferUnlisted || p.listed.has(r.token) || r.firstSeenAt <= p.nowSec - SCAN_RULES.firstScanDelaySec
        : p.listed.has(r.token) || (r.scannedAt !== null && r.scannedAt <= p.nowSec - SCAN_RULES.rescanEveryUnlistedSec),
    )
    .map((r) => ({ token: r.token, first: r.status === null, launchedAt: r.launchedAt, block: r.block, scannedAt: r.scannedAt }));
}

/** Passed tokens whose builder check is missing, or 'unknown' after a transient failure and due for a retry. */
export function builderDue(nowSec: number): string[] {
  return (
    db()
      .prepare(
        `select token from signals where onchain_status = 'pass' and (
           builder_checked_at is null or (
             builder_verdict = 'unknown' and json_extract(builder_facts, '$.retryable') = 1
             and builder_checked_at <= ? and coalesce(json_extract(builder_facts, '$.attempts'), 1) < ?))
         order by scanned_at desc`,
      )
      .all(nowSec - SCAN_RULES.builderRetryEverySec, SCAN_RULES.builderMaxAttempts) as Array<{ token: string }>
  ).map((r) => r.token);
}

/** scan_runs rows are kept this long (the audit of every scan grows ~4,000 rows an hour). */
export const SCAN_RUNS_KEEP_SEC = 7 * 86_400;

/**
 * Deletes scan_runs rows older than keepSec, oldest first, in small batches of
 * `batch` rows with a short pause between them (pauseMs), at most maxBatches per
 * call. Each batch is its own short write transaction and the pause lets the
 * agent, the poster and the jobs take the write lock in between, so retention
 * never holds it long ("database is locked"). Returns the rows deleted. The
 * signals table keeps the latest result per token, so nothing current is lost.
 */
export async function pruneScanRuns(
  nowSec: number,
  opts: { keepSec?: number; batch?: number; maxBatches?: number; pauseMs?: number } = {},
): Promise<number> {
  const cutoff = nowSec - (opts.keepSec ?? SCAN_RUNS_KEEP_SEC);
  const batch = opts.batch ?? 500;
  const maxBatches = opts.maxBatches ?? 200;
  const pauseMs = opts.pauseMs ?? 50;
  const del = db().prepare('delete from scan_runs where id in (select id from scan_runs where at < ? order by at, id limit ?)');
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = del.run(cutoff, batch).changes;
    total += n;
    if (n < batch) break;
    if (pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
  }
  return total;
}
