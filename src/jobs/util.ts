/**
 * Small helpers shared by the jobs (phases 5 to 7). No chain access here.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatEther, formatUnits } from 'viem';
import { config } from '../config.js';
import { db } from '../db.js';
import { ENV_PATH } from '../env.js';
import { errMsg, logger } from '../log.js';
import { publish } from '../posting/index.js';
import type { PayloadByKind, PostKind, PublishResult } from '../posting/types.js';

const log = logger('jobs');

/**
 * The mode the operator configured: live only when DRY_RUN=false at startup AND
 * in .env right now (same rule as sender.liveAllowedNow, without the KILL part).
 * Rows that describe a mode (settlements, recaps) use this, so a KILL trip does
 * not turn a live week into a dry-run one. KILL is always checked separately.
 */
export function configuredLive(): boolean {
  if (config.dryRun) return false;
  try {
    const m = readFileSync(ENV_PATH, 'utf8').match(/^\s*DRY_RUN\s*=\s*["']?([A-Za-z]+)/m);
    return !!m && m[1]!.toLowerCase() === 'false';
  } catch {
    return false;
  }
}

/** Bigint from a stored decimal string. Null when absent or malformed: unknown stays unknown. */
export function toBig(v: unknown): bigint | null {
  if (v === null || v === undefined || v === '') return null;
  try {
    return BigInt(String(v));
  } catch {
    return null;
  }
}

/** Sum of a wei / token-unit column (`select <col> v ...`). NULL rows add nothing. */
export function sumWei(sql: string, ...params: unknown[]): bigint {
  return (db().prepare(sql).all(...params) as Array<{ v: string | null }>).reduce((a, r) => a + (toBig(r.v) ?? 0n), 0n);
}

export const fmtHype = (wei: bigint): string => formatEther(wei);
export const hypeOrNull = (wei: bigint | null | undefined): string | null =>
  wei === null || wei === undefined ? null : formatEther(wei);
export const tokensOrNull = (units: bigint | null | undefined, decimals = 18): string | null =>
  units === null || units === undefined ? null : formatUnits(units, decimals);

/** Whole-token amount with thousands separators, for tables (1000000000 -> "1,000,000,000"). */
export function groupDigits(decimal: string): string {
  const [int, frac] = decimal.split('.');
  const neg = int!.startsWith('-');
  const digits = neg ? int!.slice(1) : int!;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}${frac ? `.${frac}` : ''}`;
}

/** House style: no em dashes or en dashes in anything people read. */
export function plain(text: string): string {
  return text.replace(/[\u2012\u2013\u2014\u2015]/g, '-');
}

export const eqAddr = (a?: string | null, b?: string | null): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

export const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** publish() that never throws: a posting failure must not break a money job. */
export async function safePublish<K extends PostKind>(
  kind: K,
  ref: string,
  payload: PayloadByKind[K],
): Promise<PublishResult> {
  try {
    return await publish(kind, ref, payload);
  } catch (e) {
    log.warn('publish failed', { kind, ref, error: errMsg(e) });
    return { posted: false, postIds: [], reason: `publish failed: ${errMsg(e)}` };
  }
}

/** True when `metaUrl` is the module node was started with (run as a script, not imported). */
export function isEntryPoint(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const strip = (p: string): string => p.replace(/\.(c|m)?(t|j)s$/, '');
  return strip(resolve(entry)) === strip(fileURLToPath(metaUrl));
}
