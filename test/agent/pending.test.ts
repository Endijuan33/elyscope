/**
 * Transactions that left without a receipt (sendTx status 'sent', live only):
 * recorded as pending at once, never retried, and settled from the receipt.
 * The send function is wrapped in a spy that returns 'sent' where a test needs
 * it; everything else is the real dry-run path. Nothing is sent.
 */
import { encodeAbiParameters, encodeEventTopics, type Hex, type Log } from 'viem';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TickContext } from '../../src/agent/context.js';
import { manageOpenPositions } from '../../src/agent/exit-loop.js';
import { TOKENS_UNKNOWN } from '../../src/agent/journal.js';
import { resetAgentCachesForTest, tick } from '../../src/agent/loop.js';
import { DROPPED_AFTER_SEC, settlePendingTrades } from '../../src/agent/pending.js';
import { candidateSignals } from '../../src/agent/signals.js';
import { db, now } from '../../src/db.js';
import { realizedPnlWeiSince } from '../../src/ledger.js';
import { launchRouterAbi } from '../../src/montra/abis/index.js';
import type { ExitPayload } from '../../src/posting/types.js';
import { sendTx, type TxOutcome, type TxRequest } from '../../src/sender.js';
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
vi.mock('../../src/sender.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/sender.js')>();
  return { ...actual, sendTx: vi.fn(actual.sendTx) };
});

const A = S.TOKEN_A;
const HASH_BUY = `0x${'b1'.repeat(32)}` as Hex;
const HASH_SELL = `0x${'5e'.repeat(32)}` as Hex;
const GAS = 150_000n * 1_000_000_000n; // gasUsed x effectiveGasPrice

const liveCtx = (): TickContext => ({
  now: now(),
  dryRun: false,
  risk: S.riskWith(),
  agent: S.AGENT,
  price: { usd: 25, source: 'test fixed price', at: Date.now() },
});

/** sendTx answers 'sent' (left this machine, no receipt) for the next call of `purpose`. */
function nextSendIsPending(purpose: TxRequest['purpose'], txHash: Hex): void {
  vi.mocked(sendTx).mockImplementationOnce(async (req: TxRequest): Promise<TxOutcome> => {
    expect(req.purpose).toBe(purpose);
    return {
      ok: false,
      status: 'sent',
      dryRun: false,
      txHash,
      sendId: 999,
      reason: `sent, but no receipt within 120 s (timeout): check ${txHash} before anything else`,
    };
  });
}

function swappedLog(zeroForOne: boolean, amountIn: bigint, amountOut: bigint, txHash: Hex): Log {
  const topics = encodeEventTopics({
    abi: launchRouterAbi,
    eventName: 'Swapped',
    args: { poolId: `0x${'11'.repeat(32)}`, sender: S.AGENT, recipient: S.AGENT },
  }) as [Hex, ...Hex[]];
  const data = encodeAbiParameters([{ type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [zeroForOne, amountIn, amountOut]);
  return {
    address: S.ROUTER,
    topics,
    data,
    blockHash: `0x${'22'.repeat(32)}`,
    blockNumber: 1n,
    logIndex: 0,
    transactionHash: txHash,
    transactionIndex: 0,
    removed: false,
  } as Log;
}

function receiptOnce(status: 'success' | 'reverted', logs: Log[] = []): void {
  S.fakePublicClient.getTransactionReceipt.mockResolvedValueOnce({ status, gasUsed: 150_000n, effectiveGasPrice: 1_000_000_000n, logs } as never);
}

const one = <T>(sql: string, ...p: unknown[]): T => db().prepare(sql).get(...p) as T;
type Row = Record<string, string | number | null>;

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  resetAgentCachesForTest();
  S.market.add(A);
});
afterEach(() => S.cleanupWorld());

