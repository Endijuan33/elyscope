/**
 * The live settlement path with every chain call mocked: the first two live
 * settlements wait for the owner's /approve, the third runs on its own;
 * transfers are made once each, retried, and given up only when nothing moved.
 * No real transaction can happen here: sendTx is a fake that writes the sends
 * ledger the way the real one does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.TOKEN_ADDRESS = '0x5555555555555555555555555555555555555555';
});

const m = vi.hoisted(() => ({
  balances: {} as Record<string, bigint>,
  supply: 1_000_000_000n * 10n ** 18n,
  posts: [] as Array<{ kind: string; ref: string; payload: Record<string, unknown> }>,
  refuse: null as null | ((req: { purpose: string; to: string }) => string | null),
  n: 0,
}));

vi.mock('../../src/jobs/util.js', async (orig) => ({
  ...(await orig<typeof import('../../src/jobs/util.js')>()),
  configuredLive: () => true,
}));

vi.mock('../../src/chain.js', () => ({
  elysium: {},
  transport: {},
  publicClient: {
    getGasPrice: vi.fn(async () => 0n),
    getBalance: vi.fn(async ({ address }: { address: string }) => m.balances[address.toLowerCase()] ?? 0n),
  },
  txUrl: (h: string) => `tx/${h}`,
  addressUrl: (a: string) => `address/${a}`,
}));

vi.mock('../../src/montra/pool.js', () => ({
  getPoolInfo: vi.fn(async (token: string) => ({ token, hookKnown: true, quoteIsNative: true, quoteIsCurrency0: true })),
  quoteBuy: vi.fn(async (_i: unknown, hypeIn: bigint) => ({ ok: true, amountOut: hypeIn * 1000n })),
  buildBuy: vi.fn((_i: unknown, hypeIn: bigint) => ({ to: '0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157', data: '0xb0', value: hypeIn })),
  buildBurn: vi.fn((token: string, amount: bigint) => ({ to: token, data: `0xb1:${amount}`, value: 0n })),
  tokenBalance: vi.fn(async () => 0n),
  tokenTotalSupply: vi.fn(async () => m.supply),
  deadlineIn: vi.fn(() => 0n),
}));

vi.mock('../../src/sender.js', async () => {
  const { recordSend } = await import('./helpers.js');
  return {
    liveAllowedNow: () => true,
    sendTx: vi.fn(async (req: import('../../src/sender.js').TxRequest) => {
      const reason = m.refuse?.(req) ?? null;
      if (reason) {
        recordSend(req, 'refused', false, null);
        return { ok: false, status: 'refused', dryRun: false, sendId: 0, reason };
      }
      const txHash = `0x${(++m.n).toString(16).padStart(64, '0')}` as `0x${string}`;
      const from = req.role === 'AGENT' ? '0x1111111111111111111111111111111111111111' : '0x2222222222222222222222222222222222222222';
      const value = req.value ?? 0n;
      m.balances[from] = (m.balances[from] ?? 0n) - value;
      if (req.purpose === 'settle_transfer') m.balances[req.to.toLowerCase()] = (m.balances[req.to.toLowerCase()] ?? 0n) + value;
      if (req.purpose === 'burn') m.supply -= BigInt((req.data ?? '0x:0').split(':')[1]!);
      recordSend(req, 'confirmed', false, txHash);
      return {
        ok: true,
        status: 'confirmed',
        dryRun: false,
        sendId: 0,
        txHash,
        logs: [],
        amountOut: req.purpose === 'buyback_buy' ? value * 1000n : undefined,
      };
    }),
  };
});

vi.mock('../../src/posting/index.js', () => ({
  publish: vi.fn(async (kind: string, ref: string, payload: Record<string, unknown>) => {
    m.posts.push({ kind, ref, payload });
    return { posted: true, postIds: [m.posts.length] };
  }),
}));

import { executeSettlement, resumeApprovedSettlements, runSettlement } from '../../src/jobs/settle.js';
import { db, kvSet, useTestDb } from '../../src/db.js';
import { takenOutWei } from '../../src/ledger.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { addCapital, AGENT, BUYBACK, COSTS, H, riskFixture, rows } from './helpers.js';

const slot = (iso: string): Date => new Date(iso);
const approve = (id: number): void => {
  // what the Telegram /approve command does
  db().prepare(`update settlements set status = 'approved', approved_by = 'telegram:owner' where id = ? and status = 'pending_approval'`).run(id);
};
const status = (id: number): string => (rows<{ status: string }>('select status from settlements where id = ?', id)[0]!).status;

beforeEach(() => {
  useTestDb();
  setRiskOverrideForTest(riskFixture({ buyback: { schedule: 'daily 21:00', minBalanceHype: 0.25, maxClipHype: 10, maxClipImpactPct: 2 } }));
  setHypeUsdForTest({ usd: 1, source: 'test', at: Date.now() });
  m.balances = { [AGENT.toLowerCase()]: H(210), [BUYBACK.toLowerCase()]: H(1) };
  m.supply = 1_000_000_000n * 10n ** 18n;
  m.posts = [];
  m.refuse = null;
  addCapital('start', 100, false);
  addCapital('fee_in', 50, false);
});

describe('live settlement approvals', () => {
  it('the first two wait for /approve, the third runs on its own', async () => {
    // ---- week 49: pending, nothing moves until approved
    const w49 = await runSettlement({ slot: slot('2026-12-06T19:00:00Z') });
    expect(w49.status).toBe('pending_approval');
    expect(w49.dryRun).toBe(false);
    expect(rows('select * from sends')).toHaveLength(0);
    const ask = m.posts.find((p) => p.kind === 'alert')!;
    expect(ask.payload.message).toMatch(/waits for your approval \(1 of the first 2\).*\/approve/);
    expect(String(ask.payload.message)).not.toMatch(/[\u2013\u2014]/);

    // the next week cannot settle while this one waits
    const blocked = await runSettlement({ slot: slot('2026-12-13T19:00:00Z') });
    expect(blocked.status).toBe('skipped');
    expect(blocked.reason).toMatch(/2026-W49 .* is still pending_approval: one settlement at a time/);
    db().prepare(`delete from settlements where week = '2026-W50'`).run(); // let week 50 run again below

    expect(await resumeApprovedSettlements()).toEqual([]);
    approve(w49.id!);
    const [done49] = await resumeApprovedSettlements();
    expect(done49!.status).toBe('done');
    expect(status(w49.id!)).toBe('done');
    const transfers = rows<{ to_addr: string; value_wei: string; tx_hash: string }>(
      `select to_addr, value_wei, tx_hash from sends where purpose = 'settle_transfer' order by id`,
    );
    expect(transfers.map((t) => [t.to_addr, t.value_wei])).toEqual([
      [COSTS.toLowerCase(), H(6).toString()],
      [BUYBACK.toLowerCase(), H(36).toString()],
    ]);
    expect(takenOutWei(false)).toBe(H(42));
    expect(m.balances[AGENT.toLowerCase()]).toBe(H(168));
    const post49 = m.posts.find((p) => p.kind === 'settlement' && p.ref === '2026-W49')!;
    expect(post49.payload).toMatchObject({ action: 'settle', buybackHype: '36', costsHype: '6', staysHype: '18', dryRun: false });
    const txs = post49.payload.txs as string[];
    expect(txs.slice(0, 2)).toEqual(transfers.map((t) => t.tx_hash));
    expect(txs.length).toBeGreaterThanOrEqual(4); // + at least one swap and one burn
    const burns = rows<{ source: string; status: string; dry_run: number }>('select source, status, dry_run from burns');
    expect(burns.length).toBeGreaterThan(0);
    expect(burns.every((b) => b.source === 'settlement' && b.status === 'done' && b.dry_run === 0)).toBe(true);

    // ---- week 50: profit 32 above the HWM of 60 -> second approval
    m.balances[AGENT.toLowerCase()] = H(200);
    const w50 = await runSettlement({ slot: slot('2026-12-13T19:00:00Z') });
    expect(w50.status).toBe('pending_approval');
    expect(w50.math!.profit).toBe(H(32));
    approve(w50.id!);
    expect((await executeSettlement(w50.id!)).status).toBe('done');

    // ---- week 51: approvals no longer required
    m.balances[AGENT.toLowerCase()] = m.balances[AGENT.toLowerCase()]! + H(25);
    const w51 = await runSettlement({ slot: slot('2026-12-20T19:00:00Z') });
    expect(w51.status).toBe('done');
    expect(rows<{ approved_by: string }>('select approved_by from settlements where id = ?', w51.id)[0]!.approved_by).toMatch(/^auto: 2 live settlements done/);
  });

  it('a refused transfer keeps the settlement approved; a retry sends only what is missing', async () => {
    const r = await runSettlement({ slot: slot('2026-12-06T19:00:00Z') });
    approve(r.id!);
    m.refuse = (req) => (req.purpose === 'settle_transfer' && req.to.toLowerCase() === BUYBACK.toLowerCase() ? 'gas estimate failed' : null);
    const first = await executeSettlement(r.id!);
    expect(first.status).toBe('approved');
    expect(first.reason).toMatch(/buyback transfer of 36 HYPE refused: gas estimate failed/);
    expect(m.posts.some((p) => p.kind === 'alert' && /stays approved and is retried/.test(String(p.payload.message)))).toBe(true);

    m.refuse = null;
    const second = await executeSettlement(r.id!);
    expect(second.status).toBe('done');
    const made = rows<{ to_addr: string; status: string }>(`select to_addr, status from sends where purpose = 'settle_transfer' and status = 'confirmed'`);
    expect(made.map((s) => s.to_addr)).toEqual([COSTS.toLowerCase(), BUYBACK.toLowerCase()]); // costs sent once
  });

  it('gives up after repeated failures only when nothing moved; the profit rolls on', async () => {
    const r = await runSettlement({ slot: slot('2026-12-06T19:00:00Z') });
    approve(r.id!);
    m.refuse = (req) => (req.purpose === 'settle_transfer' ? 'wallet balance unknown' : null);
    kvSet(`settle:attempts:${r.id}`, '5');
    const res = await executeSettlement(r.id!);
    expect(res.status).toBe('failed');
    expect(status(r.id!)).toBe('failed');
    // the next week settles the same profit (HWM unchanged)
    m.refuse = null;
    const next = await runSettlement({ slot: slot('2026-12-13T19:00:00Z') });
    expect(next.math!.profit).toBe(H(60));
    expect(next.status).toBe('pending_approval'); // still one of the first two
  });

  it('the resume loop waits 10 minutes between attempts', async () => {
    const r = await runSettlement({ slot: slot('2026-12-06T19:00:00Z') });
    approve(r.id!);
    m.refuse = () => 'nope';
    await resumeApprovedSettlements();
    m.refuse = null;
    expect(await resumeApprovedSettlements()).toEqual([]); // throttled
    expect(status(r.id!)).toBe('approved');
  });
});
