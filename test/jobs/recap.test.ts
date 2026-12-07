import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ posts: [] as Array<{ kind: string; ref: string; payload: Record<string, unknown> }> }));

vi.mock('../../src/posting/index.js', () => ({
  publish: vi.fn(async (kind: string, ref: string, payload: Record<string, unknown>) => {
    m.posts.push({ kind, ref, payload });
    return { posted: true, postIds: [1] };
  }),
}));

import { runRecap } from '../../src/jobs/recap.js';
import { db, useTestDb } from '../../src/db.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { addClosedPosition, addCollection, H, riskFixture } from './helpers.js';

const SLOT = new Date('2026-12-06T19:00:00Z'); // week 49 settlement
const T = Math.floor(SLOT.getTime() / 1000);
const DAY = 86_400;

function burn(at: number, tokens: bigint, status = 'simulated'): void {
  db()
    .prepare(
      `insert into burns (at, source, hype_in_wei, tokens_bought, tokens_burned, dry_run, status) values (?, 'buyback', '1', ?, ?, 1, ?)`,
    )
    .run(at, tokens.toString(), tokens.toString(), status);
}

beforeEach(() => {
  useTestDb();
  setRiskOverrideForTest(riskFixture());
  m.posts = [];
});

describe('weekly recap', () => {
  it('is built from the database only, for the 7 days up to the settlement slot', async () => {
    addClosedPosition({ cost: 10, proceeds: 15, closedAt: T - 2 * DAY, sellUsd: 40 }); // +5
    addClosedPosition({ cost: 10, proceeds: 12, closedAt: T - DAY, sellUsd: 40 }); // +2
    addClosedPosition({ cost: 10, proceeds: 7, closedAt: T - 3600, sellUsd: 40 }); // -3
    addClosedPosition({ cost: 10, proceeds: 50, closedAt: T - 8 * DAY }); // last week: not counted
    addCollection('AGENT', 2, true, 'simulated', T - DAY);
    addCollection('BUYBACK', 2, true, 'simulated', T - DAY);
    addCollection('AGENT', 9, true, 'simulated', T - 9 * DAY); // older
    burn(T - DAY, H(1000));
    burn(T - 10 * DAY, H(500));
    burn(T + 60, H(250)); // the settlement's own burn just after the slot: next week's, but in the total
    db()
      .prepare(`insert into settlements (week, at, dry_run, status, wallet_value_wei, wallet_after_wei) values ('2026-W49', ?, 1, 'done', ?, ?)`)
      .run(T, H(210).toString(), H(168).toString());

    const r = await runRecap({ slot: SLOT, now: new Date((T + 120) * 1000) });
    expect(r.week).toBe('2026-W49');
    expect(r.payload).toEqual({
      week: '2026-W49',
      trades: 3,
      winRatePct: 66.7,
      realizedHype: '4',
      realizedUsd: 160,
      feesInHype: '4',
      burnedWeek: '1000',
      burnedTotal: '1750',
      walletValueHype: '168',
      nextSettlement: 'Sun 13 Dec 20:00 (Tunis)',
    });
    expect(m.posts).toEqual([{ kind: 'recap', ref: '2026-W49', payload: r.payload }]);
    expect(r.lines.join('\n')).not.toMatch(/[\u2013\u2014]/);
  });

  it('says unknown instead of inventing numbers', async () => {
    addClosedPosition({ cost: 10, proceeds: 15, closedAt: T - DAY, sellUsd: null }); // no HYPE/USD price recorded
    const r = await runRecap({ slot: SLOT, now: new Date(T * 1000) });
    expect(r.payload.trades).toBe(1);
    expect(r.payload.realizedHype).toBe('5');
    expect(r.payload.realizedUsd).toBeNull();
    expect(r.payload.walletValueHype).toBeNull(); // no settlement yet
  });

  it('a week with no closed trade has no win rate', async () => {
    const r = await runRecap({ slot: SLOT, now: new Date(T * 1000) });
    expect(r.payload.trades).toBe(0);
    expect(r.payload.winRatePct).toBeNull();
    expect(r.payload.realizedHype).toBe('0');
    expect(r.payload.burnedTotal).toBe('0');
  });
});
