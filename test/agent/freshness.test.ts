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
});
