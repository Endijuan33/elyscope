import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SPLITTER_ADDRESS = '0x6666666666666666666666666666666666666666';
});

const m = vi.hoisted(() => ({
  owed: {} as Record<string, bigint>,
  preview: 0n as bigint | Error,
  recipients: ['0x2222222222222222222222222222222222222222', '0x1111111111111111111111111111111111111111'],
  shares: [5000, 5000],
  killed: false,
  live: false,
  calls: [] as Array<{ role: string; purpose: string; to: string; data?: string }>,
  outcome: null as null | ((req: { role: string; purpose: string }) => unknown),
}));

vi.mock('../../src/chain.js', () => ({
  elysium: {},
  transport: {},
  publicClient: {
    simulateContract: vi.fn(async () => {
      if (m.preview instanceof Error) throw m.preview;
      return { result: m.preview };
    }),
    getTransactionReceipt: vi.fn(async () => {
      throw new Error('no network in tests');
    }),
  },
  txUrl: (h: string) => `tx/${h}`,
  addressUrl: (a: string) => `address/${a}`,
}));

vi.mock('../../src/montra/splitter.js', () => ({
  readSplitter: vi.fn(async (address: string) => ({
    address,
    recipients: m.recipients,
    shares: m.shares,
    token: '0x5555555555555555555555555555555555555555',
    quote: '0x0000000000000000000000000000000000000000',
    poolId: '0x01',
    feeSource: '0x02',
    totalOwed: 0n,
    owed: Object.fromEntries(Object.entries(m.owed).map(([k, v]) => [k.toLowerCase(), v])),
  })),
  owedTo: vi.fn(async (_s: string, who: string) => m.owed[who.toLowerCase()] ?? 0n),
  buildDistribute: vi.fn((s: string) => ({ to: s, data: '0xd1', value: 0n })),
  buildCollect: vi.fn((s: string, to: string, amount: bigint) => ({ to: s, data: `0xc0:${to}:${amount}`, value: 0n })),
  parseCollected: vi.fn(() => null),
}));

vi.mock('../../src/sender.js', () => ({
  liveAllowedNow: () => m.live,
  sendTx: vi.fn(async (req: { role: string; purpose: string; to: string; data?: string }) => {
    m.calls.push(req);
    if (m.outcome) return m.outcome(req);
    return { ok: true, status: 'simulated', dryRun: true, sendId: 0 };
  }),
}));

vi.mock('../../src/state.js', async (orig) => ({
  ...(await orig<typeof import('../../src/state.js')>()),
  isKilled: () => m.killed,
}));

import { runFees } from '../../src/jobs/fees.js';
import { publicClient } from '../../src/chain.js';
import { db, useTestDb } from '../../src/db.js';
import { paperBalanceWei, capitalInWei } from '../../src/ledger.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { parseCollected } from '../../src/montra/splitter.js';
import { AGENT, BUYBACK, H, riskFixture, rows } from './helpers.js';

beforeEach(() => {
  useTestDb();
  setRiskOverrideForTest(riskFixture());
  setHypeUsdForTest({ usd: 1, source: 'test', at: Date.now() });
  m.owed = {};
  m.preview = 0n;
  m.recipients = [BUYBACK, AGENT];
  m.shares = [5000, 5000];
  m.killed = false;
  m.live = false;
  m.calls = [];
  m.outcome = null;
});

