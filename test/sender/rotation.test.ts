/**
 * The wallet rotation purposes of the send function (owner decision 2026-12-07):
 * 'liquidate' (AGENT_OLD sells a token it holds, to itself, through the pinned
 * router under the slippage cap, NOT under neverSellAtLoss) and 'sweep'
 * (AGENT_OLD's HYPE only to the configured AGENT_ADDRESS, never above the
 * balance minus gas). Role AGENT_OLD only; KILL and DRY_RUN apply; every attempt
 * is journaled. Normal trading keeps every guard (trade_sell keeps neverSellAtLoss).
 */
import { writeFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config, type Address } from '../../src/config.js';
import { db } from '../../src/db.js';
import { sendTx, type TxRequest } from '../../src/sender.js';
import * as S from './support.js';

vi.hoisted(() => {
  process.env.AGENT_OLD_ADDRESS = '0x5555555555555555555555555555555555555555';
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

const OLD = '0x5555555555555555555555555555555555555555' as Address;
const A = S.TOKEN_A;

function liquidateReq(token: string, tokensIn: bigint, opts: { min?: bigint; recipient?: Address; role?: TxRequest['role'] } = {}): TxRequest {
  const r = S.sellReq(token, tokensIn, { min: opts.min, recipient: opts.recipient ?? OLD });
  return { ...r, role: opts.role ?? 'AGENT_OLD', purpose: 'liquidate' };
}

const sweepReq = (value: bigint, over: Partial<TxRequest> = {}): TxRequest => ({
  role: 'AGENT_OLD',
  purpose: 'sweep',
  to: S.AGENT,
  value,
  ...over,
});

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  // neverSellAtLoss on, as in production: liquidation must not be bound by it.
  S.resetWorld({ risk: { exits: { neverSellAtLoss: true } } });
  S.market.add(A);
  S.chainState.balances.set(OLD.toLowerCase(), S.hype(1));
});
afterEach(() => S.cleanupWorld());

describe('config', () => {
  it('AGENT_OLD is a wallet role of its own, distinct from AGENT', () => {
    expect(config.wallets.AGENT_OLD).toBe(OLD);
    expect(config.wallets.AGENT).not.toBe(OLD);
  });
});

describe("'liquidate': AGENT_OLD sells to itself through the pinned router", () => {
  it('a full sale is simulated in dry-run and journaled with role AGENT_OLD, no cost basis needed', async () => {
    const out = await sendTx(liquidateReq(A, S.hype(1000)));
    expect(out).toMatchObject({ ok: true, status: 'simulated', dryRun: true });
    const row = db().prepare('select role, purpose, status, ref from sends').get();
    expect(row).toEqual({ role: 'AGENT_OLD', purpose: 'liquidate', status: 'simulated', ref: A.toLowerCase() });
  });

  it('is NOT subject to neverSellAtLoss (a trade_sell of the same tokens without a cost basis is refused)', async () => {
    S.market.setPriceMultiple(A, 0.2); // far under any entry
    expect((await sendTx(liquidateReq(A, S.hype(1000)))).status).toBe('simulated');
    const sell = await sendTx(S.sellReq(A, S.hype(1000)));
    expect(sell.reason).toMatch(/never sell at a loss/);
  });

  it('only AGENT_OLD may liquidate, and AGENT_OLD may not trade', async () => {
    expect((await sendTx(liquidateReq(A, S.hype(1000), { role: 'AGENT', recipient: S.AGENT }))).reason).toBe('AGENT may not liquidate');
    expect((await sendTx({ ...S.sellReq(A, S.hype(1000), { recipient: OLD }), role: 'AGENT_OLD' })).reason).toBe('AGENT_OLD may not trade_sell');
    expect((await sendTx({ ...S.buyReq(A, S.hype(0.01), { recipient: OLD }), role: 'AGENT_OLD' })).reason).toBe('AGENT_OLD may not trade_buy');
  });

  it('the proceeds go to AGENT_OLD itself, never to another address (not even the new AGENT)', async () => {
    expect((await sendTx(liquidateReq(A, S.hype(1000), { recipient: S.AGENT }))).reason).toBe('swap output must go to the sending wallet itself');
  });

  it('keeps the slippage cap, the pinned router, the sell direction and a ref that matches', async () => {
    const quoted = S.market.quote(A, false, S.hype(1000));
    expect((await sendTx(liquidateReq(A, S.hype(1000), { min: (quoted * 9_000n) / 10_000n }))).reason).toMatch(/looser than the 1.5% slippage cap/);
    expect((await sendTx({ ...liquidateReq(A, S.hype(1000)), to: S.TOKEN_B })).reason).toBe('swaps only go through the pinned LaunchRouter');
    expect((await sendTx({ ...liquidateReq(A, S.hype(1000)), ref: S.TOKEN_B.toLowerCase() })).reason).toBe('ref does not match the swapped token');
    const buy = { ...S.buyReq(A, S.hype(0.01), { recipient: OLD }), role: 'AGENT_OLD' as const, purpose: 'liquidate' as const };
    expect((await sendTx(buy)).reason).toBe('a sell must swap the token for HYPE');
  });

  it('AGENT_OLD may approve the router (and only the router)', async () => {
    expect((await sendTx({ ...S.approveReq(A), role: 'AGENT_OLD' })).status).toBe('simulated');
    expect((await sendTx({ ...S.approveReq(A, S.AGENT), role: 'AGENT_OLD' })).reason).toBe('approvals may only name the LaunchRouter as spender');
  });
});

