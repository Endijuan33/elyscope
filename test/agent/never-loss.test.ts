/**
 * The exit loop at sale time (owner rule: never ever sell at a loss), the gas
 * of every exit attempt, unfinished exits under a changed config, and the HYPE
 * cap on the buy path. Real dry-run send function behind a spy, fake chain and
 * Montra layer, fake poster; live cases answer from a mocked send function.
 * Nothing is sent.
 */
import { decodeFunctionData, type Hex } from 'viem';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TickContext } from '../../src/agent/context.js';
import { clearDisabledExits, manageOpenPositions } from '../../src/agent/exit-loop.js';
import { resetAgentCachesForTest, tick } from '../../src/agent/loop.js';
import { savePendingSale, settlePendingTrades } from '../../src/agent/pending.js';
import { db, kvGet, kvSet, now } from '../../src/db.js';
import { launchRouterAbi } from '../../src/montra/abis/index.js';
import { minOut } from '../../src/montra/core.js';
import type { Risk } from '../../src/risk.js';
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
const COST = S.hype(0.4);
const GAS_PER_TX = 1_000_000_000n * 400_000n; // gas price x AGENT_PARAMS.gasUnitsPerTx
type Row = Record<string, string | number | null>;
const one = <T>(sql: string, ...p: unknown[]): T => db().prepare(sql).get(...p) as T;
const sendCalls = (purpose: TxRequest['purpose']): TxRequest[] =>
  vi.mocked(sendTx).mock.calls.map(([r]) => r).filter((r) => r.purpose === purpose);
const lastExit = (): Row => one<Row>(`select action, reason from decisions where stage = 'exit' order by id desc limit 1`);

const ctx = (risk: Risk, dryRun = true): TickContext => ({ now: now(), dryRun, risk, agent: S.AGENT, price: { usd: 25, source: 'test fixed price', at: Date.now() } });

function openPosition(dryRun = 1, openedAt = now()): { id: number; tokens: bigint } {
  const tokens = S.market.quote(A, true, COST);
  return { id: S.insertPosition({ token: A, costWei: COST, tokens, dryRun, openedAt }), tokens };
}

let realSendTx: typeof sendTx;
beforeAll(async () => {
  S.quietLogs();
  realSendTx = (await vi.importActual<typeof import('../../src/sender.js')>('../../src/sender.js')).sendTx;
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sendTx).mockImplementation(realSendTx);
  S.useFixedClock();
  S.resetWorld();
  resetAgentCachesForTest();
  S.market.add(A);
});
afterEach(() => {
  S.fakePool.tokenBalance.mockResolvedValue(0n);
  S.fakePool.tokenAllowance.mockResolvedValue(0n);
  S.fakePublicClient.getTransactionReceipt.mockReset();
  S.cleanupWorld();
});

describe('H1 + (a): the sale itself is checked against entry after slippage and gas', () => {
  const NEVER = (): Risk => S.setRisk({ exits: { neverSellAtLoss: true } });

  it('the price falls while the approval confirms: the fresh quote is under entry, so the sale is held (nothing sold)', async () => {
    const risk = NEVER();
    openPosition(1, now() - 49 * 3600); // the 48 h time stop is due
    S.market.setPriceMultiple(A, 1.2);
    vi.mocked(sendTx).mockImplementationOnce(async (req) => {
      expect(req.purpose).toBe('approve');
      S.market.setPriceMultiple(A, 0.5);
      return realSendTx(req);
    });
    await manageOpenPositions(ctx(risk));
    expect(sendCalls('approve')).toHaveLength(1);
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(lastExit()).toMatchObject({ action: 'hold' });
    expect(String(lastExit().reason)).toMatch(/^time stop 48h: never sell at a loss: the worst allowed fill .* HYPE minus gas .* HYPE is under the entry value .* holding$/);
    expect(one<Row>('select status from positions')).toEqual({ status: 'open' });
  });

  it('a quote just above entry is not enough: the worst allowed fill (slippage) minus gas must cover it, checked before any approval', async () => {
    const risk = NEVER();
    openPosition(1, now() - 49 * 3600);
    S.market.setPriceMultiple(A, 1.01 / (0.98 * 0.98)); // sell quote ~1.01x of entry after the fees both ways
    await manageOpenPositions(ctx(risk));
    expect(sendCalls('approve')).toHaveLength(0); // no approval gas spent on a sale that is held
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(String(lastExit().reason)).toMatch(/never sell at a loss: the worst allowed fill/);
  });

  it('minOut is floored at entry + gas and the cost basis goes to the send function', async () => {
    const risk = NEVER();
    const { id, tokens } = openPosition(1, now() - 49 * 3600);
    S.market.setPriceMultiple(A, 1.2);
    await manageOpenPositions(ctx(risk));
    const [sell] = sendCalls('trade_sell');
    expect(sell!.costBasis).toEqual({ positionId: id, costWei: COST, tokensBought: tokens });
    const args = decodeFunctionData({ abi: launchRouterAbi, data: sell!.data! }).args![0] as { amountIn: bigint; minAmountOut: bigint };
    const floor = (args.amountIn * COST + tokens - 1n) / tokens + 2n * GAS_PER_TX; // approve + sell
    expect(args.minAmountOut >= floor).toBe(true);
    expect(args.minAmountOut).toBe(minOut(S.market.quote(A, false, args.amountIn), risk.slippageBps));
    expect(one<Row>('select status from positions')).toEqual({ status: 'closed' });
  });
});