describe('fee collection, dry-run', () => {
  it('distributes, then each wallet collects its own half; the AGENT half is capital', async () => {
    m.preview = H(10); // distribute() would pull 10 HYPE
    const r = await runFees();
    expect(r.status).toBe('done');
    expect(r.dryRun).toBe(true);
    expect(m.calls.map((c) => `${c.role}:${c.purpose}`)).toEqual(['AGENT:fee_distribute', 'BUYBACK:fee_collect', 'AGENT:fee_collect']);
    // each collects for itself, exactly its share
    expect(m.calls[1]!.data).toBe(`0xc0:${BUYBACK}:${H(5)}`);
    expect(m.calls[2]!.data).toBe(`0xc0:${AGENT}:${H(5)}`);

    const cols = rows<{ role: string; amount_wei: string; status: string; dry_run: number }>('select role, amount_wei, status, dry_run from collections order by id');
    expect(cols).toEqual([
      { role: 'BUYBACK', amount_wei: H(5).toString(), status: 'simulated', dry_run: 1 },
      { role: 'AGENT', amount_wei: H(5).toString(), status: 'simulated', dry_run: 1 },
    ]);
    const cap = rows<{ type: string; amount_wei: string; dry_run: number; usd_per_hype: number }>('select type, amount_wei, dry_run, usd_per_hype from capital_events');
    expect(cap).toEqual([{ type: 'fee_in', amount_wei: H(5).toString(), dry_run: 1, usd_per_hype: 1 }]);
    expect(capitalInWei(true)).toBe(H(5));
    expect(paperBalanceWei('BUYBACK')).toBe(H(5));
  });

  it('a second dry run does not count the same fees again', async () => {
    m.preview = H(10);
    await runFees();
    m.calls = [];
    const again = await runFees(); // nothing changed on chain
    expect(again.collections.map((c) => [c.role, c.status, c.amount])).toEqual([
      ['BUYBACK', 'skipped', 0n],
      ['AGENT', 'skipped', 0n],
    ]);
    expect(m.calls.map((c) => c.purpose)).toEqual(['fee_distribute']);
    expect(rows('select * from collections')).toHaveLength(2);
    expect(rows('select * from capital_events')).toHaveLength(1);

    m.preview = H(14); // 4 HYPE more arrived in the pool's claim
    await runFees();
    const amounts = rows<{ role: string; amount_wei: string }>('select role, amount_wei from collections order by id').map((c) => [c.role, c.amount_wei]);
    expect(amounts.slice(2)).toEqual([
      ['BUYBACK', H(2).toString()],
      ['AGENT', H(2).toString()],
    ]);
    expect(capitalInWei(true)).toBe(H(7));
  });

  it('counts fees already owed on the splitter (someone else called distribute)', async () => {
    m.owed = { [AGENT]: H(3), [BUYBACK]: H(3) };
    m.preview = 0n; // nothing left to pull: distribute is skipped
    const r = await runFees();
    expect(r.distribute?.status).toBe('skipped');
    expect(m.calls.map((c) => c.purpose)).toEqual(['fee_collect', 'fee_collect']);
    expect(capitalInWei(true)).toBe(H(3));
  });

  it('nothing owed and nothing to pull: no transaction at all', async () => {
    const r = await runFees();
    expect(r.status).toBe('done');
    expect(m.calls).toHaveLength(0);
    expect(rows('select * from collections')).toHaveLength(0);
  });

  it('a dry-run refusal is a warning, not a failure', async () => {
    m.preview = H(2);
    m.outcome = (req) =>
      req.role === 'BUYBACK'
        ? { ok: false, status: 'refused', dryRun: true, sendId: 0, reason: 'balance 0 HYPE minus value and gas would fall under the 0.1 HYPE reserve' }
        : { ok: true, status: 'simulated', dryRun: true, sendId: 0 };
    const r = await runFees();
    expect(r.status).toBe('done');
    expect(r.warnings.join(' ')).toMatch(/BUYBACK collect refused/);
    expect(rows<{ role: string }>('select role from collections').map((c) => c.role)).toEqual(['AGENT']);
  });

  it('refuses a splitter that does not pay [BUYBACK, AGENT] 5000 / 5000', async () => {
    m.recipients = [AGENT, BUYBACK];
    const r = await runFees();
    expect(r.status).toBe('failed');
    expect(r.reason).toMatch(/recipients/);
    expect(m.calls).toHaveLength(0);

    m.recipients = [BUYBACK, AGENT];
    m.shares = [6000, 4000];
    const r2 = await runFees();
    expect(r2.status).toBe('failed');
    expect(r2.reason).toMatch(/shares/);
  });

  it('skips under KILL and without a test splitter', async () => {
    m.killed = true;
    expect((await runFees()).reason).toMatch(/KILL/);
    m.killed = false;
    expect((await runFees({ test: true })).reason).toMatch(/TEST_SPLITTER_ADDRESS/);
    expect(m.calls).toHaveLength(0);
  });
});

