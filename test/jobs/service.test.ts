import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunner, type JobOutcome, type ScheduledJob } from '../../src/jobs/service.js';
import { kvGet, useTestDb } from '../../src/db.js';
import type { Risk } from '../../src/risk.js';
import { riskFixture } from './helpers.js';

const at = (iso: string): number => new Date(iso).getTime();

function harness(results: Array<JobOutcome | Error> = []) {
  let clock = at('2026-12-06T12:00:00Z');
  const runs: string[] = [];
  const alerts: string[] = [];
  const job: ScheduledJob = {
    name: 'weekly',
    schedule: () => 'weekly sun 20:00', // 19:00 UTC
    graceSec: 24 * 3600,
    run: async (slot) => {
      runs.push(slot.toISOString());
      const next = results.shift() ?? { failed: false, summary: 'ok' };
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const monitor = vi.fn(async () => undefined);
  const resume = vi.fn(async () => undefined);
  const runner = createRunner([job], {
    nowMs: () => clock,
    loadRisk: () => riskFixture() as Risk,
    alertJobError: async (name, e) => {
      alerts.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    },
    runMonitor: monitor,
    resume,
  });
  return {
    runner,
    runs,
    alerts,
    monitor,
    resume,
    set: (iso: string) => {
      clock = at(iso);
    },
  };
}

beforeEach(() => {
  useTestDb();
});

describe('jobs service loop', () => {
  it('waits for the next slot on the very first start, then runs each slot once', async () => {
    const h = harness();
    await h.runner.tick(); // first start: Sunday 13:00 Tunis, the last slot was a week ago
    expect(h.runs).toEqual([]);
    expect(kvGet('jobs:first_start')).toBeDefined();
    expect(kvGet('heartbeat:jobs')).toBeDefined();

    h.set('2026-12-06T18:59:00Z');
    await h.runner.tick();
    expect(h.runs).toEqual([]);
    h.set('2026-12-06T19:00:30Z');
    await h.runner.tick();
    await h.runner.tick();
    expect(h.runs).toEqual(['2026-12-06T19:00:00.000Z']);
    expect(h.resume).toHaveBeenCalledTimes(4);
    expect(h.monitor).toHaveBeenCalledTimes(2); // every other tick
  });

  it('catches up a slot missed while down, within the grace period', async () => {
    const h = harness();
    await h.runner.tick();
    h.set('2026-12-07T10:00:00Z'); // down over Sunday evening, back on Monday
    await h.runner.tick();
    expect(h.runs).toEqual(['2026-12-06T19:00:00.000Z']);
  });

  it('records a slot as missed (and alerts) when it is older than the grace period', async () => {
    const h = harness();
    await h.runner.tick();
    h.set('2026-12-08T10:00:00Z');
    await h.runner.tick();
    expect(h.runs).toEqual([]);
    expect(h.alerts[0]).toMatch(/weekly: missed its 2026-12-06T19:00:00.000Z slot/);
    await h.runner.tick();
    expect(h.alerts).toHaveLength(1);
  });

  it('retries a failing job 10 minutes later, at most 3 times per slot, alerting each time', async () => {
    const h = harness([new Error('rpc down'), { failed: true, summary: 'splitter read failed' }, new Error('still down')]);
    await h.runner.tick();
    h.set('2026-12-06T19:00:10Z');
    await h.runner.tick(); // attempt 1
    h.set('2026-12-06T19:05:00Z');
    await h.runner.tick(); // too early to retry
    h.set('2026-12-06T19:10:20Z');
    await h.runner.tick(); // attempt 2
    h.set('2026-12-06T19:20:30Z');
    await h.runner.tick(); // attempt 3: gives up on this slot
    h.set('2026-12-06T19:31:00Z');
    await h.runner.tick();
    expect(h.runs).toHaveLength(3);
    expect(h.alerts).toEqual([
      'weekly: rpc down (attempt 1 of 3)',
      'weekly: splitter read failed (attempt 2 of 3)',
      'weekly: still down (attempt 3 of 3)',
    ]);
    h.set('2026-12-13T19:00:05Z');
    await h.runner.tick(); // the next slot runs normally
    expect(h.runs).toHaveLength(4);
  });

  it('never throws, even when the risk config is invalid', async () => {
    const alerts: string[] = [];
    const runner = createRunner([], {
      nowMs: () => Date.now(),
      loadRisk: () => {
        throw new Error('risk config invalid');
      },
      alertJobError: async (name) => {
        alerts.push(name);
      },
      runMonitor: async () => {
        throw new Error('monitor broke');
      },
      resume: async () => {
        throw new Error('resume broke');
      },
    });
    await expect(runner.tick()).resolves.toBeUndefined();
    expect(alerts).toEqual(['risk-config', 'settlement-resume', 'monitor']);
  });
});
