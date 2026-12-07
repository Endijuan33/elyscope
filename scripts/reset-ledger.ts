/**
 * Fresh start for the trading books after the agent wallet rotation (owner
 * decision 2026-12-07). Run by the lead AFTER pnpm liquidate-old, while the
 * agent and jobs are stopped:
 *
 *   pnpm reset-ledger            dry run: row counts now and what would be removed
 *   pnpm reset-ledger --apply    archive copy first, then clears the trading history
 *
 * --apply makes data/archive-<UTC date and time>.sqlite with SQLite's online
 * backup (integrity checked; nothing is cleared without it), then, in one
 * transaction, clears:
 *   positions, trades, sends, decisions, capital_events, collections, burns,
 *   settlements, every post that is not a signal (calls, exits, buybacks,
 *   settlements, recaps, alerts) with its Telegram buttons and broadcasts, and
 *   the agent's kv state (unfinished exits, last quotes, pending sales,
 *   settlement attempts, monitor flags about trades and settlements).
 * It keeps signals, launches, scan runs, the GitHub cache, subscribers, posts of
 * kind 'signal', alerts, the paused flag, the scanner and Telegram cursors, the
 * job schedule and the heartbeats. Holds no key and sends nothing.
 *
 * It refuses while the agent heartbeat or a send lock is fresh (the agent or a
 * job is running) or while a live send is still 'sent' (it could still land).
 * Afterwards record the new start capital: pnpm capital add --type start --tx <hash>.
 */
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { db, now, type DB } from '../src/db.js';

/** Tables cleared completely. */
export const CLEARED_TABLES = ['positions', 'trades', 'sends', 'decisions', 'capital_events', 'collections', 'burns', 'settlements'] as const;
/** Tables kept as they are (shown for the counts). */
export const KEPT_TABLES = ['signals', 'launches', 'scan_runs', 'github_cache', 'subscribers', 'alerts'] as const;

/** kv keys that are agent or settlement state (cleared). `paused`, cursors, job times and heartbeats stay. */
const KV_CLEARED = `(k like 'agent:%' and k != 'agent:heartbeat') or k like 'settle:%' or k like 'monitor:pending:%'
  or k like 'monitor:failed:%' or k like 'monitor:missed:%' or k like 'monitor:low:%'`;
const POSTS_CLEARED = `kind != 'signal'`;

/** A heartbeat or lock newer than this means a process is running. */
const FRESH_SEC = 180;

export type Counts = Record<string, number>;

const count = (d: DB, sql: string): number => (d.prepare(sql).get() as { n: number }).n;

/** Row counts per table (posts split into signal and other, kv into cleared and kept). */
export function counts(d: DB): Counts {
  const c: Counts = {};
  for (const t of [...CLEARED_TABLES, ...KEPT_TABLES]) c[t] = count(d, `select count(*) n from ${t}`);
  c['posts (signal)'] = count(d, `select count(*) n from posts where not (${POSTS_CLEARED})`);
  c['posts (other)'] = count(d, `select count(*) n from posts where ${POSTS_CLEARED}`);
  c['post_markup'] = count(d, 'select count(*) n from post_markup');
  c['broadcasts'] = count(d, 'select count(*) n from broadcasts');
  c['kv (agent state)'] = count(d, `select count(*) n from kv where ${KV_CLEARED}`);
  c['kv (kept)'] = count(d, `select count(*) n from kv where not (${KV_CLEARED})`);
  return c;
}

/** Why --apply must not run now, or null. */
export function blockers(d: DB, at: number = now()): string[] {
  const out: string[] = [];
  const hb = d.prepare(`select updated_at from kv where k = 'agent:heartbeat'`).get() as { updated_at: number } | undefined;
  if (hb && at - hb.updated_at < FRESH_SEC) out.push(`the agent heartbeat is ${at - hb.updated_at} s old: stop the agent first`);
  const locks = d.prepare(`select k, updated_at from kv where k like 'lock:%' and updated_at > ?`).all(at - FRESH_SEC) as Array<{ k: string }>;
  for (const l of locks) out.push(`${l.k} is held: a send is running, stop the agent and jobs first`);
  const sent = count(d, `select count(*) n from sends where status = 'sent' and dry_run = 0`);
  if (sent) out.push(`${sent} live send(s) still 'sent' (no receipt yet): settle them first, they may still land`);
  return out;
}