describe('fee collection, live (sendTx mocked)', () => {
  it('collects exactly owed(), records the Collected amount and the AGENT deposit as capital with its tx', async () => {
    m.live = true;
    m.preview = H(8);
    let n = 0;
    m.outcome = () => ({ ok: true, status: 'confirmed', dryRun: false, sendId: 0, txHash: `0x${String(++n).padStart(64, '0')}`, logs: [] });
    m.owed = { [AGENT]: H(4), [BUYBACK]: H(4) };
    vi.mocked(parseCollected).mockReturnValue(H(4));
    const r = await runFees({ retryDelayMs: 0 });
    expect(r.status).toBe('done');
    const cols = rows<{ role: string; amount_wei: string; status: string; dry_run: number; collect_tx: string; distribute_tx: string }>(
      'select role, amount_wei, status, dry_run, collect_tx, distribute_tx from collections order by id',
    );
    expect(cols.map((c) => [c.role, c.amount_wei, c.status, c.dry_run])).toEqual([
      ['BUYBACK', H(4).toString(), 'done', 0],
      ['AGENT', H(4).toString(), 'done', 0],
    ]);
    expect(cols[0]!.distribute_tx).toBe(`0x${'1'.padStart(64, '0')}`);
    const cap = rows<{ type: string; amount_wei: string; dry_run: number; tx_hash: string }>('select type, amount_wei, dry_run, tx_hash from capital_events');
    expect(cap).toEqual([{ type: 'fee_in', amount_wei: H(4).toString(), dry_run: 0, tx_hash: cols[1]!.collect_tx }]);
    vi.mocked(parseCollected).mockReturnValue(null);
  });

  it('a live refusal fails the run (the service retries and alerts)', async () => {
    m.live = true;
    m.owed = { [AGENT]: H(1), [BUYBACK]: H(1) };
    m.outcome = (req) =>
      req.role === 'AGENT' && req.purpose === 'fee_collect'
        ? { ok: false, status: 'refused', dryRun: false, sendId: 0, reason: 'wallet balance unknown' }
        : { ok: true, status: 'confirmed', dryRun: false, sendId: 0, txHash: `0x${'a'.repeat(64)}`, logs: [] };
    const r = await runFees({ retryDelayMs: 0 });
    expect(r.status).toBe('failed');
    expect(rows<{ role: string }>('select role from collections').map((c) => c.role)).toEqual(['BUYBACK']);
    expect(rows('select * from capital_events')).toHaveLength(0);
  });

  it('M2: a collect that sendTx gave up on and reconcilePending later flipped to confirmed still gets its fee_in capital row', async () => {
    m.live = true;
    const db = (await import('../../src/db.js')).db;
    const { publicClient } = await import('../../src/chain.js');
    const hashConfirmed = `0x${'c1'.repeat(32)}`;
    const hashSent = `0x${'c2'.repeat(32)}`;
    const hashDone = `0x${'c3'.repeat(32)}`;
    const ins = db().prepare(
      `insert into sends (at, role, purpose, to_addr, value_wei, dry_run, status, tx_hash, ref) values (?, 'AGENT', 'fee_collect', ?, '0', 0, ?, ?, ?)`,
    );
    const splitter = '0x6666666666666666666666666666666666666666';
    ins.run(1, splitter, 'confirmed', hashConfirmed, splitter); // flipped by reconcilePending: was skipped before the fix
    ins.run(2, splitter, 'sent', hashSent, splitter);
    ins.run(3, splitter, 'confirmed', hashDone, splitter); // already recorded by the normal path
    db().prepare(`insert into collections (at, role, amount_wei, collect_tx, dry_run, status) values (3, 'AGENT', '7', ?, 0, 'done')`).run(hashDone);
    vi.mocked(publicClient.getTransactionReceipt).mockImplementation((async ({ hash }: { hash: string }) => {
      if (hash === hashSent) throw new Error('not mined yet');
      return { status: 'success', logs: [] };
    }) as never);
    vi.mocked(parseCollected).mockReturnValue(H(2));
    const r = await runFees({ retryDelayMs: 0 });
    expect(r.lines.join(' ')).toMatch(/reconciled AGENT collect/);
    const cols = rows<{ collect_tx: string; amount_wei: string }>('select collect_tx, amount_wei from collections order by id');
    expect(cols.map((c) => c.collect_tx)).toEqual([hashDone, hashConfirmed]);
    const cap = rows<{ type: string; amount_wei: string; tx_hash: string }>(`select type, amount_wei, tx_hash from capital_events`);
    expect(cap).toEqual([{ type: 'fee_in', amount_wei: H(2).toString(), tx_hash: hashConfirmed }]);
    // A second run does not count it twice.
    await runFees({ retryDelayMs: 0 });
    expect(rows('select * from capital_events')).toHaveLength(1);
    vi.mocked(parseCollected).mockReturnValue(null);
    vi.mocked(publicClient.getTransactionReceipt).mockReset();
  });
});

