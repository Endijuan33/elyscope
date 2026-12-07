import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/chain.js', async () => (await import('./helpers/fake-rpc.js')).chainModule());

import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeErrorResult,
  encodeFunctionResult,
  erc20Abi,
  type Hex,
} from 'viem';
import {
  launchFactoryAbi,
  launchHookAbi,
  launchLensAbi,
  launchRouterAbi,
  launchTokenAbi,
  poolManagerAbi,
} from '../../src/montra/abis/index.js';
import { MONTRA } from '../../src/montra/addresses.js';
import { decodeSwap, type TokenView } from '../../src/montra/core.js';
import {
  buildApprove,
  buildBurn,
  buildBuy,
  buildSell,
  eip1167Code,
  getPoolInfo,
  poolIdOf,
  poolInfoFromView,
  quoteBuy,
  quoteSell,
  SELL_PROBE_TOKENS,
  tokenAllowance,
  tokenBalance,
  tokenTotalSupply,
  verifyLaunchClone,
  type PoolInfo,
} from '../../src/montra/pool.js';
import { fake, fixture, installRegistry, revert, rpcError } from './helpers/fake-rpc.js';

interface Capture {
  tokenView_hermes: Hex;
  tokenView_opening: { token: Hex; data: Hex };
  tokenView_window: { token: Hex; data: Hex; blockTimestamp: string };
  opening_sell: { raw: Hex };
  code_hermes: Hex;
  code_splitter: Hex;
  getConfig_3: Hex;
  getModuleSet_0: Hex;
}
const cap = fixture<Capture>('chain/capture.json');
const apiHermes = fixture<{ poolId: string; config: { id: number } }>('api/token_hermes.json');

const HERMES = '0x1de6dc5e51967671bbc85244a5ce29aef141b7d9';
const HERMES_SPLITTER = '0x3ebd5cfb130cbf604847f530197c9ffd5d505062';
const TOKEN_MASTER = '0x10B0292Fb853966d3039D80BbEF98B1A9507F55F';
const AGENT = '0x1111111111111111111111111111111111111111';

const decodeView = (data: Hex): TokenView => decodeFunctionResult({ abi: launchLensAbi, functionName: 'tokenView', data });
const hermesView = decodeView(cap.tokenView_hermes);
const windowView = decodeView(cap.tokenView_window.data);
const openingView = decodeView(cap.tokenView_opening.data);

const refusal = (name: 'PastOpening' | 'PartialFillRejected' | 'UnknownPool'): Hex =>
  encodeErrorResult({
    abi: launchRouterAbi,
    errorName: 'UnexpectedRevert',
    args: [
      encodeErrorResult({
        abi: poolManagerAbi,
        errorName: 'WrappedError',
        args: [MONTRA.LaunchHook, '0xb47b2fb1', encodeErrorResult({ abi: launchHookAbi, errorName: name }), '0xa9e35b2f'],
      }),
    ],
  });

/** Lens answers tokenView from these raw results, and reverts with no data for anything else. */
function installLens(views: Record<string, Hex>): void {
  fake.onRaw(MONTRA.LaunchLens, launchLensAbi, 'tokenView', (data) => {
    const { args } = decodeFunctionData({ abi: launchLensAbi, data });
    return views[String(args[0]).toLowerCase()] ?? revert('0x');
  });
}

type QuoteCall = { zeroForOne: boolean; amountIn: bigint };
/** Router answers quoteExactIn through `answer`, recording every call. */
function installRouter(answer: (c: QuoteCall) => bigint | Hex): QuoteCall[] {
  const calls: QuoteCall[] = [];
  fake.on(MONTRA.LaunchRouter, launchRouterAbi, 'quoteExactIn', (args) => {
    const c = { zeroForOne: args[1] as boolean, amountIn: args[2] as bigint };
    calls.push(c);
    const out = answer(c);
    if (typeof out === 'string') revert(out);
    return out;
  });
  return calls;
}

