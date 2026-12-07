import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.TOKEN_ADDRESS = '0x5555555555555555555555555555555555555555';
});

const m = vi.hoisted(() => ({
  live: false,
  killed: false,
  gasPrice: 0n,
  rate: 1000n, // tokens per HYPE
  impactAbove: null as bigint | null, // quotes for amounts above this get 5% worse
  supply: 1_000_000_000n * 10n ** 18n,
  supplyDrops: true,
  held: 0n,
  calls: [] as Array<{ role: string; purpose: string; value?: bigint; data?: string }>,
  burnAmounts: [] as bigint[],
  posts: [] as Array<{ kind: string; ref: string; payload: Record<string, unknown> }>,
  refuseBurn: false,
  chainBalance: 0n,
  quoteCalls: 0,
  quoteThrowsAfter: null as number | null, // quoteBuy throws (RPC failure) after this many calls
  poolThrows: false,
}));

vi.mock('../../src/chain.js', () => ({
  elysium: {},
  transport: {},
  publicClient: { getGasPrice: vi.fn(async () => m.gasPrice) },
  txUrl: (h: string) => `tx/${h}`,
  addressUrl: (a: string) => `address/${a}`,
}));

vi.mock('../../src/montra/pool.js', () => ({
  getPoolInfo: vi.fn(async (token: string) => {
    if (m.poolThrows) throw new Error('HTTP request failed: 503');
    return { token, hookKnown: true, quoteIsNative: true, quoteIsCurrency0: true };
  }),
  quoteBuy: vi.fn(async (_info: unknown, hypeIn: bigint) => {
    m.quoteCalls += 1;
    if (m.quoteThrowsAfter !== null && m.quoteCalls > m.quoteThrowsAfter) throw new Error('HTTP request failed: 429 rate limited');
    let out = hypeIn * m.rate;
    if (m.impactAbove !== null && hypeIn > m.impactAbove) out = (out * 95n) / 100n;
    return { ok: true, amountOut: out };
  }),
  buildBuy: vi.fn((_info: unknown, hypeIn: bigint, minOut: bigint) => ({
    to: '0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157',
    data: `0xbuy:${minOut}`,
    value: hypeIn,
  })),
  buildBurn: vi.fn((token: string, amount: bigint) => {
    m.burnAmounts.push(amount);
    return { to: token, data: `0xburn:${amount}`, value: 0n };
  }),
  tokenBalance: vi.fn(async () => m.held),
  tokenTotalSupply: vi.fn(async () => m.supply),
  deadlineIn: vi.fn(() => 0n),
}));

let hashN = 0;
const hash = (): string => `0x${(++hashN).toString(16).padStart(64, '0')}`;

vi.mock('../../src/sender.js', () => ({
  liveAllowedNow: () => m.live,
  sendTx: vi.fn(async (req: { role: string; purpose: string; value?: bigint; data?: string }) => {
    m.calls.push(req);
    if (req.purpose === 'burn' && m.refuseBurn) return { ok: false, status: 'refused', dryRun: !m.live, sendId: 0, reason: 'test refusal' };
    if (req.purpose === 'buyback_buy') {
      const out = (req.value ?? 0n) * m.rate;
      return m.live
        ? { ok: true, status: 'confirmed', dryRun: false, sendId: 0, txHash: hash(), quoted: out, amountOut: out }
        : { ok: true, status: 'simulated', dryRun: true, sendId: 0, quoted: out, amountOut: out };
    }
    if (req.purpose === 'burn') {
      const amount = BigInt(req.data!.split(':')[1]!);
      if (m.live && m.supplyDrops) m.supply -= amount;
      return m.live ? { ok: true, status: 'confirmed', dryRun: false, sendId: 0, txHash: hash() } : { ok: true, status: 'simulated', dryRun: true, sendId: 0 };
    }
    return { ok: false, status: 'refused', dryRun: true, sendId: 0, reason: 'unexpected purpose in test' };
  }),
}));

vi.mock('../../src/state.js', async (orig) => ({
  ...(await orig<typeof import('../../src/state.js')>()),
  isKilled: () => m.killed,
}));

