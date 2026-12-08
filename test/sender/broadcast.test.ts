/**
 * The live signing path of the send function, hermetic: the wallet client is a
 * fake (prepare, sign and broadcast are recorded, nothing leaves the machine),
 * privateKeyToAccount returns only the configured AGENT address, and the held
 * key is a dummy value that is never used to sign anything. Every chain call is
 * faked (test/sender/support.ts).
 *
 * H2: the transaction is signed with an explicit nonce, its hash is in the
 *     ledger as 'sent' BEFORE the broadcast, and nothing after signing is ever
 *     recorded as 'refused'.
 * H3: a 'sent' row is only marked failed when the chain says it can no longer
 *     land; while it could (mempool, RPC error) the wallet sends nothing new.
 * M6: the send lock is refreshed while held, so a slow send is never taken over.
 * L2: only the pinned LaunchRouter's Swapped event counts.
 */
import { encodeAbiParameters, encodeEventTopics, keccak256, type Hex, type Log } from 'viem';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, now } from '../../src/db.js';
import { launchRouterAbi } from '../../src/montra/abis/index.js';
import { liveAllowedNow, sendTx } from '../../src/sender.js';
import { setPaused } from '../../src/state.js';
import { DROPPED_AFTER_SEC } from '../../src/tx-status.js';
import * as S from './support.js';

const w = vi.hoisted(() => ({
  signed: '0xdeadbeef' as `0x${string}`,
  signError: null as Error | null,
  onSign: null as (() => void) | null,
  live: true,
  broadcastError: null as Error | null,
  steps: [] as string[],
  prepared: [] as Array<Record<string, unknown>>,
  /** sends rows as they were at the moment of the broadcast. */
  atBroadcast: [] as Array<Record<string, unknown>>,
}));

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  const { db } = await import('../../src/db.js');
  return {
    ...actual,
    createWalletClient: vi.fn(() => ({
      prepareTransactionRequest: vi.fn(async (r: Record<string, unknown>) => {
        w.steps.push('prepare');
        w.prepared.push(r);
        return { ...r, chainId: 99901, type: 'legacy', gasPrice: 1n };
      }),
      signTransaction: vi.fn(async () => {
        w.steps.push('sign');
        w.onSign?.();
        if (w.signError) throw w.signError;
        return w.signed;
      }),
      sendRawTransaction: vi.fn(async () => {
        w.steps.push('broadcast');
        w.atBroadcast = db().prepare('select status, tx_hash, nonce, purpose from sends order by id').all() as Array<Record<string, unknown>>;
        if (w.broadcastError) throw w.broadcastError;
        return actual.keccak256(w.signed);
      }),
    })),
  };
});
vi.mock('viem/accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem/accounts')>();
  return { ...actual, privateKeyToAccount: vi.fn(() => ({ address: '0x1111111111111111111111111111111111111111', type: 'local' })) };
});
vi.mock('../../src/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/env.js')>();
  // A dummy placeholder: privateKeyToAccount is mocked, so it is never used to sign.
  return { ...actual, heldPrivateKey: (role: string) => (role === 'AGENT' ? (`0x${'11'.repeat(32)}` as const) : undefined) };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const envFile = process.env.ELYSCOPE_ENV_FILE;
  const readFileSync = ((path: unknown, ...rest: unknown[]) =>
    envFile && path === envFile ? `DRY_RUN=${!w.live}\n` : (actual.readFileSync as (...a: unknown[]) => unknown)(path, ...rest)) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});
vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { ...actual, config: { ...actual.config, dryRun: false } };
});
vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const { fakePublicClient } = await import('./support.js');
  return { ...actual, publicClient: fakePublicClient };
});
vi.mock('../../src/montra/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/core.js')>();
  const { fakeCore } = await import('./support.js');
  return { ...actual, ...fakeCore };
});

const HASH = keccak256('0xdeadbeef');
const OTHER_HASH = `0x${'ab'.repeat(32)}` as Hex;
type Row = Record<string, unknown>;
const sends = (): Row[] => db().prepare('select id, purpose, status, tx_hash, nonce, reason, ref from sends order by id').all() as Row[];

const okReceipt = (logs: Log[] = []): never => ({ status: 'success', gasUsed: 21_000n, effectiveGasPrice: 1n, logs }) as never;

/** The node: no receipt and no transaction for any hash (explicit "not found" answers). */
function nodeKnowsNothing(): void {
  S.fakePublicClient.getTransactionReceipt.mockImplementation(async ({ hash }: { hash: Hex }) => {
    throw S.receiptNotFound(hash);
  });
}