describe('fee collection: the collections row and the capital event are written together', () => {
  const TX = `0x${'ab'.repeat(32)}` as const;

  it('a failure while recording leaves no half-recorded collection, and the next run records it from the receipt', async () => {
    m.live = true;
    m.owed = { [AGENT]: H(4) };
    m.outcome = (req) => {
      if (req.purpose !== 'fee_collect') return { ok: true, status: 'confirmed', dryRun: false, sendId: 0, logs: [] };
      db()
        .prepare(`insert into sends (at, role, purpose, to_addr, value_wei, dry_run, status, tx_hash) values (?, ?, 'fee_collect', ?, '0', 0, 'confirmed', ?)`)
        .run(Math.floor(Date.now() / 1000), req.role, '0x6666666666666666666666666666666666666666', TX);
      return { ok: true, status: 'confirmed', dryRun: false, sendId: 0, txHash: TX, logs: [] };
    };
    // The database refuses the capital event (a full disk, a lock that never clears).
    db().exec(`create trigger no_capital before insert on capital_events begin select raise(abort, 'disk full'); end`);
    const first = await runFees({ retryDelayMs: 0 });
    expect(first.status).toBe('failed');
    expect(rows('select * from capital_events')).toHaveLength(0);
    // No collections row either: a row without its capital event would never be repaired,
    // and the fee would be counted as profit by the next settlement.
    expect(rows(`select * from collections where role = 'AGENT'`)).toHaveLength(0);

    // The next run finds the confirmed collect without a collections row and records both.
    db().exec('drop trigger no_capital');
    m.owed = {};
    m.outcome = null;
    vi.mocked(publicClient.getTransactionReceipt).mockResolvedValueOnce({ status: 'success', logs: [] } as never);
    vi.mocked(parseCollected).mockReturnValueOnce(H(4));
    await runFees({ retryDelayMs: 0 });
    expect(rows<{ role: string; amount_wei: string; collect_tx: string; status: string }>('select role, amount_wei, collect_tx, status from collections')).toEqual([
      { role: 'AGENT', amount_wei: H(4).toString(), collect_tx: TX, status: 'done' },
    ]);
    expect(rows<{ type: string; amount_wei: string; tx_hash: string }>('select type, amount_wei, tx_hash from capital_events')).toEqual([
      { type: 'fee_in', amount_wei: H(4).toString(), tx_hash: TX },
    ]);
    expect(capitalInWei(false)).toBe(H(4));
  });
});