vi.mock('../../src/ledger.js', async (orig) => {
  const real = await orig<typeof import('../../src/ledger.js')>();
  // Live balances come from the chain: the test gives BUYBACK one. Dry-run keeps the real paper ledger.
  return { ...real, walletBalanceWei: vi.fn(async (role: 'BUYBACK', dryRun: boolean) => (dryRun ? real.walletBalanceWei(role, dryRun) : m.chainBalance)) };
});

vi.mock('../../src/posting/index.js', () => ({
  publish: vi.fn(async (kind: string, ref: string, payload: Record<string, unknown>) => {
    m.posts.push({ kind, ref, payload });
    return { posted: true, postIds: [m.posts.length] };
  }),
}));

import { planClips, runBuyback, simulateBuyback, PER_CLIP_GAS } from '../../src/jobs/buyback.js';
import { db, useTestDb } from '../../src/db.js';
import { paperBalanceWei } from '../../src/ledger.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { setPaused } from '../../src/state.js';
import { addCollection, H, riskFixture, rows } from './helpers.js';

const E18 = 10n ** 18n;

beforeEach(() => {
  useTestDb();
  setRiskOverrideForTest(riskFixture());
  Object.assign(m, {
    live: false,
    killed: false,
    gasPrice: 0n,
    rate: 1000n,
    impactAbove: null,
    supply: 1_000_000_000n * E18,
    supplyDrops: true,
    held: 0n,
    calls: [],
    burnAmounts: [],
    posts: [],
    refuseBurn: false,
    chainBalance: 0n,
    quoteCalls: 0,
    quoteThrowsAfter: null,
    poolThrows: false,
  });
});

describe('planClips', () => {
  it('splits into equal clips of at most the max that add up exactly', () => {
    expect(planClips(H(1), H('0.5'))).toEqual([H('0.5'), H('0.5')]);
    expect(planClips(H('0.3'), H('0.5'))).toEqual([H('0.3')]);
    expect(planClips(0n, H('0.5'))).toEqual([]);
    const odd = planClips(H('1.25'), H('0.5'));
    expect(odd).toHaveLength(3);
    expect(odd.reduce((a, b) => a + b, 0n)).toBe(H('1.25'));
    expect(odd.every((c) => c <= H('0.5'))).toBe(true);
  });
});

describe('buyback and burn, dry-run (paper BUYBACK balance)', () => {
  it('spends the balance above the gas reserve in clips, burns exactly what each buy returned, and posts once', async () => {
    addCollection('BUYBACK', '1.1'); // paper balance 1.1, reserve 0.1 -> 1.0 to spend
    const r = await runBuyback({ runId: 'run-1' });
    expect(r.status).toBe('done');
    expect(r.plan).toEqual([H('0.5'), H('0.5')]);
    expect(m.calls.map((c) => c.purpose)).toEqual(['buyback_buy', 'burn', 'buyback_buy', 'burn']);
    expect(m.burnAmounts).toEqual([500n * E18, 500n * E18]); // = each buy's amountOut
    // minAmountOut = quote less the 1.5% slippage cap
    expect(m.calls[0]!.data).toBe(`0xbuy:${(500n * E18 * 9850n) / 10_000n}`);

    const burns = rows<Record<string, unknown>>('select source, hype_in_wei, tokens_bought, tokens_burned, supply_before, supply_after, dry_run, status from burns order by id');
    expect(burns).toEqual([
      {
        source: 'buyback',
        hype_in_wei: H('0.5').toString(),
        tokens_bought: (500n * E18).toString(),
        tokens_burned: (500n * E18).toString(),
        supply_before: (1_000_000_000n * E18).toString(),
        supply_after: (999_999_500n * E18).toString(),
        dry_run: 1,
        status: 'simulated',
      },
      {
        source: 'buyback',
        hype_in_wei: H('0.5').toString(),
        tokens_bought: (500n * E18).toString(),
        tokens_burned: (500n * E18).toString(),
        supply_before: (999_999_500n * E18).toString(),
        supply_after: (999_999_000n * E18).toString(),
        dry_run: 1,
        status: 'simulated',
      },
    ]);
    expect(r.lines.join('\n')).toMatch(/supply 1,000,000,000 -> 999,999,000 \(expected\)/);
    expect(paperBalanceWei('BUYBACK')).toBe(H('0.1')); // the reserve stays
    expect(m.posts).toEqual([
      {
        kind: 'buyback',
        ref: 'run-1',
        payload: { runId: 'run-1', source: 'buyback', hypeIn: '1', tokensBurned: '1000', swapTx: null, burnTx: null, dryRun: true },
      },
    ]);
  });

  it('sets gas aside for every clip', async () => {
    m.gasPrice = 1_000_000_000n; // 1 gwei
    addCollection('BUYBACK', '1.1');
    const r = await runBuyback();
    const allowance = 2n * PER_CLIP_GAS * m.gasPrice;
    expect(r.budget).toBe(H(1) - allowance);
    expect(r.hypeIn).toBe(H(1) - allowance);
  });

  it('skips under the minimum balance, under KILL and while PAUSED', async () => {
    addCollection('BUYBACK', '0.2');
    expect((await runBuyback()).reason).toMatch(/minBalanceHype/);
    addCollection('BUYBACK', '1');
    m.killed = true;
    expect((await runBuyback()).reason).toMatch(/KILL/);
    m.killed = false;
    setPaused(true, 'test');
    expect((await runBuyback()).reason).toMatch(/PAUSED/);
    expect(m.calls).toHaveLength(0);
    expect(rows('select * from burns')).toHaveLength(0);
    expect(m.posts).toHaveLength(0);
  });

  it('skips the run when the price impact of a clip is above the limit', async () => {
    addCollection('BUYBACK', '1.1');
    m.impactAbove = H('0.1'); // a 0.5 clip gets 5% less than the 1% reference quote
    const r = await runBuyback();
    expect(r.status).toBe('skipped');
    expect(r.reason).toMatch(/price impact 5% is above maxClipImpactPct \(2%\)/);
    expect(m.calls).toHaveLength(0);
  });

  it('a refused burn in dry-run marks the run partial', async () => {
    addCollection('BUYBACK', '0.6');
    m.refuseBurn = true;
    const r = await runBuyback();
    expect(r.status).toBe('partial');
    expect(r.tokensBurned).toBe(0n);
    expect(rows<{ tokens_burned: string | null }>('select tokens_burned from burns')).toEqual([{ tokens_burned: null }]);
  });
});