function insertSent(over: { hash?: Hex; nonce?: number | null; at?: number; purpose?: string; ref?: string | null } = {}): number {
  const r = db()
    .prepare(
      `insert into sends (at, role, purpose, to_addr, value_wei, dry_run, status, reason, tx_hash, ref, nonce)
       values (?, 'AGENT', ?, ?, '0', 0, 'sent', null, ?, ?, ?)`,
    )
    .run(over.at ?? now(), over.purpose ?? 'self_test', S.AGENT.toLowerCase(), over.hash ?? OTHER_HASH, over.ref ?? null, over.nonce === undefined ? 4 : over.nonce);
  return Number(r.lastInsertRowid);
}

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  S.chainState.balances.set(S.AGENT.toLowerCase(), S.hype(1));
  S.chainState.nonceLatest = 7;
  S.chainState.noncePending = 7;
  w.signError = null;
  w.onSign = null;
  w.live = true;
  w.broadcastError = null;
  w.steps = [];
  w.prepared = [];
  w.atBroadcast = [];
  S.fakePublicClient.getTransactionReceipt.mockReset();
  S.fakePublicClient.getTransactionReceipt.mockImplementation(async () => {
    throw new Error('tests never read a receipt');
  });
  S.fakePublicClient.getTransaction.mockReset();
  S.fakePublicClient.getTransaction.mockImplementation(async ({ hash }: { hash: Hex }) => {
    const { TransactionNotFoundError } = await import('viem');
    throw new TransactionNotFoundError({ hash });
  });
  S.fakePublicClient.waitForTransactionReceipt.mockReset();
  S.fakePublicClient.waitForTransactionReceipt.mockResolvedValue(okReceipt());
});
afterEach(() => S.cleanupWorld());

describe('H2: sign locally, record, then broadcast', () => {
  it('the stubs put the sender in live mode', () => {
    expect(liveAllowedNow()).toBe(true);
  });

  it('signs with the explicit mined nonce, writes the sent row with its hash BEFORE the broadcast, then confirms it', async () => {
    const out = await sendTx(S.selfTestReq());
    expect(out).toMatchObject({ ok: true, status: 'confirmed', txHash: HASH });
    expect(w.steps).toEqual(['prepare', 'sign', 'broadcast']);
    expect(w.prepared[0]).toMatchObject({ nonce: 7 });
    expect(w.atBroadcast).toEqual([{ status: 'sent', tx_hash: HASH, nonce: 7, purpose: 'self_test' }]);
    expect(sends()).toMatchObject([{ status: 'confirmed', tx_hash: HASH, nonce: 7 }]);
  });

  it('a broadcast error ("already known", "nonce too low", timeout) stays sent with its hash, never refused', async () => {
    for (const msg of ['already known', 'nonce too low', 'The request took too long to respond.']) {
      S.resetWorld();
      S.chainState.balances.set(S.AGENT.toLowerCase(), S.hype(1));
      w.broadcastError = new Error(msg);
      const out = await sendTx(S.selfTestReq());
      expect(out).toMatchObject({ ok: false, status: 'sent', txHash: HASH });
      expect(out.reason).toMatch(/^broadcast error .* may still be on chain/);
      expect(sends()).toMatchObject([{ status: 'sent', tx_hash: HASH, nonce: 0 }]);
    }
  });

  it('an error after signing (here while reading the receipt) is recorded as sent, never as refused', async () => {
    S.fakePublicClient.waitForTransactionReceipt.mockResolvedValue({
      get status(): string {
        throw new Error('malformed receipt');
      },
    } as never);
    const out = await sendTx(S.selfTestReq());
    expect(out).toMatchObject({ ok: false, status: 'sent', txHash: HASH });
    expect(out.reason).toMatch(/^error after signing \(malformed receipt\)/);
    expect(sends().map((r) => r.status)).toEqual(['sent']);
  });

  it('a receipt timeout stays sent (unchanged behaviour)', async () => {
    S.fakePublicClient.waitForTransactionReceipt.mockRejectedValue(new Error('timed out'));
    const out = await sendTx(S.selfTestReq());
    expect(out).toMatchObject({ ok: false, status: 'sent', txHash: HASH });
    expect(sends()).toMatchObject([{ status: 'sent', tx_hash: HASH }]);
  });

  it('a signing failure is refused and nothing is broadcast or recorded as sent', async () => {
    w.signError = new Error('bad key');
    const out = await sendTx(S.selfTestReq());
    expect(out).toMatchObject({ ok: false, status: 'refused' });
    expect(out.reason).toBe('signing failed, nothing was broadcast: bad key');
    expect(w.steps).toEqual(['prepare', 'sign']);
    expect(sends().map((r) => r.status)).toEqual(['refused']);
  });

  it('does not broadcast a buy when PAUSED is set during signing', async () => {
    S.market.add(S.TOKEN_A);
    S.insertSignal(S.TOKEN_A);
    S.insertCallPost(S.TOKEN_A, now(), 0);
    S.insertCapital(S.hype(1), 0);
    w.onSign = () => setPaused(true, 'test');

    const out = await sendTx(S.buyReq(S.TOKEN_A, S.hype(0.01)));
    expect(out.reason).toMatch(/PAUSED/);
    expect(w.steps).toEqual(['prepare', 'sign']);
    expect(sends().map((r) => r.status)).toEqual(['refused']);
  });

  it('does not broadcast when DRY_RUN is restored during signing', async () => {
    w.onSign = () => { w.live = false; };
    const out = await sendTx(S.selfTestReq());
    expect(out).toMatchObject({ ok: false, status: 'refused', reason: expect.stringContaining('live mode') });
    expect(w.steps).toEqual(['prepare', 'sign']);
    expect(sends().map((r) => r.status)).toEqual(['refused']);
  });

  it('refuses a transaction planned in dry run when sender mode is now live', async () => {
    const out = await sendTx({ ...S.selfTestReq(), expectedDryRun: true });
    expect(out).toMatchObject({ status: 'refused', reason: expect.stringContaining('mode changed') });
    expect(w.steps).toEqual([]);
  });

  it('nothing is stacked on a transaction waiting in the mempool (pending nonce above the mined one)', async () => {
    S.chainState.noncePending = 8;
    const out = await sendTx(S.selfTestReq());
    expect(out.reason).toBe('the AGENT wallet has a transaction waiting in the mempool (pending nonce 8, mined 7): nothing is stacked on it');
    expect(w.steps).toEqual([]);
  });

  it('a nonce that cannot be read refuses before signing', async () => {
    S.fakePublicClient.getTransactionCount.mockRejectedValueOnce(new Error('rpc down'));
    const out = await sendTx(S.selfTestReq());
    expect(out.reason).toBe('nonce read failed, nothing was signed: rpc down');
    expect(w.steps).toEqual([]);
  });
});