describe("'sweep': only to the configured AGENT_ADDRESS, never above balance minus gas", () => {
  it('a sweep to AGENT is simulated and journaled', async () => {
    const out = await sendTx(sweepReq(S.hype(0.9)));
    expect(out).toMatchObject({ ok: true, status: 'simulated' });
    const row = db().prepare('select role, purpose, status, to_addr, value_wei from sends').get();
    expect(row).toEqual({ role: 'AGENT_OLD', purpose: 'sweep', status: 'simulated', to_addr: S.AGENT.toLowerCase(), value_wei: S.hype(0.9).toString() });
  });

  it('refuses every other recipient: BUYBACK, COSTS, AGENT_OLD itself, a token', async () => {
    for (const to of [S.BUYBACK, config.costsAddress!, OLD, A]) {
      expect((await sendTx(sweepReq(S.hype(0.1), { to }))).reason, to).toBe('a sweep only goes to the configured AGENT_ADDRESS');
    }
  });

  it('refuses a value above the balance minus gas, in dry-run too; exactly balance minus gas is allowed', async () => {
    // The gas the transaction is signed with: 1.2x the estimate.
    const gas = ((S.chainState.gas * 12n) / 10n) * S.chainState.gasPrice;
    const out = await sendTx(sweepReq(S.hype(1) - gas + 1n));
    expect(out.status).toBe('refused');
    expect(out.reason).toMatch(/is above the balance 1 HYPE/);
    expect((await sendTx(sweepReq(S.hype(1) - gas))).status).toBe('simulated');
  });

  it('refuses when the balance cannot be read', async () => {
    S.fakePublicClient.getBalance.mockRejectedValueOnce(new Error('rpc down'));
    expect((await sendTx(sweepReq(S.hype(0.1)))).reason).toBe('wallet balance unknown: a sweep needs the real balance');
  });

  it('refuses calldata, a zero amount, and every role but AGENT_OLD', async () => {
    expect((await sendTx(sweepReq(S.hype(0.1), { data: '0x1234' }))).reason).toBe('a sweep is a plain HYPE transfer');
    expect((await sendTx(sweepReq(0n))).reason).toBe('a sweep moves a positive amount');
    for (const role of ['AGENT', 'BUYBACK', 'DEPLOYER'] as const) {
      expect((await sendTx(sweepReq(S.hype(0.1), { role }))).reason).toBe(`${role} may not sweep`);
    }
  });
});

describe('KILL blocks the rotation purposes too', () => {
  it('liquidate, approve and sweep are refused while KILL exists', async () => {
    writeFileSync(config.killFile, 'test');
    for (const req of [liquidateReq(A, S.hype(1000)), { ...S.approveReq(A), role: 'AGENT_OLD' as const }, sweepReq(S.hype(0.1))]) {
      expect((await sendTx(req)).reason).toBe('KILL file present: no transaction may be sent');
    }
    expect(S.sendsRows().every((r) => r.status === 'refused')).toBe(true);
  });
});
