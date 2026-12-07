/**
 * The live branch of the send function's gas rules, simulated hermetically:
 * the startup flag and the in-memory read of the (nonexistent) test .env are
 * stubbed so sendTx believes it may go live. Nothing here can sign or send:
 * no key is held (ELYSCOPE_KEY_ROLES is empty), createWalletClient and
 * privateKeyToAccount are booby-trapped and asserted untouched, every chain
 * call is faked, and no .env file is written.
 *
 * Rule: the gas reserve protects the ability to exit. Calls that spend HYPE
 * must keep balance - value - gas >= reserve; calls that move no value (sell,
 * approve) only need the gas, and live refuses them only when it cannot be paid.
 */
import { createWalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveAllowedNow, sendTx } from '../../src/sender.js';
import * as S from './support.js';

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createWalletClient: vi.fn(() => {
      throw new Error('createWalletClient must never be reached in tests');
    }),
  };
});
vi.mock('viem/accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem/accounts')>();
  return {
    ...actual,
    privateKeyToAccount: vi.fn(() => {
      throw new Error('privateKeyToAccount must never be reached in tests');
    }),
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const envFile = process.env.ELYSCOPE_ENV_FILE;
  const readFileSync = ((path: unknown, ...rest: unknown[]) =>
    envFile && path === envFile ? 'DRY_RUN=false\n' : (actual.readFileSync as (...a: unknown[]) => unknown)(path, ...rest)) as typeof actual.readFileSync;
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

const A = S.TOKEN_A;
const NO_KEY = 'this process does not hold the AGENT key (ELYSCOPE_KEY_ROLES)';

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  S.market.add(A);
  S.insertSignal(A);
  S.insertCallPost(A, undefined, 0); // a live call post
});
afterEach(() => {
  expect(vi.mocked(createWalletClient)).not.toHaveBeenCalled();
  expect(vi.mocked(privateKeyToAccount)).not.toHaveBeenCalled();
  expect(S.sendsRows().every((r) => r.status === 'refused')).toBe(true);
  S.cleanupWorld();
});

const liveBalance = (h: number): void => {
  S.chainState.balances.set(S.AGENT.toLowerCase(), S.hype(h));
};

describe('live (simulated): gas reserve and gas', () => {
  it('the stubs put the sender in live mode', () => {
    expect(liveAllowedNow()).toBe(true);
  });

  it('(3) a live sell that cannot pay the gas is refused', async () => {
    liveBalance(0.0001); // gas is 200k x 1 gwei = 0.0002 HYPE
    const out = await sendTx(S.sellReq(A, S.hype(1000)));
    expect(out).toMatchObject({ ok: false, status: 'refused', dryRun: false });
    expect(out.reason).toBe('balance 0.0001 HYPE cannot pay the gas (0.0002 HYPE)');
  });

  it('a live sell under the reserve but able to pay the gas passes every limit (and stops only because no key is held)', async () => {
    liveBalance(0.05);
    const out = await sendTx(S.sellReq(A, S.hype(1000)));
    expect(out.reason).toBe(NO_KEY);
    expect(S.fakePublicClient.call).toHaveBeenCalledTimes(1); // it reached the live simulation
  });

  it('(1) a live buy that would dip under the reserve is refused', async () => {
    S.insertCapital(S.hype(0.45), 0);
    liveBalance(0.45);
    const out = await sendTx(S.buyReq(A, S.capWei(10)));
    expect(out.reason).toBe('balance 0.45 HYPE minus value and gas would fall under the 0.1 HYPE reserve');
  });

  it('a live buy needs a live call post: a printed (POST_DRY_RUN) call is not enough', async () => {
    S.insertCapital(S.hype(4), 0);
    liveBalance(4);
    S.insertCallPost(S.TOKEN_B, undefined, 1);
    S.insertSignal(S.TOKEN_B);
    S.market.add(S.TOKEN_B);
    expect((await sendTx(S.buyReq(S.TOKEN_B, S.hype(0.1)))).reason).toBe('no live call post: the call must go out before the buy');
    expect((await sendTx(S.buyReq(A, S.hype(0.1)))).reason).toBe(NO_KEY);
  });
});
