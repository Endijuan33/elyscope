/**
 * scripts/reset-ledger.ts on a real SQLite file in a temp folder: the dry run
 * changes nothing; --apply makes an integrity-checked archive first, then clears
 * the trading history and keeps scans, signals, subscribers, signal posts and
 * the paused flag. It refuses while the agent runs or a live send may land.
 */
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { now, openDatabase, type DB } from '../../src/db.js';
import { archivePath, blockers, CLEARED_TABLES, counts, main } from '../../scripts/reset-ledger.js';

let dir: string;
let path: string;
let d: DB;
let lines: string[];
const run = (...argv: string[]): Promise<number> => main(argv, (l) => lines.push(l), d, path);
const n = (sql: string, db: DB = d): number => (db.prepare(sql).get() as { n: number }).n;
const kvKeys = (db: DB = d): string[] => (db.prepare('select k from kv order by k').all() as Array<{ k: string }>).map((r) => r.k);

function seed(): void {
  const t = now();
  const ex = (sql: string, ...p: unknown[]): void => void d.prepare(sql).run(...p);
  ex(`insert into positions (token, opened_at, status, dry_run, cost_wei, tokens_bought, tokens_left) values ('0xa', ?, 'open', 0, '1', '1', '1')`, t);
  ex(`insert into trades (token, side, at, dry_run, amount_in, status) values ('0xa', 'buy', ?, 0, '1', 'confirmed')`, t);
  ex(`insert into sends (at, role, purpose, to_addr, value_wei, dry_run, status) values (?, 'AGENT_OLD', 'sweep', '0x1', '1', 0, 'confirmed')`, t);
  ex(`insert into decisions (at, action, stage, reason, dry_run) values (?, 'buy', 'gate', 'ok', 0)`, t);
  ex(`insert into capital_events (at, type, amount_wei, dry_run) values (?, 'start', '1', 0)`, t);
  ex(`insert into collections (at, role, amount_wei, dry_run, status) values (?, 'AGENT', '1', 0, 'done')`, t);
  ex(`insert into burns (at, source, hype_in_wei, dry_run, status) values (?, 'buyback', '1', 0, 'done')`, t);
  ex(`insert into settlements (week, at, dry_run, status) values ('2026-W49', ?, 0, 'skipped')`, t);
  ex(`insert into signals (token, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json, updated_at) values ('0xa', ?, 'pass', 80, '[]', '{}', '{}', ?)`, t, t);
  ex(`insert into launches (token, source, first_seen_at) values ('0xa', 'chain', ?)`, t);
  ex(`insert into scan_runs (token, at, status, score, reasons, checks_json, raw_json) values ('0xa', ?, 'pass', 80, '[]', '{}', '{}')`, t);
  ex(`insert into github_cache (url, status, fetched_at) values ('https://api.github.com/x', 200, ?)`, t);
  ex(`insert into subscribers (chat_id, subscribed_at) values (42, ?)`, t);
  ex(`insert into alerts (at, kind, message, sent) values (?, 'x', 'y', 1)`, t);
  ex(`insert into posts (id, kind, ref, channel, dry_run, body, created_at) values (1, 'signal', '0xa', 'telegram', 0, 's', ?)`, t);
  ex(`insert into posts (id, kind, ref, channel, dry_run, body, created_at) values (2, 'call', '0xa', 'telegram', 0, 'c', ?)`, t);
  ex(`insert into posts (id, kind, ref, channel, dry_run, body, created_at) values (3, 'exit', '1:1', 'telegram', 0, 'e', ?)`, t);
  ex(`insert into post_markup (post_id, reply_markup) values (1, '{}'), (2, '{}')`);
  ex(`insert into broadcasts (post_id, created_at) values (1, ?), (2, ?)`, t, t);
  for (const k of [
    'paused',
    'paused_by',
    'agent:exiting:1',
    'agent:lastquote:1',
    'agent:pendingsale:1',
    'settle:attempt:1',
    'monitor:pending:1',
    'monitor:low:AGENT',
    'scan:last_block',
    'telegram:update_offset',
    'jobs:last:fees',
    'heartbeat:jobs',
  ]) {
    ex('insert into kv (k, v, updated_at) values (?, ?, ?)', k, k === 'paused' ? '1' : 'x', t);
  }
  // The agent stopped ten minutes ago.
  ex(`insert into kv (k, v, updated_at) values ('agent:heartbeat', '{}', ?)`, t - 600);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'elyscope-reset-'));
  path = join(dir, 'elyscope.sqlite');
  d = openDatabase(path);
  seed();
  lines = [];
});
afterEach(() => {
  vi.useRealTimers();
  d.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('dry run (default)', () => {
  it('prints the counts and what it would clear, changes nothing, writes no archive', async () => {
    const before = counts(d);
    expect(await run()).toBe(0);
    expect(counts(d)).toEqual(before);
    expect(readdirSync(dir).some((f) => f.startsWith('archive-'))).toBe(false);
    const text = lines.join('\n');
    expect(text).toContain('Row counts now (dry run, nothing changed):');
    expect(text).toMatch(/positions\s+1/);
    expect(text).toMatch(/posts \(other\)\s+2/);
    expect(text).toContain('Run with --apply');
  });
});

describe('--apply', () => {
  it('archives first (integrity ok, every row kept), then clears the history and keeps scans, signals and the paused flag', async () => {
    expect(await run('--apply')).toBe(0);
    const archive = readdirSync(dir).find((f) => /^archive-\d{4}-\d{2}-\d{2}-\d{4}\.sqlite$/.test(f));
    expect(archive).toBeDefined();
    const copy = new Database(join(dir, archive!), { readonly: true });
    try {
      for (const t of CLEARED_TABLES) expect(n(`select count(*) n from ${t}`, copy), `archive ${t}`).toBe(1);
      expect(n('select count(*) n from posts', copy)).toBe(3);
    } finally {
      copy.close();
    }

    for (const t of CLEARED_TABLES) expect(n(`select count(*) n from ${t}`), t).toBe(0);
    for (const t of ['signals', 'launches', 'scan_runs', 'github_cache', 'subscribers', 'alerts']) expect(n(`select count(*) n from ${t}`), t).toBe(1);
    expect(d.prepare('select id, kind from posts').all()).toEqual([{ id: 1, kind: 'signal' }]);
    expect(d.prepare('select post_id from post_markup').all()).toEqual([{ post_id: 1 }]);
    expect(d.prepare('select post_id from broadcasts').all()).toEqual([{ post_id: 1 }]);
    expect(kvKeys()).toEqual(['agent:heartbeat', 'heartbeat:jobs', 'jobs:last:fees', 'paused', 'paused_by', 'scan:last_block', 'telegram:update_offset']);
    expect((d.prepare(`select v from kv where k = 'paused'`).get() as { v: string }).v).toBe('1');

    const text = lines.join('\n');
    expect(text).toContain(`archive: ${join(dir, archive!)} (integrity ok)`);
    expect(text).toMatch(/positions\s+1\s+->\s+0/);
    expect(text).toMatch(/signals\s+1\s+->\s+1/);
    expect(text).toContain('pnpm capital add --type start');
  });

  it('never overwrites an archive', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
    new Database(archivePath(path)).close();
    await expect(run('--apply')).rejects.toThrow(/exists already/);
    expect(n('select count(*) n from positions')).toBe(1);
  });
});

describe('refusals', () => {
  it('while the agent heartbeat is fresh', async () => {
    d.prepare(`update kv set updated_at = ? where k = 'agent:heartbeat'`).run(now() - 30);
    expect(await run('--apply')).toBe(1);
    expect(lines.join('\n')).toMatch(/refused: the agent heartbeat is \d+ s old: stop the agent first/);
    expect(n('select count(*) n from positions')).toBe(1);
  });

  it('while a send lock is held', async () => {
    d.prepare(`insert into kv (k, v, updated_at) values ('lock:AGENT', '123', ?)`).run(now());
    expect(blockers(d)).toEqual(['lock:AGENT is held: a send is running, stop the agent and jobs first']);
    expect(await run('--apply')).toBe(1);
    expect(n('select count(*) n from sends')).toBe(1);
  });

  it("while a live send is still 'sent' (it may land)", async () => {
    d.prepare(`insert into sends (at, role, purpose, to_addr, value_wei, dry_run, status) values (?, 'AGENT_OLD', 'liquidate', '0x1', '0', 0, 'sent')`).run(now());
    expect(await run('--apply')).toBe(1);
    expect(lines.join('\n')).toMatch(/1 live send\(s\) still 'sent'/);
    expect(existsSync(archivePath(path))).toBe(false);
  });

  it('an unknown argument', async () => {
    expect(await run('--yes')).toBe(2);
  });
});
