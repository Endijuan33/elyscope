/**
 * Owner rule (2026-12-07): the agent buys when the call comes, never an old
 * pass. Only passes whose scan or builder verdict is at most
 * risk.buyMaxSignalAgeSec old are buy candidates.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { candidateSignals } from '../../src/agent/signals.js';
import { db, now } from '../../src/db.js';
import { loadRisk } from '../../src/risk.js';

const FRESH = '0x00000000000000000000000000000000000000f1';
const OLD = '0x00000000000000000000000000000000000000f2';
const LATE_VERDICT = '0x00000000000000000000000000000000000000f3';
const REFUSED = '0x00000000000000000000000000000000000000f4';

function insert(token: string, status: string, scannedAt: number, builderAt: number | null): void {
  db()
    .prepare(
      `insert or replace into signals (token, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json, builder_checked_at, updated_at)
       values (?, ?, ?, 80, '[]', '{}', '{}', ?, ?)`,
    )
    .run(token, scannedAt, status, builderAt, scannedAt);
}

describe('buy candidates are fresh passes only', () => {
  beforeEach(() => {
    db().prepare('delete from signals').run();
  });

  it('the shipped config allows 5 minutes', () => {
    expect(loadRisk().buyMaxSignalAgeSec).toBe(300);
  });

  it('keeps a fresh pass, drops an old one, and counts a fresh builder verdict as fresh', () => {
    const t = now();
    insert(FRESH, 'pass', t - 30, t - 25);
    insert(OLD, 'pass', t - 3600, t - 3590);
    insert(LATE_VERDICT, 'pass', t - 900, t - 60);
    insert(REFUSED, 'refused', t - 10, null);
    const got = candidateSignals(t, true, 300).map((s) => s.token);
    expect(got).toContain(FRESH);
    expect(got).toContain(LATE_VERDICT);
    expect(got).not.toContain(OLD);
    expect(got).not.toContain(REFUSED);
  });

  it('an old pass becomes a candidate only with a longer window', () => {
    const t = now();
    insert(OLD, 'pass', t - 3600, null);
    expect(candidateSignals(t, true, 300)).toHaveLength(0);
    expect(candidateSignals(t, true, 7200).map((s) => s.token)).toEqual([OLD]);
  });

  it('M3: a builder retry rewrites builder_checked_at but never makes an old pass fresh again', async () => {
    const { saveBuilder, saveScan } = await import('../../src/scan/store.js');
    const t = now();
    const RETRIED = '0x00000000000000000000000000000000000000f5';
    saveScan({ token: RETRIED, name: null, symbol: null, at: t - 3600, status: 'pass', score: 80, reasons: [], checks: {} as never, raw: {} });
    const verdict = (at: number, v: 'unknown' | 'ok') =>
      saveBuilder(RETRIED, { githubUrl: null, githubSource: null, githubOthers: [], score: null, verdict: v, reasons: [], facts: { retryable: true }, at });
    verdict(t - 3590, 'unknown'); // the first verdict, an hour ago
    verdict(t - 10, 'ok'); // a retry just now
    const row = db().prepare('select first_pass_at, first_verdict_at, builder_checked_at from signals where token = ?').get(RETRIED);
    expect(row).toEqual({ first_pass_at: t - 3600, first_verdict_at: t - 3590, builder_checked_at: t - 10 });
    expect(candidateSignals(t, true, 300).map((s) => s.token)).not.toContain(RETRIED);
  });

  it('M3: first_pass_at is set when a skip turns into a pass, and a later rescan does not move it', async () => {
    const { saveScan } = await import('../../src/scan/store.js');
    const t = now();
    const LATE = '0x00000000000000000000000000000000000000f6';
    const scan = (at: number, status: 'pass' | 'skip') =>
      saveScan({ token: LATE, name: null, symbol: null, at, status, score: 80, reasons: [], checks: {} as never, raw: {} });
    scan(t - 900, 'skip');
    expect(db().prepare('select first_pass_at from signals where token = ?').get(LATE)).toEqual({ first_pass_at: null });
    scan(t - 60, 'pass');
    scan(t - 5, 'pass');
    expect(db().prepare('select first_pass_at from signals where token = ?').get(LATE)).toEqual({ first_pass_at: t - 60 });
    expect(candidateSignals(t, true, 300).map((s) => s.token)).toContain(LATE);
    expect(candidateSignals(t + 300, true, 300).map((s) => s.token)).not.toContain(LATE);
  });

  it('M3: the migration adds the columns to an existing database once and backfills them', async () => {
    const { default: Database } = await import('better-sqlite3');
    const { migrate } = await import('../../src/db.js');
    const old = new Database(':memory:');
    old.exec(`create table kv (k text primary key, v text not null, updated_at integer not null);
      create table signals (token text primary key, scanned_at integer not null, onchain_status text not null, builder_checked_at integer);
      create table scan_runs (id integer primary key autoincrement, token text not null, at integer not null);
      create table sends (id integer primary key autoincrement, purpose text, ref text, tx_hash text);
      create table positions (id integer primary key autoincrement, token text not null, status text not null);
      insert into positions (token, status) values ('0xa', 'open');
      insert into signals values ('0xa', 100, 'pass', 150), ('0xb', 200, 'refused', null);`);
    migrate(old);
    migrate(old); // idempotent
    expect(old.prepare('select token, first_pass_at, first_verdict_at from signals order by token').all()).toEqual([
      { token: '0xa', first_pass_at: 100, first_verdict_at: 150 },
      { token: '0xb', first_pass_at: null, first_verdict_at: null },
    ]);
    expect((old.pragma('table_info(sends)') as Array<{ name: string }>).map((c) => c.name)).toContain('nonce');
    // parking: positions.parked_at, null for existing rows (the agent parks them on its next loop)
    expect(old.prepare('select status, parked_at from positions').all()).toEqual([{ status: 'open', parked_at: null }]);
    old.close();
  });
});