describe('the chain cannot be read (quoteBuy and getPoolInfo throw)', () => {
  it('a quote failing mid-run stops cleanly: the done clip stays recorded, the next one is not bought or burned', async () => {
    addCollection('BUYBACK', '1.1'); // two clips of 0.5
    m.quoteThrowsAfter = 2; // clip 1 uses 2 quotes (clip + reference), clip 2's first quote throws
    const r = await runBuyback({ runId: 'rpc-1' });
    expect(r.status).toBe('partial');
    expect(r.reason).toMatch(/clip 2: quote could not be read \(HTTP request failed: 429 rate limited\): stopped, the next scheduled run tries again/);
    expect(m.calls.map((c) => c.purpose)).toEqual(['buyback_buy', 'burn']);
    expect(rows('select * from burns')).toHaveLength(1); // only the clip that really happened
    expect(r.hypeIn).toBe(H('0.5'));
    expect(r.tokensBurned).toBe(500n * E18);
    expect(paperBalanceWei('BUYBACK')).toBe(H('0.6')); // the unspent half waits for the next run
    expect(m.posts).toHaveLength(1);
    expect(m.posts[0]!.payload).toMatchObject({ hypeIn: '0.5', tokensBurned: '500' });
  });

  it('a quote failing before anything was bought skips the run without sending, burning, recording or posting', async () => {
    addCollection('BUYBACK', '1.1');
    m.quoteThrowsAfter = 0;
    const r = await runBuyback();
    expect(r.status).toBe('skipped');
    expect(r.reason).toMatch(/quote could not be read/);
    expect(m.calls).toHaveLength(0);
    expect(rows('select * from burns')).toHaveLength(0);
    expect(m.posts).toHaveLength(0);
  });

  it('the reference quote failing is caught the same way', async () => {
    addCollection('BUYBACK', '0.6'); // one clip
    m.quoteThrowsAfter = 1; // the clip quote answers, the 1% reference quote throws
    const r = await runBuyback();
    expect(r.status).toBe('skipped');
    expect(m.calls).toHaveLength(0);
  });

  it('a pool read failing skips the run (unknown, not a failure that needs attention)', async () => {
    addCollection('BUYBACK', '1.1');
    m.poolThrows = true;
    const r = await runBuyback();
    expect(r.status).toBe('skipped');
    expect(r.reason).toMatch(/pool could not be read/);
    expect(m.calls).toHaveLength(0);
  });
});

