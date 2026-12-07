/**
 * The weekly settlement job in dry-run, end to end: the REAL send function
 * checks and simulates every settle_transfer (approved row, exact amounts,
 * BUYBACK / COSTS only, once per settlement), with the chain mocked. Only the
 * buyback swap and burn are faked, as the buyback job has its own tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.TOKEN_ADDRESS = '0x5555555555555555555555555555555555555555';
});

const m = vi.hoisted(() => ({
  posts: [] as Array<{ kind: string; ref: string; payload: Record<string, unknown> }>,
  fakeCalls: [] as string[],
}));

vi.mock('../../src/chain.js', () => ({
  elysium: {},
  transport: {},
  publicClient: {
    getGasPrice: vi.fn(async () => 0n),
    estimateGas: vi.fn(async () => 21_000n),
    call: vi.fn(async () => ({ data: '0x' })),
    getBalance: vi.fn(async () => {
      throw new Error('no chain in tests');
    }),
  },
  txUrl: (h: string) => `tx/${h}`,
  addressUrl: (a: string) => `address/${a}`,
}));

vi.mock('../../src/montra/pool.js', () => ({
  getPoolInfo: vi.fn(async (token: string) => ({ token, hookKnown: true, quoteIsNative: true, quoteIsCurrency0: true })),
  quoteBuy: vi.fn(async (_i: unknown, hypeIn: bigint) => ({ ok: true, amountOut: hypeIn * 1000n })),
  buildBuy: vi.fn((_i: unknown, hypeIn: bigint) => ({ to: '0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157', data: '0xb0', value: hypeIn })),
  buildBurn: vi.fn((token: string) => ({ to: token, data: '0xb1', value: 0n })),
  tokenBalance: vi.fn(async () => 0n),
  tokenTotalSupply: vi.fn(async () => 1_000_000_000n * 10n ** 18n),
  deadlineIn: vi.fn(() => 0n),
}));

vi.mock('../../src/sender.js', async (orig) => {
  const real = await orig<typeof import('../../src/sender.js')>();
  return {
    ...real,
    sendTx: vi.fn(async (req: import('../../src/sender.js').TxRequest) => {
      if (req.purpose === 'settle_transfer') return real.sendTx(req);
      m.fakeCalls.push(req.purpose);
      const out = (req.value ?? 0n) * 1000n;
      // a simulated buyback swap is a paper spend: the real sender would record it in sends too
      return { ok: true, status: 'simulated', dryRun: true, sendId: 0, quoted: out, amountOut: req.purpose === 'buyback_buy' ? out : undefined };
    }),
  };
});

vi.mock('../../src/posting/index.js', () => ({
  publish: vi.fn(async (kind: string, ref: string, payload: Record<string, unknown>) => {
    m.posts.push({ kind, ref, payload });
    return { posted: true, postIds: [m.posts.length] };
  }),
}));

import { runSettlement } from '../../src/jobs/settle.js';
import { db, useTestDb } from '../../src/db.js';
import { paperBalanceWei, takenOutWei } from '../../src/ledger.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { setPaused } from '../../src/state.js';
import { addCapital, addClosedPosition, addCollection, addOpenPosition, BUYBACK, COSTS, H, riskFixture, rows } from './helpers.js';

const W49 = new Date('2026-12-06T19:00:00Z'); // Sun 20:00 Tunis
const W50 = new Date('2026-12-13T19:00:00Z');
const W51 = new Date('2026-12-20T19:00:00Z');
const W52 = new Date('2026-12-27T19:00:00Z');
const W53 = new Date('2027-01-03T19:00:00Z');

interface Row {
  id: number;
  week: string;
  status: string;
  dry_run: number;
  wallet_value_wei: string | null;
  capital_in_wei: string | null;
  taken_out_wei: string | null;
  hwm_before_wei: string | null;
  profit_wei: string | null;
  buyback_wei: string | null;
  costs_wei: string | null;
  stays_wei: string | null;
  hwm_after_wei: string | null;
  wallet_after_wei: string | null;
  approved_by: string | null;
  reason: string;
}
const settlement = (week: string): Row => rows<Row>('select * from settlements where week = ?', week)[0]!;

beforeEach(() => {
  useTestDb();
  // big clips keep the test short; the clip logic has its own tests
  setRiskOverrideForTest(riskFixture({ buyback: { schedule: 'daily 21:00', minBalanceHype: 0.25, maxClipHype: 10, maxClipImpactPct: 2 } }));
  setHypeUsdForTest({ usd: 1, source: 'test', at: Date.now() });
  m.posts = [];
  m.fakeCalls = [];
});

describe('weekly settlement job, dry-run', () => {
  it('runs the spec weeks: $210 settles, $150 rolls, under $20 rolls, new capital is not profit, then settles again', async () => {
    // start $100, the agent's half of $100 fees = $50, a closed trade +$60 -> paper wallet $210
    addCapital('start', 100);
    addCapital('fee_in', 50);
    addClosedPosition({ cost: 100, proceeds: 160, closedAt: Math.floor(W49.getTime() / 1000) - 3600 });
    addCollection('BUYBACK', 1); // BUYBACK's own gas reserve (paper)

    // ---- week 49: profit $60 -> $36 buyback, $6 costs, $18 stays, wallet after $168
    const w49 = await runSettlement({ slot: W49 });
    expect(w49.week).toBe('2026-W49');
    expect(w49.status).toBe('done');
    expect(w49.lines.join('\n')).toMatch(/profit this week\s+60 HYPE/);
    const r49 = settlement('2026-W49');
    expect(r49).toMatchObject({
      status: 'done',
      dry_run: 1,
      wallet_value_wei: H(210).toString(),
      capital_in_wei: H(150).toString(),
      taken_out_wei: '0',
      hwm_before_wei: '0',
      profit_wei: H(60).toString(),
      buyback_wei: H(36).toString(),
      costs_wei: H(6).toString(),
      stays_wei: H(18).toString(),
      hwm_after_wei: H(60).toString(),
      wallet_after_wei: H(168).toString(),
      approved_by: 'auto: dry-run',
    });
    // the real send function simulated exactly two transfers, to COSTS and to BUYBACK
    const sends = rows<{ to_addr: string; value_wei: string; status: string; ref: string }>(
      `select to_addr, value_wei, status, ref from sends where purpose = 'settle_transfer' order by id`,
    );
    expect(sends).toEqual([
      { to_addr: COSTS.toLowerCase(), value_wei: H(6).toString(), status: 'simulated', ref: String(r49.id) },
      { to_addr: BUYBACK.toLowerCase(), value_wei: H(36).toString(), status: 'simulated', ref: String(r49.id) },
    ]);
    expect(takenOutWei(true)).toBe(H(42));
    expect(paperBalanceWei('AGENT')).toBe(H(168));
    // the buyback spent exactly the $36 share, recorded as settlement burns
    const burnt = rows<{ source: string; hype_in_wei: string }>('select source, hype_in_wei from burns');
    expect(burnt.every((b) => b.source === 'settlement')).toBe(true);
    expect(burnt.reduce((a, b) => a + BigInt(b.hype_in_wei), 0n)).toBe(H(36));
    expect(m.posts.filter((p) => p.kind === 'settlement')).toEqual([
      {
        kind: 'settlement',
        ref: '2026-W49',
        payload: expect.objectContaining({ action: 'settle', profitHype: '60', buybackHype: '36', costsHype: '6', staysHype: '18', dryRun: true, txs: [] }),
      },
    ]);
    expect(m.posts.filter((p) => p.kind === 'buyback')).toHaveLength(0); // the settlement post carries it

    // the same week again: one row per week and mode
    const again = await runSettlement({ slot: W49 });
    expect(again.reason).toMatch(/already recorded/);
    expect(rows('select * from settlements')).toHaveLength(1);

    // ---- week 50: a losing week, wallet $150 -> no buyback, HWM stays at 60
    addClosedPosition({ cost: 30, proceeds: 12, closedAt: Math.floor(W50.getTime() / 1000) - 3600 });
    expect(paperBalanceWei('AGENT')).toBe(H(150));
    const w50 = await runSettlement({ slot: W50 });
    expect(w50.status).toBe('rolled');
    expect(settlement('2026-W50')).toMatchObject({ profit_wei: H(-18).toString(), buyback_wei: '0', hwm_after_wei: H(60).toString() });
    expect(takenOutWei(true)).toBe(H(42));

    // ---- week 51: back up +35 -> 17 above the HWM, under the $20 minimum: rolls
    addClosedPosition({ cost: 10, proceeds: 45, closedAt: Math.floor(W51.getTime() / 1000) - 3600 });
    const w51 = await runSettlement({ slot: W51 });
    expect(w51.status).toBe('rolled');
    expect(settlement('2026-W51').profit_wei).toBe(H(17).toString());

    // ---- week 52: $20 of new fees (capital) and +5 of trading -> 22 above the HWM: settles
    addCapital('fee_in', 20);
    addClosedPosition({ cost: 10, proceeds: 15, closedAt: Math.floor(W52.getTime() / 1000) - 3600 });
    expect(paperBalanceWei('AGENT')).toBe(H(210));
    const w52 = await runSettlement({ slot: W52 });
    expect(w52.status).toBe('done');
    expect(settlement('2026-W52')).toMatchObject({
      capital_in_wei: H(170).toString(),
      taken_out_wei: H(42).toString(),
      hwm_before_wei: H(60).toString(),
      profit_wei: H(22).toString(),
      buyback_wei: H('13.2').toString(),
      costs_wei: H('2.2').toString(),
      stays_wei: H('6.6').toString(),
      hwm_after_wei: H(82).toString(),
    });

    // ---- week 53: an open position no longer blocks the week. It counts at 0: its $5 cost
    // left the wallet, so profit to date is 77, 5 under the HWM: a losing week, it rolls.
    addOpenPosition(5);
    const w53 = await runSettlement({ slot: W53 });
    expect(w53.status).toBe('rolled');
    expect(w53.reason).toMatch(/1 open or parked position counted at 0/);
    expect(w53.lines.join('\n')).toMatch(/open positions\s+1 \(open and parked, counted at 0/);
    expect(settlement('2026-W53')).toMatchObject({ status: 'rolled', profit_wei: H(-5).toString(), buyback_wei: '0', hwm_after_wei: H(82).toString() });
    expect(m.posts.filter((p) => p.kind === 'settlement').map((p) => p.payload.action)).toEqual(['settle', 'roll', 'roll', 'settle', 'roll']);
  });

  it('a week with an open position settles, the HWM moves, and the later 3x sale counts once', async () => {
    addCapital('start', 100);
    addCollection('BUYBACK', 1);
    addClosedPosition({ cost: 10, proceeds: 70, closedAt: Math.floor(W49.getTime() / 1000) - 7200 }); // +60
    const held = addOpenPosition(25); // still open at the settlement: counted at 0
    expect(paperBalanceWei('AGENT')).toBe(H(135));

    // ---- week 49: profit to date 135 - 100 = 35, settles with the position open
    const w49 = await runSettlement({ slot: W49 });
    expect(w49.status).toBe('done');
    expect(settlement('2026-W49')).toMatchObject({
      status: 'done',
      wallet_value_wei: H(135).toString(),
      profit_wei: H(35).toString(),
      buyback_wei: H(21).toString(),
      costs_wei: H('3.5').toString(),
      stays_wei: H('10.5').toString(),
      hwm_after_wei: H(35).toString(),
      wallet_after_wei: H('110.5').toString(),
    });
    expect(takenOutWei(true)).toBe(H('24.5'));

    // the position is parked, then reaches 3x: sells cost x 1.1 = 27.5 and closes with a moonbag
    db().prepare(`update positions set status = 'parked', parked_at = ? where id = ?`).run(Math.floor(W49.getTime() / 1000), held);
    db()
      .prepare(`insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, status) values (?, ?, 'sell', ?, 1, '900', ?, 'simulated')`)
      .run(held, '0x8888888888888888888888888888888888888888', Math.floor(W50.getTime() / 1000) - 3600, H('27.5').toString());
    db()
      .prepare(`update positions set status = 'closed', closed_at = ?, tokens_left = '100', proceeds_wei = ? where id = ?`)
      .run(Math.floor(W50.getTime() / 1000) - 3600, H('27.5').toString(), held);
    expect(paperBalanceWei('AGENT')).toBe(H(138));

    // ---- week 50: the sale's proceeds are new wallet value: 27.5 above the HWM of 35
    const w50 = await runSettlement({ slot: W50 });
    expect(w50.status).toBe('done');
    expect(settlement('2026-W50')).toMatchObject({
      wallet_value_wei: H(138).toString(),
      taken_out_wei: H('24.5').toString(),
      hwm_before_wei: H(35).toString(),
      profit_wei: H('27.5').toString(),
      buyback_wei: H('16.5').toString(),
      hwm_after_wei: H('62.5').toString(),
    });

    // ---- week 51: nothing new: the same sale is never counted again
    const w51 = await runSettlement({ slot: W51 });
    expect(w51.status).toBe('rolled');
    expect(settlement('2026-W51')).toMatchObject({ profit_wei: '0', buyback_wei: '0', hwm_after_wei: H('62.5').toString() });
    expect(takenOutWei(true)).toBe(H('24.5') + H('16.5') + H('2.75'));
  });

  it('skips with no capital recorded, so the wallet is never counted as profit', async () => {
    addClosedPosition({ cost: 1, proceeds: 100 });
    const r = await runSettlement({ slot: W49 });
    expect(r.status).toBe('skipped');
    expect(r.reason).toMatch(/no capital recorded/);
    expect(rows(`select * from sends where purpose = 'settle_transfer'`)).toHaveLength(0);
    // a setup problem goes to the owner, not to the public channel
    expect(m.posts.map((p) => p.kind)).toEqual(['alert']);
    expect(m.posts[0]!.payload.message).toMatch(/Settlement 2026-W49 \(#\d+\) skipped: no capital recorded/);
  });

  it('skips while PAUSED, and --force re-runs the skipped week', async () => {
    addCapital('start', 100);
    addClosedPosition({ cost: 100, proceeds: 130 });
    addCollection('BUYBACK', 1);
    setPaused(true, 'test');
    const paused = await runSettlement({ slot: W49 });
    expect(paused.status).toBe('skipped');
    expect(paused.reason).toMatch(/PAUSED/);
    expect(m.posts.map((p) => p.kind)).toEqual(['alert']); // PAUSED: no new public post
    setPaused(false, 'test');
    const forced = await runSettlement({ slot: W49, force: true });
    expect(forced.status).toBe('done');
    expect(rows('select * from settlements')).toHaveLength(1);
    expect(settlement('2026-W49')).toMatchObject({ status: 'done', profit_wei: H(30).toString(), buyback_wei: H(18).toString() });
  });

  it('treats an unknown HYPE price as unknown: no settlement, the profit rolls on', async () => {
    addCapital('start', 100);
    addClosedPosition({ cost: 100, proceeds: 160 });
    setHypeUsdForTest(null);
    const r = await runSettlement({ slot: W49 });
    expect(r.status).toBe('skipped');
    expect(r.reason).toMatch(/price unknown/);
    expect(settlement('2026-W49')).toMatchObject({ profit_wei: H(60).toString(), buyback_wei: null, hwm_after_wei: '0' });
  });
});
