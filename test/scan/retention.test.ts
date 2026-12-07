/** scan_runs retention: 7 days kept, older rows deleted oldest first in small batches. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('keeps 7 days and deletes everything older', async () => {
    expect(SCAN_RUNS_KEEP_SEC).toBe(7 * 86_400);
    insert(NOW - 8 * 86_400, 30);
    insert(NOW - SCAN_RUNS_KEEP_SEC - 1, 5);
    insert(NOW - SCAN_RUNS_KEEP_SEC, 4); // exactly 7 days: kept
    insert(NOW - 3600, 10);
    expect(await pruneScanRuns(NOW, { pauseMs: 0 })).toBe(35);
    expect(count()).toBe(14);
    expect(await pruneScanRuns(NOW, { pauseMs: 0 })).toBe(0);
  });

  it('works in batches and stops after maxBatches (the rest goes next time)', async () => {
    insert(NOW - 10 * 86_400, 25);
    expect(await pruneScanRuns(NOW, { batch: 10, maxBatches: 2, pauseMs: 0 })).toBe(20);
    expect(count()).toBe(5);
    expect(await pruneScanRuns(NOW, { batch: 10, maxBatches: 2, pauseMs: 0 })).toBe(5);
    expect(count()).toBe(0);
  });

  it('pauses between batches so other processes can take the write lock', async () => {
    insert(NOW - 10 * 86_400, 25);
    let between = 0;
    // a timer that fires only while retention yields: it counts the pauses
    const tick = setInterval(() => (between += 1), 1);
    const n = await pruneScanRuns(NOW, { batch: 10, pauseMs: 20 });
    clearInterval(tick);
    expect(n).toBe(25);
    expect(between).toBeGreaterThan(0);
  });

  it('uses small batches by default', async () => {
    insert(NOW - 10 * 86_400, 1200);
    const sizes: number[] = [];
    const real = db().prepare.bind(db());
    const spy = vi.spyOn(db(), 'prepare').mockImplementation((sql: string) => {
      const st = real(sql);
      if (!/delete from scan_runs/.test(sql)) return st;
      const run = st.run.bind(st);
      return Object.assign(st, {
        run: (...a: unknown[]) => {
          sizes.push(a[1] as number);
          return run(...a);
        },
      });
    });
    expect(await pruneScanRuns(NOW, { pauseMs: 0 })).toBe(1200);
    spy.mockRestore();
    expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
    expect(sizes.length).toBe(3);
  });

  it('deletes by age through the scan_runs(at) index', () => {
    const plan = db().prepare('explain query plan select id from scan_runs where at < ? order by at, id limit ?').all(NOW, 10) as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/scan_runs_at/);
  });
});