describe('a buy that left without a receipt', () => {
  async function pendingBuy(): Promise<{ size: bigint }> {
    S.insertSignal(A);
    nextSendIsPending('trade_buy', HASH_BUY);
    await tick();
    return { size: BigInt(one<Row>(`select amount_in from trades`).amount_in as string) };
  }

  it('is recorded as a pending live position at once, and never retried', async () => {
    await pendingBuy();
    const p = one<Row>('select * from positions');
    expect(p).toMatchObject({ status: 'open', dry_run: 0 });
    expect(String(p.exit_reason)).toMatch(new RegExp(`^${TOKENS_UNKNOWN}: buy pending`));
    expect(one<Row>('select * from trades')).toMatchObject({ side: 'buy', status: 'sent', amount_out: null, tx_hash: HASH_BUY, dry_run: 0 });
    const last = db().prepare(`select stage, action, reason from decisions order by id desc limit 1`).get() as Row;
    expect(last).toMatchObject({ stage: 'send', action: 'buy' });
    expect(String(last.reason)).toMatch(/^buy sent, no receipt yet .*: pending, never retried$/);
    // In live mode the token is no longer a buy candidate: no second buy.
    expect(candidateSignals(now(), false).map((s) => s.token)).not.toContain(A);
    // Its position is held while the receipt is pending: no sale, no approval.
    vi.mocked(sendTx).mockClear();
    await manageOpenPositions(liveCtx());
    expect(sendTx).not.toHaveBeenCalled();
    const hold = db().prepare(`select reason from decisions where stage = 'exit' order by id desc limit 1`).get() as Row;
    expect(String(hold.reason)).toMatch(/^buy pending .*: waiting for its receipt, nothing is sent again$/);
  });

  it('confirmed: tokens from the Swapped event, its gas added to the cost', async () => {
    const { size } = await pendingBuy();
    const tokens = 123_456n * S.HYPE;
    receiptOnce('success', [swappedLog(true, size, tokens, HASH_BUY)]);
    expect(await settlePendingTrades(liveCtx())).toEqual({ settled: 1, pending: 0, errors: [] });
    expect(one<Row>('select * from positions')).toMatchObject({
      status: 'open',
      tokens_bought: tokens.toString(),
      tokens_left: tokens.toString(),
      cost_wei: (size + GAS).toString(),
      exit_reason: null,
    });
    expect(one<Row>('select * from trades')).toMatchObject({ status: 'confirmed', amount_out: tokens.toString() });
  });

  it('reverted: the position is void and only its gas is a cost', async () => {
    await pendingBuy();
    receiptOnce('reverted');
    await settlePendingTrades(liveCtx());
    const p = one<Row>('select * from positions');
    expect(p).toMatchObject({ status: 'closed', cost_wei: GAS.toString(), tokens_left: '0', proceeds_wei: '0' });
    expect(String(p.exit_reason)).toMatch(/^void: the buy reverted on chain/);
    expect(one<Row>('select status from trades')).toEqual({ status: 'failed' });
    expect(realizedPnlWeiSince(0, false)).toBe(-GAS);
  });

  it('no receipt and unknown to the node: pending for 15 minutes, then dropped (void, no gas counted) once the wallet holds none of the token', async () => {
    await pendingBuy();
    S.fakePublicClient.getTransactionReceipt.mockImplementation(async ({ hash }: { hash: Hex }) => {
      throw S.receiptNotFound(hash);
    });
    expect(await settlePendingTrades(liveCtx())).toMatchObject({ settled: 0, pending: 1 });
    expect(one<Row>('select status from positions')).toEqual({ status: 'open' });
    S.advanceClock(DROPPED_AFTER_SEC + 1);
    expect(await settlePendingTrades(liveCtx())).toMatchObject({ settled: 1, pending: 0 });
    expect(one<Row>('select status, cost_wei from positions')).toEqual({ status: 'closed', cost_wei: '0' });
    expect(realizedPnlWeiSince(0, false)).toBe(0n);
    S.fakePublicClient.getTransactionReceipt.mockReset();
  });

  it('L4: an RPC that fails is never read as "dropped": the buy stays pending, even hours later', async () => {
    await pendingBuy();
    // Default fake: every receipt read throws a plain error (the RPC is down).
    S.advanceClock(6 * 3600);
    expect(await settlePendingTrades(liveCtx())).toMatchObject({ settled: 0, pending: 1 });
    expect(one<Row>('select status from positions')).toEqual({ status: 'open' });
    expect(one<Row>('select status from trades')).toEqual({ status: 'sent' });
  });

  it('L4: still known to the node (in the mempool): pending, never voided', async () => {
    await pendingBuy();
    S.fakePublicClient.getTransactionReceipt.mockImplementation(async ({ hash }: { hash: Hex }) => {
      throw S.receiptNotFound(hash);
    });
    S.fakePublicClient.getTransaction.mockResolvedValue({ hash: HASH_BUY } as never);
    S.advanceClock(DROPPED_AFTER_SEC * 4);
    expect(await settlePendingTrades(liveCtx())).toMatchObject({ settled: 0, pending: 1 });
    expect(one<Row>('select status from positions')).toEqual({ status: 'open' });
    S.fakePublicClient.getTransactionReceipt.mockReset();
    S.fakePublicClient.getTransaction.mockReset();
  });

  it('L4: looks dropped but the wallet holds the token (or the balance is unreadable): never voided', async () => {
    await pendingBuy();
    S.fakePublicClient.getTransactionReceipt.mockImplementation(async ({ hash }: { hash: Hex }) => {
      throw S.receiptNotFound(hash);
    });
    S.advanceClock(DROPPED_AFTER_SEC + 1);
    S.fakePool.tokenBalance.mockResolvedValueOnce(5n * S.HYPE);
    expect(await settlePendingTrades(liveCtx())).toMatchObject({ settled: 0, pending: 1 });
    S.fakePool.tokenBalance.mockRejectedValueOnce(new Error('balance read failed'));
    expect(await settlePendingTrades(liveCtx())).toMatchObject({ settled: 0, pending: 1 });
    expect(one<Row>('select status from positions')).toEqual({ status: 'open' });
    S.fakePublicClient.getTransactionReceipt.mockReset();
  });

  it('L2: a Swapped event from another contract is ignored (tokens stay unknown, read from the chain)', async () => {
    const { size } = await pendingBuy();
    const fake = { ...swappedLog(true, size, 999_999n * S.HYPE, HASH_BUY), address: '0x000000000000000000000000000000000000dead' } as Log;
    S.fakePool.tokenBalance.mockResolvedValueOnce(42n * S.HYPE);
    receiptOnce('success', [fake]);
    await settlePendingTrades(liveCtx());
    expect(one<Row>('select tokens_bought from positions')).toEqual({ tokens_bought: (42n * S.HYPE).toString() });
  });
});