beforeEach(() => {
  fake.reset();
  installRegistry();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('poolInfoFromView (pure)', () => {
  it('maps a real tokenView (HERMES, 5% splitter pool) field by field', () => {
    const info = poolInfoFromView(hermesView, true, 1_796_592_000n);
    expect(info.token.toLowerCase()).toBe(HERMES);
    expect(info.poolId).toBe(apiHermes.poolId);
    expect(info.poolId).toBe(poolIdOf(info.key));
    expect(info.hook).toBe(MONTRA.LaunchHook);
    expect(info.hookKnown).toBe(true);
    expect(info.quote).toBe('0x0000000000000000000000000000000000000000');
    expect(info.quoteIsNative).toBe(true);
    expect(info.quoteIsCurrency0).toBe(true);
    // Captured after HERMES's LP fee switched on: the effective figures compound it (h + lp - h*lp/1e6),
    // a hair under the total. Comparing like with like keeps that from looking like an anti-snipe premium.
    expect(info.totalFeePips).toBe(50_000);
    expect(info.effectiveTotalFeePips).toBe(49_600);
    expect(info.buyFeePips).toBe(50_000);
    expect(info.buyEffectiveTotalFeePips).toBe(49_600);
    expect(info.antiSnipeActive).toBe(false);
    expect(info.earlyBuyFeeUntil).toBeNull();
    expect(info.feeLocked).toBe(true);
    expect(info.recipient.toLowerCase()).toBe(HERMES_SPLITTER);
    expect(info.graduationProgressBps).toBe(10_000);
    expect(info.sqrtPriceX96).toBe(hermesView.sqrtPriceX96);
    expect(info.activeLiquidity).toBe(hermesView.activeLiquidity);
    expect(typeof info.stage).toBe('number');
  });

  it('flags a real open anti-snipe window (buy fee 72.49% on a 2% pool)', () => {
    const ts = BigInt(cap.tokenView_window.blockTimestamp);
    const info = poolInfoFromView(windowView, true, ts);
    expect(info.buyFeePips).toBeGreaterThan(info.totalFeePips);
    expect(info.totalFeePips).toBe(20_000);
    expect(info.earlyBuyFeeUntil).toBe(windowView.config.earlyBuyFeeUntil);
    expect(BigInt(info.earlyBuyFeeUntil!)).toBeGreaterThan(ts);
    expect(info.antiSnipeActive).toBe(true);
  });

  it('compares buyEffectiveTotalFee with effectiveTotalFee on its own (like with like)', () => {
    const v = { ...hermesView, buyEffectiveTotalFee: hermesView.effectiveTotalFee + 1n };
    expect(poolInfoFromView(v, true, 0n).antiSnipeActive).toBe(true);
  });

  it('uses the latest block time against earlyBuyFeeUntil, never the wall clock', () => {
    const until = BigInt(windowView.config.earlyBuyFeeUntil);
    // Same fees on both sides, so only the clock can open the window.
    const flat = { ...windowView, buyFee: windowView.totalFee, buyEffectiveTotalFee: windowView.effectiveTotalFee };
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Number(until + 3600n) * 1000)); // wall clock says the window is long over
    expect(poolInfoFromView(flat, true, until - 1n).antiSnipeActive).toBe(true);
    vi.setSystemTime(new Date(0)); // wall clock says it has not started
    expect(poolInfoFromView(flat, true, until).antiSnipeActive).toBe(false);
  });

  it('reports an unknown hook as such', () => {
    expect(poolInfoFromView(hermesView, false, 0n).hookKnown).toBe(false);
  });
});

describe('getPoolInfo', () => {
  it('reads tokenView through the registry lens, the hook list and the latest block', async () => {
    installLens({ [HERMES]: cap.tokenView_hermes });
    fake.headTimestamp = 1_796_592_000n;
    const info = await getPoolInfo(HERMES);
    expect(info).not.toBeNull();
    expect(info!.hookKnown).toBe(true);
    expect(info!.poolId).toBe(apiHermes.poolId);
    expect(fake.requests.some((r) => r.method === 'eth_getBlockByNumber')).toBe(true);
  });

  it("takes the window's end from the latest block's timestamp, not the wall clock", async () => {
    const until = BigInt(windowView.config.earlyBuyFeeUntil);
    const flat = { ...windowView, buyFee: windowView.totalFee, buyEffectiveTotalFee: windowView.effectiveTotalFee };
    const token = cap.tokenView_window.token.toLowerCase() as Hex;
    installLens({ [token]: encodeFunctionResult({ abi: launchLensAbi, functionName: 'tokenView', result: flat }) });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Number(until + 3600n) * 1000));
    fake.headTimestamp = until - 1n;
    expect((await getPoolInfo(token))!.antiSnipeActive).toBe(true);
    vi.setSystemTime(new Date(0));
    fake.headTimestamp = until;
    expect((await getPoolInfo(token))!.antiSnipeActive).toBe(false);
  });

  it('returns null when the lens reverts (not a launch token)', async () => {
    installLens({});
    expect(await getPoolInfo('0x2222222222222222222222222222222222222222')).toBeNull();
  });

  it('throws on an RPC failure instead of calling the token "not a launch"', async () => {
    installLens({ [HERMES]: cap.tokenView_hermes });
    fake.failCallsTo.set(MONTRA.LaunchLens.toLowerCase(), 1);
    await expect(getPoolInfo(HERMES)).rejects.toThrow();
  });
});

