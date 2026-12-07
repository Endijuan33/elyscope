/**
 * Parking (owner decision 2026-12-07): a position open longer than
 * exits.parkAfterHours without its take-profit becomes 'parked'. It frees its
 * slot of maxOpenPositions, is never sold at a loss, the exit loop still sells
 * it at 3x (cost x 1.1, then the moonbag close), and it still blocks a second buy
 * of the same token. Real dry-run send function, fake chain and Montra layer.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TickContext } from '../../src/agent/context.js';
import { manageOpenPositions } from '../../src/agent/exit-loop.js';
import { resetAgentCachesForTest, tick } from '../../src/agent/loop.js';
import { parkAfterText, parkReason, parkStalePositions } from '../../src/agent/park.js';
import { preBuyRisk } from '../../src/agent/risk-check.js';
import { db, now } from '../../src/db.js';
import { heldPositions, openPositionCount, parkedPositionCount } from '../../src/ledger.js';
import type { Risk } from '../../src/risk.js';
import { activityJson } from '../../src/web/data.js';
import * as S from '../sender/support.js';

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const { fakePublicClient } = await import('../sender/support.js');
  return { ...actual, publicClient: fakePublicClient };
});
vi.mock('../../src/montra/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/core.js')>();
  const { fakeCore } = await import('../sender/support.js');
  return { ...actual, ...fakeCore };
});
vi.mock('../../src/montra/pool.js', async () => (await import('../sender/support.js')).fakePool);
vi.mock('../../src/posting/index.js', async () => ({ publish: (await import('../sender/support.js')).fakePublish }));

const A = S.TOKEN_A;
const COST = S.hype(0.4);
const HOUR = 3600;
type Row = Record<string, string | number | null>;
const one = <T = Row>(sql: string, ...p: unknown[]): T => db().prepare(sql).get(...p) as T;

/** The owner's exit rules: no stops, never at a loss, 3x takes out cost x 1.1, moonbag, park after 72 h. */
const OWNER = (over: Partial<Risk['exits']> = {}): Risk =>
  S.setRisk({
    exits: {
      stopLossPct: null,
      trailingStopPct: null,
      takeProfit: [{ atMultiple: 3, sellCostMultiple: 1.1 }],
      liquidityBreakPct: null,
      timeStopHours: null,
      moonbagPct: 10,
      neverSellAtLoss: true,
      parkAfterHours: 72,
      ...over,
    },
  });

const ctx = (risk: Risk): TickContext => ({ now: now(), dryRun: true, risk, agent: S.AGENT, price: { usd: 25, source: 'test fixed price', at: Date.now() } });

function hold(token: string, ageHours: number, status: 'open' | 'parked' = 'open'): number {
  S.market.add(token);
  return S.insertPosition({ token, costWei: COST, tokens: S.market.quote(token, true, COST), openedAt: now() - ageHours * HOUR, status });
}

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  resetAgentCachesForTest();
  S.insertCapital(S.hype(4));
});
afterEach(() => S.cleanupWorld());