describe('H3: a sent row is failed only when it can no longer land', () => {
  it('RPC down, even long after: the row stays sent and the wallet sends nothing new', async () => {
    insertSent({ at: now() - 3 * 3600 });
    const out = await sendTx(S.selfTestReq());
    expect(out.status).toBe('refused');
    expect(out.reason).toMatch(/cannot be checked \(receipt read failed: tests never read a receipt\): nothing new is sent until it is known$/);
    expect(sends()[0]).toMatchObject({ status: 'sent' });
    expect(w.steps).toEqual([]);
  });

  it('still known to the node after 20 minutes: stays sent, nothing new is sent', async () => {
    nodeKnowsNothing();
    S.fakePublicClient.getTransaction.mockResolvedValue({ hash: OTHER_HASH } as never);
    insertSent({ at: now() - 1200 });
    const out = await sendTx(S.selfTestReq());
    expect(out.reason).toMatch(/is not confirmed yet \(the node still knows the transaction: it can still land\)$/);
    expect(sends()[0]).toMatchObject({ status: 'sent' });
  });

  it('its nonce used by another transaction and still no receipt: failed as replaced, then the wallet sends again', async () => {
    nodeKnowsNothing();
    insertSent({ nonce: 4, at: now() - 60 });
    const out = await sendTx(S.selfTestReq());
    expect(out.status).toBe('confirmed');
    expect(sends()[0]).toMatchObject({ status: 'failed' });
    expect(String(sends()[0]!.reason)).toMatch(/^dropped: nonce 4 was used by another transaction/);
  });

  it('mined between the receipt read and the nonce read: confirmed, not dropped', async () => {
    S.fakePublicClient.getTransactionReceipt
      .mockImplementationOnce(async ({ hash }: { hash: Hex }) => {
        throw S.receiptNotFound(hash);
      })
      .mockResolvedValueOnce(okReceipt());
    insertSent({ nonce: 4 });
    await sendTx(S.selfTestReq());
    expect(sends()[0]).toMatchObject({ status: 'confirmed' });
  });

  it('unknown to the node with its nonce unused: pending for 15 minutes, then dropped, and the next send reuses that nonce', async () => {
    nodeKnowsNothing();
    insertSent({ nonce: 7, at: now() - 60 });
    expect((await sendTx(S.selfTestReq())).reason).toMatch(/not confirmed yet \(not seen by the node yet \(nonce 7 unused\)\)$/);
    S.advanceClock(DROPPED_AFTER_SEC);
    const out = await sendTx(S.selfTestReq());
    expect(out.status).toBe('confirmed');
    expect(String(sends()[0]!.reason)).toMatch(/^dropped: unknown to the node for 15 minutes and nonce 7 is still unused/);
    // The replacement takes the same nonce: at most one of the two can ever be mined.
    expect(w.prepared.at(-1)).toMatchObject({ nonce: 7 });
  });

  it('a settlement transfer whose first send could still land is never sent a second time', async () => {
    S.insertCapital(S.hype(1), 0);
    db()
      .prepare(`insert into settlements (id, week, at, dry_run, status, costs_wei, buyback_wei) values (9, '2026-W49', ?, 0, 'approved', ?, '0')`)
      .run(now(), S.hype(0.01).toString());
    insertSent({ purpose: 'settle_transfer', ref: '9', at: now() - 3600 });
    const req = { role: 'AGENT' as const, purpose: 'settle_transfer' as const, to: '0x4444444444444444444444444444444444444444' as const, value: S.hype(0.01), settlementId: 9 };
    // RPC down: cannot be checked, refused.
    expect((await sendTx(req)).status).toBe('refused');
    // In the mempool: refused.
    nodeKnowsNothing();
    S.fakePublicClient.getTransaction.mockResolvedValue({ hash: OTHER_HASH } as never);
    expect((await sendTx(req)).status).toBe('refused');
    expect(w.steps).toEqual([]);
    expect(sends().filter((r) => r.status === 'sent')).toHaveLength(1);
  });
});