/** Clears the trading history in one transaction. */
export function clearLedger(d: DB): void {
  d.transaction(() => {
    for (const t of CLEARED_TABLES) d.prepare(`delete from ${t}`).run();
    d.prepare(`delete from posts where ${POSTS_CLEARED}`).run();
    d.prepare('delete from post_markup where post_id not in (select id from posts)').run();
    d.prepare('delete from broadcasts where post_id not in (select id from posts)').run();
    d.prepare(`delete from kv where ${KV_CLEARED}`).run();
  }).immediate();
}

/** data/archive-YYYY-MM-DD-HHMM.sqlite next to the database (never overwritten). */
export function archivePath(dbPath: string, at: Date = new Date()): string {
  const iso = at.toISOString();
  return join(dirname(dbPath), `archive-${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}.sqlite`);
}

/** SQLite online backup to `path`, then an integrity check of the copy. Throws when the copy is not sound. */
export async function archive(d: DB, path: string): Promise<void> {
  if (existsSync(path)) throw new Error(`${path} exists already: wait a minute or move it`);
  await d.backup(path);
  const copy = new Database(path, { readonly: true });
  try {
    const ok = copy.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') throw new Error(`archive integrity check failed (${String(ok)}): nothing was cleared`);
  } finally {
    copy.close();
  }
}

function table(before: Counts, after: Counts | null): string[] {
  const keys = Object.keys(before);
  const w = Math.max(...keys.map((k) => k.length));
  return keys.map((k) => `  ${k.padEnd(w)}  ${String(before[k]).padStart(8)}${after ? `  ->  ${String(after[k]).padStart(8)}` : ''}`);
}

export async function main(argv: string[], out: (line: string) => void = console.log, d: DB = db(), dbPath: string = config.dbPath): Promise<number> {
  const apply = argv.includes('--apply');
  const unknown = argv.filter((a) => a !== '--apply');
  if (unknown.length) {
    out(`unknown argument ${unknown[0]}\nusage: pnpm reset-ledger [--apply]`);
    return 2;
  }
  const before = counts(d);
  if (!apply) {
    out('Row counts now (dry run, nothing changed):');
    for (const l of table(before, null)) out(l);
    out(`Would clear: ${CLEARED_TABLES.join(', ')}, posts other than signals (${before['posts (other)']}), their buttons and broadcasts, and the agent kv state (${before['kv (agent state)']}).`);
    out(`Keeps: ${KEPT_TABLES.join(', ')}, signal posts, the paused flag, cursors, job times and heartbeats.`);
    const b = blockers(d);
    for (const x of b) out(`blocked: ${x}`);
    out('Run with --apply to archive the database and clear the history.');
    return 0;
  }
  const b = blockers(d);
  if (b.length) {
    for (const x of b) out(`refused: ${x}`);
    return 1;
  }
  if (dbPath === ':memory:') {
    out('refused: an in-memory database cannot be archived');
    return 1;
  }
  const path = archivePath(dbPath);
  await archive(d, path);
  out(`archive: ${path} (integrity ok)`);
  clearLedger(d);
  const after = counts(d);
  out('Row counts before -> after:');
  for (const l of table(before, after)) out(l);
  out('Next: pnpm capital add --type start --tx <the sweep or funding tx> [--internal], then start the services.');
  return 0;
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const strip = (p: string): string => p.replace(/\.(c|m)?(t|j)s$/, '');
  return strip(resolve(entry)) === strip(fileURLToPath(import.meta.url));
})();

if (isMain) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      console.error(`reset-ledger error: ${(e as Error).message}`);
      process.exit(1);
    });
}