describe('(b): the gas of every exit attempt is charged to the position', () => {
  const H_AP = `0x${'a1'.repeat(32)}` as Hex;
  const H_SELL = `0x${'5e'.repeat(32)}` as Hex;
  const GAS = 100_000n * 1_000_000_000n; // each receipt: 100k gas at 1 gwei

  function liveWorld(): { risk: Risk; tokens: bigint; id: number } {
    const risk = S.setRisk();
    const { id, tokens } = openPosition(0);
    S.fakePool.tokenBalance.mockResolvedValue(tokens);
    S.market.setPriceMultiple(A, 0.5); // stop loss -35% (neverSellAtLoss off here)
    S.fakePublicClient.getTransactionReceipt.mockResolvedValue({ status: 'success', gasUsed: 100_000n, effectiveGasPrice: 1_000_000_000n, logs: [] } as never);
    return { risk, tokens, id };
  }
  const answer = (out: Partial<TxOutcome>): TxOutcome => ({ ok: true, status: 'confirmed', dryRun: false, sendId: 1, ...out }) as TxOutcome;

  it('keeps the live position open when its sale returns a simulation', async () => {
    const { risk, id, tokens } = liveWorld();
    S.fakePool.tokenAllowance.mockResolvedValue(tokens);
    vi.mocked(sendTx).mockResolvedValueOnce(answer({ status: 'simulated', dryRun: true, amountOut: S.hype(0.19) }));

    expect(await manageOpenPositions(ctx(risk, false))).toMatchObject({ sold: 0, refused: 1 });
    expect(one<Row>('select status, tokens_left, proceeds_wei from positions where id = ?', id)).toEqual({ status: 'open', tokens_left: tokens.toString(), proceeds_wei: '0' });
    expect(one('select status from trades where side = ?', 'sell')).toBeUndefined();
  });

  it('an approval followed by a reverted sale: both gas fees are added to the cost', async () => {
    const { risk } = liveWorld();
    vi.mocked(sendTx).mockImplementation(async (req) =>
      req.purpose === 'approve' ? answer({ txHash: H_AP }) : answer({ ok: false, status: 'failed', txHash: H_SELL, reason: 'reverted on chain' }),
    );
    await manageOpenPositions(ctx(risk, false));
    expect(one<Row>('select cost_wei, status from positions')).toEqual({ cost_wei: (COST + 2n * GAS).toString(), status: 'open' });
    expect(one<Row>(`select status from trades where side = 'sell'`)).toEqual({ status: 'failed' });
  });

  it('an approval whose sale is then refused (quote refused after the approval): its gas is added to the cost', async () => {
    const { risk } = liveWorld();
    vi.mocked(sendTx).mockImplementation(async (req) => {
      S.market.get(A).failSell = 'PartialFillRejected';
      return answer({ txHash: req.purpose === 'approve' ? H_AP : H_SELL });
    });
    await manageOpenPositions(ctx(risk, false));
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(one<Row>('select cost_wei from positions')).toEqual({ cost_wei: (COST + GAS).toString() });
  });

  it('a sale that goes through: the approval in the cost, the sale gas off the proceeds, nothing counted twice', async () => {
    const { risk } = liveWorld();
    const out = S.hype(0.19);
    vi.mocked(sendTx).mockImplementation(async (req) => answer({ txHash: req.purpose === 'approve' ? H_AP : H_SELL, amountOut: req.purpose === 'trade_sell' ? out : undefined }));
    await manageOpenPositions(ctx(risk, false));
    const p = one<Row>('select status, cost_wei, proceeds_wei from positions');
    expect(p).toEqual({ status: 'closed', cost_wei: (COST + GAS).toString(), proceeds_wei: (out - GAS).toString() });
  });

  it('a pending sale that reverts: its gas is added to the cost when it settles', async () => {
    const { risk, id, tokens } = liveWorld();
    S.fakePool.tokenAllowance.mockResolvedValue(10n ** 40n);
    vi.mocked(sendTx).mockImplementationOnce(async () => ({ ok: false, status: 'sent', dryRun: false, txHash: H_SELL, sendId: 3, reason: 'sent, no receipt' }));
    await manageOpenPositions(ctx(risk, false));
    expect(one<Row>(`select status from trades where side = 'sell'`)).toEqual({ status: 'sent' });
    S.fakePublicClient.getTransactionReceipt.mockResolvedValueOnce({ status: 'reverted', gasUsed: 100_000n, effectiveGasPrice: 1_000_000_000n, logs: [] } as never);
    await settlePendingTrades(ctx(risk, false));
    expect(one<Row>('select cost_wei, tokens_left, status from positions where id = ?', id)).toEqual({ cost_wei: (COST + GAS).toString(), tokens_left: tokens.toString(), status: 'open' });
  });

  it('a legacy pending sale that still carries its approval gas: charged once when it reverts', async () => {
    const { risk, id } = liveWorld();
    const tradeId = Number(
      db()
        .prepare(`insert into trades (position_id, token, side, at, dry_run, amount_in, min_out, tx_hash, status) values (?, ?, 'sell', ?, 0, '1', '1', ?, 'sent')`)
        .run(id, A.toLowerCase(), now(), H_SELL).lastInsertRowid,
    );
    savePendingSale(id, { tradeId, close: true, exitReason: 'x', label: 'x', kind: null, tpHit: [], peakValueWei: null, partOfExit: false, approveGasWei: '7' });
    S.fakePublicClient.getTransactionReceipt.mockResolvedValueOnce({ status: 'reverted', gasUsed: 100_000n, effectiveGasPrice: 1_000_000_000n, logs: [] } as never);
    await settlePendingTrades(ctx(risk, false));
    expect(one<Row>('select cost_wei from positions where id = ?', id)).toEqual({ cost_wei: (COST + GAS + 7n).toString() });
  });
});

