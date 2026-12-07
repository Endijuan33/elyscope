/**
 * Calldata and role rules inside sendTx(): a trade must go through the pinned
 * router, to the sending wallet, on a HYPE-paired pool with a known hook, with
 * a short deadline and a value that matches; approvals only name the router;
 * the self test only goes to itself. Each case is a tampered transaction.
 */
import { zeroAddress } from 'viem';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TxRequest } from '../../src/sender.js';
import { sendTx } from '../../src/sender.js';
import * as S from './support.js';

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

const A = S.TOKEN_A;
const SIZE = S.hype(0.2);
const OTHER = '0x5555555555555555555555555555555555555555' as const;

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  S.market.add(A);
  S.insertCapital(S.hype(4));
  S.insertSignal(A);
  S.insertCallPost(A);
});
afterEach(() => S.cleanupWorld());

const refused = async (req: TxRequest): Promise<string | undefined> => {
  const out = await sendTx(req);
  expect(out.status).toBe('refused');
  return out.reason;
};

describe('trade calldata', () => {
  it('the untampered buy passes (control)', async () => {
    expect((await sendTx(S.buyReq(A, SIZE))).status).toBe('simulated');
  });

  it('output to another wallet', async () => {
    expect(await refused(S.buyReq(A, SIZE, { recipient: OTHER }))).toBe('swap output must go to the sending wallet itself');
    expect(await refused(S.sellReq(A, S.hype(1000), { recipient: OTHER }))).toBe('swap output must go to the sending wallet itself');
  });

  it('a router other than the pinned LaunchRouter', async () => {
    expect(await refused(S.buyReq(A, SIZE, { to: OTHER }))).toBe('swaps only go through the pinned LaunchRouter');
  });

  it('a registry that names a different router', async () => {
    S.fakeCore.montraAddresses.mockResolvedValueOnce({ ...(await S.fakeCore.montraAddresses()), router: OTHER });
    expect(await refused(S.buyReq(A, SIZE))).toBe('registry router differs from the pinned LaunchRouter: review first');
  });

  it('a pool not paired with native HYPE', async () => {
    expect(await refused(S.buyReq(A, SIZE, { key: { currency0: S.ERC20_QUOTE } }))).toBe('only HYPE-paired pools (native HYPE as currency0)');
  });

  it('a hook the factory never announced', async () => {
    expect(await refused(S.buyReq(A, SIZE, { key: { hooks: OTHER } }))).toBe('pool hook is not one the Montra factory announced');
  });

  it('a buy that is really a sell, and a value that does not match amountIn', async () => {
    expect(await refused(S.buyReq(A, SIZE, { zeroForOne: false }))).toBe('a buy must swap HYPE for the token');
    expect(await refused(S.buyReq(A, SIZE, { value: SIZE + 1n }))).toBe('buy value must equal amountIn');
    expect(await refused({ ...S.sellReq(A, S.hype(1000)), value: 1n })).toBe('a sell carries no value');
  });

  it('a deadline more than 30 minutes out, or already past', async () => {
    expect(await refused(S.buyReq(A, SIZE, { deadlineIn: 3600 }))).toBe('deadline must be within the next 30 minutes');
    expect(await refused(S.buyReq(A, SIZE, { deadlineIn: -10 }))).toBe('deadline must be within the next 30 minutes');
  });

  it('a ref that names another token', async () => {
    expect(await refused({ ...S.buyReq(A, SIZE), ref: S.TOKEN_B })).toBe('ref does not match the swapped token');
  });

  it('calldata that is not a swapExactIn', async () => {
    expect(await refused({ ...S.buyReq(A, SIZE), data: S.approveCalldata(S.ROUTER, 1n) })).toBe('not a swapExactIn() call');
  });

  it('a role that may not trade', async () => {
    expect(await refused({ ...S.buyReq(A, SIZE), role: 'BUYBACK' })).toBe('BUYBACK may not trade_buy');
    expect(await refused({ ...S.buyReq(A, SIZE), role: 'DEPLOYER' })).toBe('DEPLOYER may not trade_buy');
  });
});

describe('approvals and the self test', () => {
  it('an approval may only name the LaunchRouter as spender and carries no value', async () => {
    expect((await sendTx(S.approveReq(A))).status).toBe('simulated');
    expect(await refused(S.approveReq(A, OTHER))).toBe('approvals may only name the LaunchRouter as spender');
    expect(await refused({ ...S.approveReq(A), value: 1n })).toBe('approve carries no value');
  });

  it('the self test is a 0-value empty transaction to the wallet itself', async () => {
    expect(await refused({ ...S.selfTestReq(), to: OTHER })).toBe('self_test must send to its own address');
    expect(await refused({ ...S.selfTestReq(), value: 1n })).toBe('self_test is a 0-value empty transaction');
    expect(await refused({ ...S.selfTestReq(), to: zeroAddress })).toBe('self_test must send to its own address');
    expect((await sendTx(S.selfTestReq())).status).toBe('simulated');
  });
});