describe('M6: the send lock is refreshed while held', () => {
  it('a send slower than the 300 s takeover window keeps its lock, then releases it', async () => {
    vi.useRealTimers(); // re-fake with the interval timers too
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(S.BASE_MS));
    let release: ((v: bigint) => void) | null = null;
    S.fakePublicClient.getGasPrice.mockImplementationOnce(() => new Promise<bigint>((r) => (release = r)));
    const p = sendTx(S.selfTestReq());
    try {
      for (let i = 0; i < 50 && !release; i++) await Promise.resolve();
      expect(release).not.toBeNull();
      vi.advanceTimersByTime(400_000); // 400 s with the send still in flight
      const lock = db().prepare(`select v, updated_at from kv where k = 'lock:AGENT'`).get() as { v: string; updated_at: number };
      expect(lock.v).toBe(String(process.pid));
      expect(now() - lock.updated_at).toBeLessThan(31);
      // Another process trying to take it over (the same statement tryDbLock runs) gets nothing.
      const t = now();
      const takeover = db()
        .prepare(`insert into kv (k, v, updated_at) values ('lock:AGENT', 'other', ?) on conflict(k) do update set v = excluded.v, updated_at = excluded.updated_at where kv.updated_at < ?`)
        .run(t, t - 300);
      expect(takeover.changes).toBe(0);
    } finally {
      (release as ((v: bigint) => void) | null)?.(1_000_000_000n);
    }
    expect((await p).status).toBe('confirmed');
    expect(db().prepare(`select 1 from kv where k = 'lock:AGENT'`).get()).toBeUndefined();
  });

  it('a send whose lock was taken over refuses before signing', async () => {
    S.fakePublicClient.getGasPrice.mockImplementationOnce(async () => {
      db().prepare(`update kv set v = 'other' where k = 'lock:AGENT'`).run();
      return 1_000_000_000n;
    });
    const out = await sendTx(S.selfTestReq());
    expect(out.reason).toBe('the AGENT send lock is no longer held by this process');
    expect(w.steps).toEqual([]);
  });
});

describe("L2: only the pinned LaunchRouter's Swapped event counts", () => {
  function swapped(address: Hex, amountOut: bigint): Log {
    const topics = encodeEventTopics({
      abi: launchRouterAbi,
      eventName: 'Swapped',
      args: { poolId: `0x${'11'.repeat(32)}`, sender: S.AGENT, recipient: S.AGENT },
    }) as [Hex, ...Hex[]];
    return {
      address,
      topics,
      data: encodeAbiParameters([{ type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [false, 1n, amountOut]),
      blockHash: `0x${'22'.repeat(32)}`,
      blockNumber: 1n,
      logIndex: 0,
      transactionHash: HASH,
      transactionIndex: 0,
      removed: false,
    } as Log;
  }

  it('a Swapped event from another contract is ignored', async () => {
    S.market.add(S.TOKEN_A);
    S.fakePublicClient.waitForTransactionReceipt.mockResolvedValue(okReceipt([swapped('0x000000000000000000000000000000000000dEaD', 999n), swapped(S.ROUTER, 123n)]));
    const out = await sendTx(S.sellReq(S.TOKEN_A, S.hype(1000)));
    expect(out).toMatchObject({ status: 'confirmed', amountOut: 123n });
    S.fakePublicClient.waitForTransactionReceipt.mockResolvedValue(okReceipt([swapped('0x000000000000000000000000000000000000dEaD', 999n)]));
    S.resetWorld();
    S.chainState.balances.set(S.AGENT.toLowerCase(), S.hype(1));
    S.market.add(S.TOKEN_A);
    expect((await sendTx(S.sellReq(S.TOKEN_A, S.hype(1000)))).amountOut).toBeUndefined();
  });
});