describe('a sale that left without a receipt', () => {
  it('holds the position until its receipt settles it, then posts the exit with the real proceeds', async () => {
    const cost = S.hype(0.4);
    const tokens = S.market.quote(A, true, cost);
    const pid = S.insertPosition({ token: A, costWei: cost, tokens, dryRun: 0 });
    S.fakePool.tokenBalance.mockResolvedValue(tokens);
    S.fakePool.tokenAllowance.mockResolvedValue(10n ** 40n);
    S.market.setPriceMultiple(A, 0.5); // stop loss

    nextSendIsPending('trade_sell', HASH_SELL);
    expect(await manageOpenPositions(liveCtx())).toMatchObject({ pending: 1, sold: 0 });
    expect(one<Row>('select * from trades')).toMatchObject({ side: 'sell', status: 'sent', amount_out: null, tx_hash: HASH_SELL });
    expect(one<Row>('select status, tokens_left from positions')).toEqual({ status: 'open', tokens_left: tokens.toString() });

    // Next loop: nothing is sent again while the sale is pending.
    vi.mocked(sendTx).mockClear();
    await manageOpenPositions(liveCtx());
    expect(sendTx).not.toHaveBeenCalled();

    const hypeOut = S.hype(0.19);
    receiptOnce('success', [swappedLog(false, tokens, hypeOut, HASH_SELL)]);
    await settlePendingTrades(liveCtx());
    const p = one<Row>('select * from positions');
    expect(p).toMatchObject({ status: 'closed', tokens_left: '0', proceeds_wei: (hypeOut - GAS).toString(), exit_reason: 'stop loss -35%' });
    expect(one<Row>('select status, amount_out from trades')).toEqual({ status: 'confirmed', amount_out: hypeOut.toString() });
    const post = S.fakePublish.mock.calls.find(([k]) => k === 'exit')!;
    expect(post[1]).toBe(`${pid}:${one<Row>('select id from trades').id}`);
    expect(post[2] as ExitPayload).toMatchObject({ reason: 'stop loss -35%', proceedsHype: '0.19', txHash: HASH_SELL, dryRun: false });
    expect((post[2] as ExitPayload).pnlHype).not.toBeNull();
    S.fakePool.tokenBalance.mockResolvedValue(0n);
    S.fakePool.tokenAllowance.mockResolvedValue(0n);
  });

  it('reverted: the sale is dropped and the position is managed again', async () => {
    const cost = S.hype(0.4);
    const tokens = S.market.quote(A, true, cost);
    S.insertPosition({ token: A, costWei: cost, tokens, dryRun: 0 });
    S.fakePool.tokenBalance.mockResolvedValue(tokens);
    S.fakePool.tokenAllowance.mockResolvedValue(10n ** 40n);
    S.market.setPriceMultiple(A, 0.5);
    nextSendIsPending('trade_sell', HASH_SELL);
    await manageOpenPositions(liveCtx());
    receiptOnce('reverted');
    await settlePendingTrades(liveCtx());
    expect(one<Row>('select status from trades')).toEqual({ status: 'failed' });
    expect(one<Row>('select status, tokens_left from positions')).toEqual({ status: 'open', tokens_left: tokens.toString() });
    // Managed again: the stop loss tries a new sale (through the real dry-run send function here).
    vi.mocked(sendTx).mockClear();
    await manageOpenPositions(liveCtx());
    expect(vi.mocked(sendTx).mock.calls.map(([r]) => r.purpose)).toEqual(['trade_sell']);
    S.fakePool.tokenBalance.mockResolvedValue(0n);
    S.fakePool.tokenAllowance.mockResolvedValue(0n);
  });
});