describe('settlement buyback', () => {
  it('spends exactly the settlement amount and posts nothing itself', async () => {
    addCollection('BUYBACK', 37);
    setRiskOverrideForTest(riskFixture({ buyback: { schedule: 'daily 21:00', minBalanceHype: 0.25, maxClipHype: 10, maxClipImpactPct: 2 } }));
    const r = await runBuyback({ source: 'settlement', amountWei: H(36), publish: false });
    expect(r.status).toBe('done');
    expect(r.plan).toEqual([H(9), H(9), H(9), H(9)]);
    expect(r.hypeIn).toBe(H(36));
    const sources = rows<{ source: string }>('select distinct source from burns');
    expect(sources).toEqual([{ source: 'settlement' }]);
    expect(m.posts).toHaveLength(0);
  });

  it('keeps the gas reserve when the wallet holds only the settlement amount', async () => {
    addCollection('BUYBACK', 36);
    setRiskOverrideForTest(riskFixture({ buyback: { schedule: 'daily 21:00', minBalanceHype: 0.25, maxClipHype: 10, maxClipImpactPct: 2 } }));
    const r = await runBuyback({ source: 'settlement', amountWei: H(36), publish: false });
    expect(r.hypeIn).toBe(H('35.9'));
    expect(r.lines.join('\n')).toMatch(/capped to 35.9 HYPE/);
  });
});

describe('live (sendTx mocked)', () => {
  it('verifies totalSupply fell by the burned amount and records both tx hashes', async () => {
    m.live = true;
    m.chainBalance = H('0.6');
    const r = await runBuyback({ runId: 'live-1' });
    expect(r.status).toBe('done');
    const b = rows<{ status: string; swap_tx: string; burn_tx: string; dry_run: number; supply_before: string; supply_after: string }>(
      'select status, swap_tx, burn_tx, dry_run, supply_before, supply_after from burns',
    );
    expect(b).toHaveLength(1);
    expect(b[0]!.status).toBe('done');
    expect(b[0]!.dry_run).toBe(0);
    expect(b[0]!.swap_tx).toMatch(/^0x/);
    expect(b[0]!.burn_tx).toMatch(/^0x/);
    expect(BigInt(b[0]!.supply_before) - BigInt(b[0]!.supply_after)).toBe(500n * E18);
    expect(m.posts[0]!.payload).toMatchObject({ swapTx: b[0]!.swap_tx, burnTx: b[0]!.burn_tx, dryRun: false });
  });

  it('alerts when the supply did not drop', async () => {
    m.live = true;
    m.supplyDrops = false;
    m.chainBalance = H('0.6');
    await runBuyback({ runId: 'live-2' });
    expect(m.posts.map((p) => p.kind)).toContain('alert');
    expect(rows<{ note: string }>('select note from burns')[0]!.note).toMatch(/less than the/);
  });

  it('burns tokens left in BUYBACK by an earlier run first', async () => {
    m.live = true;
    m.held = 42n * E18;
    m.chainBalance = H('0.2');
    await runBuyback();
    expect(m.burnAmounts[0]).toBe(42n * E18);
    expect(rows<{ note: string; hype_in_wei: string }>('select note, hype_in_wei from burns')[0]).toMatchObject({ hype_in_wei: '0' });
  });
});

describe('simulateBuyback (--simulate-balance)', () => {
  it('runs on a scratch database and leaves the real one untouched', async () => {
    const real = db();
    const r = await simulateBuyback('1.1');
    expect('refused' in r).toBe(false);
    if ('refused' in r) return;
    expect(r.hypeIn).toBe(H(1));
    expect(real.prepare('select count(*) n from burns').get()).toEqual({ n: 0 });
    expect(real.prepare('select count(*) n from collections').get()).toEqual({ n: 0 });
    expect(db()).not.toBe(real);
    expect(m.posts).toHaveLength(0);
  });

  it('refuses when DRY_RUN is not in force, or for a bad amount', async () => {
    m.live = true;
    expect(await simulateBuyback('1')).toEqual({ refused: expect.stringMatching(/DRY_RUN is false/) });
    m.live = false;
    expect(await simulateBuyback('abc')).toEqual({ refused: expect.stringMatching(/not a HYPE amount/) });
  });
});
