/** scan_runs retention: 7 days kept, older rows deleted oldest first in small batches. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db, useTestDb } from '../../src/db.js';
import { pruneScanRuns, SCAN_RUNS_KEEP_SEC } from '../../src/scan/store.js';

const NOW = 1_800_000_000;
const insert = (at: number, n = 1): void => {
  const st = db().prepare(`insert into scan_runs (token, at, status, score, reasons, checks_json, raw_json) values ('0xa', ?, 'skip', 0, '[]', '{}', '{}')`);
  for (let i = 0; i < n; i++) st.run(at);
};
const count = (): number => (db().prepare('select count(*) n from scan_runs').get() as { n: number }).n;

describe('pruneScanRuns', () => {
  beforeEach(() => {
    useTestDb();
  });

  it('keeps 7 days and deletes everything older', () => {
    expect(SCAN_RUNS_KEEP_SEC).toBe(7 * 86_400);
    insert(NOW - 8 * 86_400, 30);
    insert(NOW - SCAN_RUNS_KEEP_SEC - 1, 5);
    insert(NOW - SCAN_RUNS_KEEP_SEC, 4); // exactly 7 days: kept
    insert(NOW - 3600, 10);
    expect(pruneScanRuns(NOW)).toBe(35);
    expect(count()).toBe(14);
    expect(pruneScanRuns(NOW)).toBe(0);
  });

  it('works in batches and stops after maxBatches (the rest goes next time)', () => {
    insert(NOW - 10 * 86_400, 25);
    expect(pruneScanRuns(NOW, { batch: 10, maxBatches: 2 })).toBe(20);
    expect(count()).toBe(5);
    expect(pruneScanRuns(NOW, { batch: 10, maxBatches: 2 })).toBe(5);
    expect(count()).toBe(0);
  });

  it('deletes by age through the scan_runs(at) index', () => {
    const plan = db().prepare('explain query plan select id from scan_runs where at < ? order by at, id limit ?').all(NOW, 10) as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/scan_runs_at/);
  });
});