describe('L1: unfinished exits under a changed config', () => {
  const exiting = (id: number, kind: string): void => kvSet(`agent:exiting:${id}`, JSON.stringify({ kind, label: kind, reason: 'test' }));

  it('on start, exits whose rule is now off are cleared; others are kept', () => {
    const risk = S.riskWith({ exits: { stopLossPct: null, trailingStopPct: null, liquidityBreakPct: 30, timeStopHours: null } });
    exiting(1, 'stop_loss');
    exiting(2, 'trailing_stop');
    exiting(3, 'time_stop');
    exiting(4, 'liquidity_break');
    kvSet('agent:exiting:5', 'not json');
    expect(clearDisabledExits(risk.exits)).toBe(4);
    expect(db().prepare(`select k from kv where k like 'agent:exiting:%'`).all()).toEqual([{ k: 'agent:exiting:4' }]);
  });

  it('an unfinished stop loss is not finished once the stop loss is off (the position is just held)', async () => {
    const risk = S.setRisk({ exits: { stopLossPct: null } });
    const { id } = openPosition();
    exiting(id, 'stop_loss');
    S.market.setPriceMultiple(A, 1.1);
    await manageOpenPositions(ctx(risk));
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(kvGet(`agent:exiting:${id}`)).toBeUndefined();
  });

  it('an unfinished exit never sells the moonbag share', async () => {
    const risk = S.setRisk({ exits: { moonbagPct: 10 } });
    const { id, tokens } = openPosition();
    exiting(id, 'liquidity_break');
    S.market.setPriceMultiple(A, 1.1);
    await manageOpenPositions(ctx(risk));
    const p = one<Row>('select status, tokens_left from positions');
    expect(p).toMatchObject({ status: 'closed' });
    expect(BigInt(p.tokens_left as string)).toBe((tokens * 1000n) / 10_000n);
    expect(String(one<Row>('select exit_reason from positions').exit_reason)).toMatch(/moonbag kept/);
  });
});

describe('M1 on the buy path: sized under maxTradeHype, and no call for a buy the price check refuses', () => {
  it('the agent sizes at most maxTradeHype even when the USD cap allows more', async () => {
    S.setRisk({ maxTradeHype: 0.2 });
    S.insertSignal(A);
    await tick();
    expect(one<Row>(`select amount_in from trades where side = 'buy'`)).toEqual({ amount_in: S.hype(0.2).toString() });
  });

  it('an insane HYPE/USD price: refused before the call goes out', async () => {
    S.setPrice(5000);
    S.insertCapital(S.hype(4));
    S.insertSignal(A);
    await tick();
    expect(S.fakePublish.mock.calls.filter(([k]) => k === 'call')).toHaveLength(0);
    expect(sendCalls('trade_buy')).toHaveLength(0);
    const last = one<Row>(`select stage, action, reason from decisions where token = ? order by id desc limit 1`, A.toLowerCase());
    expect(last).toMatchObject({ stage: 'risk', action: 'refused' });
    expect(String(last.reason)).toMatch(/outside the sane range 5\.\.1000/);
  });
});