describe('quotes', () => {
  const hermes: PoolInfo = poolInfoFromView(hermesView, true, 0n);
  const opening: PoolInfo = poolInfoFromView(openingView, true, 0n);

  it('a buy swaps from the quote side (zeroForOne = quoteIsCurrency0), a sell the other way', async () => {
    const calls = installRouter(() => 777n);
    expect(await quoteBuy(hermes, 10n ** 16n)).toEqual({ ok: true, amountOut: 777n });
    expect(await quoteSell(hermes, 5n * 10n ** 18n)).toEqual({ ok: true, amountOut: 777n });
    expect(calls).toEqual([
      { zeroForOne: true, amountIn: 10n ** 16n },
      { zeroForOne: false, amountIn: 5n * 10n ** 18n },
    ]);
  });

  it('a sale at the untouched opening price is "not sellable yet" (real refusal, probe refused too)', async () => {
    const calls = installRouter(() => cap.opening_sell.raw);
    const r = await quoteSell(opening, 10n ** 24n);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.notSellableYet).toBe(true);
    expect(r.reason).toMatch(/^refused: PartialFillRejected \(hook afterSwap\): nothing is sellable yet/);
    expect(calls.map((c) => c.amountIn)).toEqual([10n ** 24n, SELL_PROBE_TOKENS]);
  });

  it('a sale too big for the pool is an ordinary refusal when one token still sells', async () => {
    installRouter((c) => (c.amountIn > SELL_PROBE_TOKENS ? refusal('PartialFillRejected') : 40_000_000_000n));
    const r = await quoteSell(hermes, 10n ** 27n);
    expect(r).toMatchObject({ ok: false, notSellableYet: false });
    if (!r.ok) expect(r.reason).toMatch(/cannot absorb this size/);
  });

  it('PastOpening with nothing sellable is "not sellable yet"; a dust-sized refusal needs no probe', async () => {
    const calls = installRouter(() => refusal('PastOpening'));
    const r = await quoteSell(opening, SELL_PROBE_TOKENS);
    expect(r).toMatchObject({ ok: false, notSellableYet: true });
    expect(calls).toHaveLength(1);
  });

  it('any other refusal is a refusal, never "not sellable yet"', async () => {
    installRouter(() => refusal('UnknownPool'));
    const r = await quoteSell(hermes, 10n ** 20n);
    expect(r).toEqual({ ok: false, reason: 'refused: UnknownPool (hook afterSwap)', notSellableYet: false });
  });

  it('an RPC failure throws (unknown), it is never returned as a refusal', async () => {
    installRouter(() => 1n);
    fake.failCallsTo.set(MONTRA.LaunchRouter.toLowerCase(), 1);
    await expect(quoteBuy(hermes, 10n ** 16n)).rejects.toThrow();
    // A probe that cannot be read is unknown too: whether anything sells cannot be told.
    let n = 0;
    fake.onRaw(MONTRA.LaunchRouter, launchRouterAbi, 'quoteExactIn', () => {
      n++;
      if (n === 1) revert(refusal('PartialFillRejected'));
      throw rpcError(-32603, 'upstream request timed out');
    });
    await expect(quoteSell(hermes, 10n ** 24n)).rejects.toThrow();
    expect(n).toBe(2);
  });

  it('throws on amounts outside uint128 without calling the chain', async () => {
    const calls = installRouter(() => 1n);
    await expect(quoteBuy(hermes, 0n)).rejects.toThrow(RangeError);
    await expect(quoteSell(hermes, 1n << 128n)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe('builders (decoded back)', () => {
  const info = poolInfoFromView(hermesView, true, 0n);
  const deadline = 1_796_592_300n;

  it('buildBuy: LaunchRouter.swapExactIn from HYPE, value = amountIn', () => {
    const tx = buildBuy(info, 10n ** 17n, 123n, AGENT, deadline);
    expect(tx.to).toBe(MONTRA.LaunchRouter);
    expect(tx.value).toBe(10n ** 17n);
    const s = decodeSwap(tx.data);
    expect(s).toEqual({
      key: info.key,
      zeroForOne: true,
      amountIn: 10n ** 17n,
      minAmountOut: 123n,
      recipient: AGENT,
      deadline,
    });
  });

  it('buildSell: the token for HYPE, no value', () => {
    const tx = buildSell(info, 5n * 10n ** 24n, 9n, AGENT, deadline);
    expect(tx.to).toBe(MONTRA.LaunchRouter);
    expect(tx.value).toBe(0n);
    expect(decodeSwap(tx.data)).toMatchObject({ zeroForOne: false, amountIn: 5n * 10n ** 24n, minAmountOut: 9n, recipient: AGENT });
  });

  it('buildApprove and buildBurn call the token itself', () => {
    const approve = buildApprove(HERMES, MONTRA.LaunchRouter, 42n);
    expect(approve.to).toBe(HERMES);
    expect(approve.value).toBe(0n);
    expect(decodeFunctionData({ abi: erc20Abi, data: approve.data })).toEqual({ functionName: 'approve', args: [MONTRA.LaunchRouter, 42n] });
    const burn = buildBurn(HERMES, 1000n);
    expect(burn.to).toBe(HERMES);
    expect(burn.value).toBe(0n);
    expect(decodeFunctionData({ abi: launchTokenAbi, data: burn.data })).toEqual({ functionName: 'burn', args: [1000n] });
  });
});

describe('token reads', () => {
  it('balanceOf, allowance and totalSupply through the LaunchToken ABI', async () => {
    fake.on(HERMES, launchTokenAbi, 'balanceOf', ([owner]) => (String(owner).toLowerCase() === AGENT ? 5n : 0n));
    fake.on(HERMES, launchTokenAbi, 'allowance', () => 6n);
    fake.on(HERMES, launchTokenAbi, 'totalSupply', () => 10n ** 27n);
    expect(await tokenBalance(HERMES, AGENT)).toBe(5n);
    expect(await tokenAllowance(HERMES, AGENT, MONTRA.LaunchRouter)).toBe(6n);
    expect(await tokenTotalSupply(HERMES)).toBe(10n ** 27n);
  });
});

describe('verifyLaunchClone', () => {
  function installFactory(): void {
    fake.onRaw(MONTRA.LaunchFactory, launchFactoryAbi, 'getConfig', (data) => {
      const { args } = decodeFunctionData({ abi: launchFactoryAbi, data });
      if (args?.[0] !== 3n) revert(encodeErrorResult({ abi: launchFactoryAbi, errorName: 'InvalidConfigId' }));
      return cap.getConfig_3;
    });
    fake.onRaw(MONTRA.LaunchFactory, launchFactoryAbi, 'getModuleSet', () => cap.getModuleSet_0);
  }

  it('the real HERMES code is the 45-byte EIP-1167 clone of the token master', () => {
    expect(eip1167Code(TOKEN_MASTER)).toBe(cap.code_hermes.toLowerCase());
  });

  it('ok for a real launch token with a supply', async () => {
    installFactory();
    fake.codes.set(HERMES, cap.code_hermes);
    fake.on(HERMES, launchTokenAbi, 'totalSupply', () => 10n ** 27n);
    const r = await verifyLaunchClone(HERMES, BigInt(apiHermes.config.id));
    expect(r.ok).toBe(true);
    expect(r.tokenMaster).toBe(TOKEN_MASTER);
  });

  it('fails a clone of another master, a contract with other code, and an address with no code', async () => {
    installFactory();
    fake.codes.set(HERMES, cap.code_splitter);
    expect((await verifyLaunchClone(HERMES, 3n)).ok).toBe(false);
    fake.codes.set(HERMES, `${cap.code_hermes}00` as Hex);
    expect((await verifyLaunchClone(HERMES, 3n)).ok).toBe(false);
    fake.codes.delete(HERMES);
    const none = await verifyLaunchClone(HERMES, 3n);
    expect(none).toEqual({ ok: false, reason: 'no code at the token address', tokenMaster: TOKEN_MASTER });
  });

  it('fails a clone with no supply (never initialized by the factory)', async () => {
    installFactory();
    fake.codes.set(HERMES, cap.code_hermes);
    fake.on(HERMES, launchTokenAbi, 'totalSupply', () => 0n);
    expect((await verifyLaunchClone(HERMES, 3n)).ok).toBe(false);
  });

  it('a row the factory does not have is a definite fail, an RPC failure throws', async () => {
    installFactory();
    expect(await verifyLaunchClone(HERMES, 9999n)).toMatchObject({ ok: false, tokenMaster: null });
    fake.failCallsTo.set(MONTRA.LaunchFactory.toLowerCase(), 1);
    await expect(verifyLaunchClone(HERMES, 3n)).rejects.toThrow();
  });
});