describe('parking', () => {
  it('words: "Parked after 3 days: frees its slot, still waits for 3x, never sold at a loss"', () => {
    expect(parkReason(72, 3)).toBe('Parked after 3 days: frees its slot, still waits for 3x, never sold at a loss');
    expect(parkAfterText(24)).toBe('1 day');
    expect(parkAfterText(36)).toBe('36 hours');
  });

  it('parks open positions older than 72 h without a take-profit, and journals it', () => {
    const risk = OWNER();
    const old = hold(A, 80);
    const young = hold(S.TOKEN_B, 71);
    const tpDone = hold(S.TOKEN_C, 100);
    db().prepare(`update positions set tp_done = '[3]' where id = ?`).run(tpDone);
    const parked = parkStalePositions(ctx(risk));
    expect(parked).toEqual([old]);
    expect(one('select status, parked_at from positions where id = ?', old)).toEqual({ status: 'parked', parked_at: now() });
    expect(one('select status from positions where id = ?', young)).toEqual({ status: 'open' });
    expect(one('select status from positions where id = ?', tpDone)).toEqual({ status: 'open' });
    expect(one(`select stage, action, reason, token from decisions order by id desc limit 1`)).toEqual({
      stage: 'exit',
      action: 'hold',
      reason: 'Parked after 3 days: frees its slot, still waits for 3x, never sold at a loss',
      token: A.toLowerCase(),
    });
    // parked once: the next loop changes nothing and writes no second line
    expect(parkStalePositions(ctx(risk))).toEqual([]);
    expect((one<{ n: number }>(`select count(*) n from decisions`)).n).toBe(1);
  });

  it('off when parkAfterHours is null', () => {
    const risk = OWNER({ parkAfterHours: null });
    hold(A, 500);
    expect(parkStalePositions(ctx(risk))).toEqual([]);
    expect(one('select status from positions')).toEqual({ status: 'open' });
  });

  it('existing positions older than 72 h are parked on the next loop, and the site shows it', async () => {
    OWNER();
    const id = hold(A, 96);
    await tick();
    expect(one('select status from positions where id = ?', id)).toEqual({ status: 'parked' });
    const act = activityJson(10).activity.find((a) => a.token === A.toLowerCase());
    expect(act).toMatchObject({ kind: 'parked', label: 'Parked', text: 'after 3 days: frees its slot, still waits for 3x, never sold at a loss' });
  });

  it('a parked position frees its slot (risk check), but still counts in equity', async () => {
    const risk = OWNER();
    S.setRisk({ ...risk, maxOpenPositions: 2 });
    hold(A, 100);
    hold(S.TOKEN_B, 1);
    expect(openPositionCount(true)).toBe(2);
    expect(await preBuyRisk(true, { ...risk, maxOpenPositions: 2 }, { usd: 25, source: 'test', at: Date.now() })).toMatchObject({ ok: false, reason: 'max open positions (2) reached' });
    parkStalePositions(ctx(risk));
    expect(openPositionCount(true)).toBe(1);
    expect(parkedPositionCount(true)).toBe(1);
    expect(heldPositions(true).map((p) => p.status).sort()).toEqual(['open', 'parked']);
    expect(await preBuyRisk(true, { ...risk, maxOpenPositions: 2 }, { usd: 25, source: 'test', at: Date.now() })).toEqual({ ok: true });
  });

  it('a parked position under entry is held, never sold at a loss', async () => {
    const risk = OWNER();
    const id = hold(A, 100, 'parked');
    S.market.setPriceMultiple(A, 0.4);
    await manageOpenPositions(ctx(risk));
    expect(one('select status, tokens_left = tokens_bought as whole from positions where id = ?', id)).toEqual({ status: 'parked', whole: 1 });
    expect(one<{ n: number }>(`select count(*) n from sends where purpose = 'trade_sell'`).n).toBe(0);
  });

  it('a parked position at 3x sells cost x 1.1 and closes with the moonbag, like an open one', async () => {
    const risk = OWNER();
    const id = hold(A, 100, 'parked');
    S.market.setPriceMultiple(A, 3.3);
    await manageOpenPositions(ctx(risk));
    const p = one<{ status: string; proceeds_wei: string; tokens_left: string; exit_reason: string }>(
      'select status, proceeds_wei, tokens_left, exit_reason from positions where id = ?',
      id,
    );
    expect(p.status).toBe('closed');
    // cost x 1.1 taken out (within the fake pool's wei rounding)
    expect(BigInt(p.proceeds_wei) >= (COST * 11n) / 10n - 1_000n).toBe(true);
    expect(BigInt(p.tokens_left) > 0n).toBe(true);
    expect(p.exit_reason).toMatch(/moonbag kept/);
    expect(one<{ n: number }>(`select count(*) n from sends where purpose = 'trade_sell' and status = 'simulated'`).n).toBe(1);
  });
});
