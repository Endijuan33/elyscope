import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  posts: [] as Array<{ kind: string; ref: string; payload: { level: string; message: string } }>,
  seen: new Set<string>(),
}));

vi.mock('../../src/posting/index.js', () => ({
  // like the real one: the posts table refuses a second post with the same kind and ref
  publish: vi.fn(async (kind: string, ref: string, payload: { level: string; message: string }) => {
    if (m.seen.has(`${kind}:${ref}`)) return { posted: false, postIds: [], reason: 'duplicate' };
    m.seen.add(`${kind}:${ref}`);
    m.posts.push({ kind, ref, payload });
    return { posted: true, postIds: [m.posts.length] };
  }),
}));

import { HEARTBEAT_KEY, writeHeartbeat } from '../../src/agent/loop.js';
import { alertJobError, runMonitor, type MonitorDeps } from '../../src/jobs/monitor.js';
import { db, kvSet, useTestDb } from '../../src/db.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { H, riskFixture, rows } from './helpers.js';

const SLOT = Math.floor(new Date('2026-12-06T19:00:00Z').getTime() / 1000);

function deps(over: Partial<MonitorDeps> = {}): Partial<MonitorDeps> {
  return {
    nowMs: () => (SLOT + 3600) * 1000,
    killState: () => null,
    live: () => false,
    balance: async () => H(1),
    ...over,
  };
}

const messages = (): string[] => m.posts.map((p) => p.payload.message);

beforeEach(() => {
  useTestDb();
  setRiskOverrideForTest(riskFixture());
  m.posts = [];
  m.seen = new Set();
});

describe('monitor', () => {
  it('alerts once per KILL trip, and once when it is removed', async () => {
    const kill = { marker: '1000', text: '2026-12-06T10:00:00Z telegram: /kill' };
    await runMonitor(deps({ killState: () => kill }));
    await runMonitor(deps({ killState: () => kill }));
    expect(messages().filter((x) => x.startsWith('KILL is set'))).toHaveLength(1);
    expect(messages()[0]).toContain('telegram: /kill');
    await runMonitor(deps({ killState: () => null }));
    expect(messages().filter((x) => x.includes('removed'))).toHaveLength(1);
    await runMonitor(deps({ killState: () => ({ marker: '2000', text: 'drawdown stop' }) })); // a new trip
    expect(messages().filter((x) => x.startsWith('KILL is set'))).toHaveLength(2);
    expect(rows('select * from alerts')).toHaveLength(3);
  });

  it('alerts once per dip under the gas reserve, live only', async () => {
    let agent = H('0.05');
    const d = deps({ live: () => true, balance: async (role) => (role === 'AGENT' ? agent : H(1)) });
    await runMonitor(d);
    await runMonitor(d);
    expect(messages().filter((x) => x.startsWith('AGENT holds 0.05 HYPE'))).toHaveLength(1);
    agent = H(1);
    await runMonitor(d);
    agent = H('0.01');
    await runMonitor(d);
    expect(messages().filter((x) => x.startsWith('AGENT holds'))).toHaveLength(2);

    m.posts = [];
    await runMonitor(deps({ live: () => false, balance: async () => 0n })); // dry-run: no gas alerts
    expect(messages().filter((x) => x.includes('gas reserve'))).toHaveLength(0);
  });

  it('alerts a missed settlement once, but not for a slot before the service first started', async () => {
    kvSet('jobs:first_start', String(SLOT + 60)); // started after the slot
    await runMonitor(deps());
    expect(messages()).toHaveLength(0);

    kvSet('jobs:first_start', String(SLOT - 7 * 86_400));
    await runMonitor(deps({ nowMs: () => (SLOT + 600) * 1000 })); // within the 30 minute grace
    expect(messages()).toHaveLength(0);
    await runMonitor(deps());
    await runMonitor(deps());
    expect(messages().filter((x) => x.startsWith('No settlement was recorded for 2026-W49'))).toHaveLength(1);
  });

  it('reminds about a settlement waiting for /approve and reports a failed one', async () => {
    kvSet('jobs:first_start', String(SLOT - 7 * 86_400));
    db().prepare(`insert into settlements (week, at, dry_run, status) values ('2026-W49', ?, 0, 'pending_approval')`).run(SLOT);
    db().prepare(`insert into settlements (week, at, dry_run, status, reason) values ('2026-W48', ?, 0, 'failed', 'gave up')`).run(SLOT - 7 * 86_400);
    await runMonitor(deps({ nowMs: () => (SLOT + 13 * 3600) * 1000 }));
    await runMonitor(deps({ nowMs: () => (SLOT + 14 * 3600) * 1000 }));
    expect(messages().filter((x) => x.includes('waited more than 12 hours'))).toHaveLength(1);
    expect(messages().filter((x) => x.includes('failed: gave up'))).toHaveLength(1);
    expect(messages().filter((x) => x.startsWith('No settlement'))).toHaveLength(0);
  });

  it('watches the heartbeat the trading agent really writes (agent:heartbeat), so a stalled agent alerts', async () => {
    // The row exactly as the agent service writes it after every loop.
    const hb = writeHeartbeat(null);
    const beat = (at: number): void => kvSet(HEARTBEAT_KEY, JSON.stringify({ ...hb, at }));
    beat(SLOT + 3600 - 60);
    await runMonitor(deps());
    expect(messages().filter((x) => x.includes('agent service'))).toHaveLength(0);
    // The agent stops looping: 20 minutes without a heartbeat.
    beat(SLOT + 3600 - 1200);
    await runMonitor(deps());
    await runMonitor(deps());
    expect(messages().filter((x) => x.includes('The agent service has not reported for 20 minutes'))).toHaveLength(1);
    beat(SLOT + 3600);
    await runMonitor(deps());
    expect(messages().filter((x) => x.includes('agent service is reporting again'))).toHaveLength(1);
    // An unreadable row is not a time: no alert from it.
    kvSet(HEARTBEAT_KEY, 'not json');
    await runMonitor(deps());
    expect(messages().filter((x) => x.includes('has not reported'))).toHaveLength(1);
  });

  it('flags a stale heartbeat of another service once, and its recovery', async () => {
    kvSet('heartbeat:agent', String(SLOT + 3600 - 1200));
    kvSet('heartbeat:jobs', String(SLOT - 99_999)); // itself: never reported
    await runMonitor(deps());
    await runMonitor(deps());
    expect(messages().filter((x) => x.includes('agent service has not reported'))).toHaveLength(1);
    expect(messages().filter((x) => x.includes('jobs service'))).toHaveLength(0);
    kvSet('heartbeat:agent', String(SLOT + 3600));
    await runMonitor(deps());
    expect(messages().filter((x) => x.includes('agent service is reporting again'))).toHaveLength(1);
  });

  it('job errors alert at most once per job per 30 minutes, with secrets redacted by errMsg', async () => {
    await alertJobError('fees', new Error('rpc down'));
    await alertJobError('fees', new Error('rpc down again'));
    await alertJobError('buyback', 'quote failed');
    expect(messages()).toEqual(['Job fees failed: rpc down', 'Job buyback failed: quote failed']);
    expect(m.posts.every((p) => p.kind === 'alert')).toBe(true);
  });

  it('never puts an em or en dash in an alert', async () => {
    await alertJobError('x', new Error('bad \u2014 worse \u2013 worst'));
    expect(messages()[0]).toBe('Job x failed: bad - worse - worst');
  });
});
