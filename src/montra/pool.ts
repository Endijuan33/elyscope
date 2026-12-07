/**
 * Pool reads, quotes and transaction builders on top of src/montra/core.ts.
 * Builders only return { to, data, value }: sending is ALWAYS sendTx() in
 * src/sender.ts with a role and a purpose.
 * Docs: docs/montra/pages/15-build-on-montra.md, 19-contract-reference.md, 16-the-anti-snipe-fee.md.
 *
 * As-built notes (checked on chain 2026-12-06):
 * - getPoolInfo returns null only when the lens's tokenView reverts (not a
 *   launch token). An RPC failure throws: that is "unknown", not "not a launch".
 * - The anti-snipe flag compares like with like (CONTEXT note 6) and also
 *   checks earlyBuyFeeUntil against the LATEST BLOCK's timestamp, never the
 *   wall clock (docs page 16). Any of the three opens it.
 * - A sale quoted at an untouched opening price reverts UnexpectedRevert >
 *   WrappedError(hook, afterSwap) > PartialFillRejected, not PastOpening. So a
 *   sale refused with PartialFillRejected or PastOpening is "not sellable yet"
 *   only if a one-token sale is refused the same way (nothing at all is sellable,
 *   the SPEC's "reverting right at the opening price"). If one token sells, the
 *   pool simply cannot absorb this size: an ordinary refusal.
 * - quoteBuy/quoteSell return { ok: false } only for a pool or hook refusal
 *   (reason "refused: <error> ..."); they THROW when the quote cannot be read
 *   (RPC failure: unknown), and on an amount outside uint128.
 * - Launch tokens are the 45-byte EIP-1167 clone of the row's token master,
 *   byte for byte as getCode returns it (HERMES, 0x1de6dc5e...).
 *
 * INTERFACE OWNED BY CORE (keep these names and shapes). Bodies: montra layer.
 */
import { encodeAbiParameters, encodeFunctionData, keccak256, zeroAddress, type Hex } from 'viem';
import { publicClient } from '../chain.js';
import type { Address } from '../config.js';
import { launchFactoryAbi, launchRouterAbi, launchTokenAbi } from './abis/index.js';
import { MONTRA } from './addresses.js';
import { isKnownHook, quoteExactIn, tokenView, type PoolKey, type TokenView, type TxCall } from './core.js';
import { decodeRefusal, isRevertOf, revertDataOf } from './refusal.js';

export interface PoolInfo {
  token: Address;
  poolId: Hex;
  key: PoolKey;
  hook: Address;
  /** registry.isKnownHook(key.hooks). Never accept a pool where this is false. */
  hookKnown: boolean;
  quote: Address;
  quoteIsNative: boolean;
  quoteIsCurrency0: boolean;
  /** Advertised total fee in pips (1e6 = 100%). Tier % = totalFeePips / 1e4. */
  totalFeePips: number;
  effectiveTotalFeePips: number;
  /** What a buy pays now: higher than totalFeePips inside an anti-snipe window. */
  buyFeePips: number;
  buyEffectiveTotalFeePips: number;
  antiSnipeActive: boolean;
  /** Unix seconds, null when the pool has no anti-snipe fee. */
  earlyBuyFeeUntil: number | null;
  feeLocked: boolean;
  stage: number;
  recipient: Address;
  sqrtPriceX96: bigint;
  activeLiquidity: bigint;
  graduationProgressBps: number;
}

export type QuoteResult =
  | { ok: true; amountOut: bigint }
  | { ok: false; reason: string; notSellableYet: boolean };

const UINT128_MAX = (1n << 128n) - 1n;
/** One whole token (every launch token has 18 decimals): the probe for "is anything sellable at all". */
export const SELL_PROBE_TOKENS = 10n ** 18n;
/** Refusals that mean the pool holds too little quote below the price for this sale. */
const SELL_LIQUIDITY_REFUSALS = new Set(['PartialFillRejected', 'PastOpening']);

const eqAddr = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Uniswap v4 PoolId: keccak256(abi.encode(PoolKey)). Pure. */
export function poolIdOf(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { name: 'currency0', type: 'address' },
        { name: 'currency1', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'tickSpacing', type: 'int24' },
        { name: 'hooks', type: 'address' },
      ],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

/**
 * Pure: PoolInfo from a LaunchLens.tokenView result, whether the registry knows
 * its hook, and the latest block's timestamp (unix seconds, the chain's clock).
 */
export function poolInfoFromView(view: TokenView, hookKnown: boolean, latestBlockTimestamp: bigint): PoolInfo {
  const key: PoolKey = {
    currency0: view.key.currency0,
    currency1: view.key.currency1,
    fee: view.key.fee,
    tickSpacing: view.key.tickSpacing,
    hooks: view.key.hooks,
  };
  const quoteIsCurrency0 = view.config.quoteIsCurrency0;
  const quote = quoteIsCurrency0 ? key.currency0 : key.currency1;
  const token = quoteIsCurrency0 ? key.currency1 : key.currency0;
  const until = Number(view.config.earlyBuyFeeUntil);
  const totalFeePips = view.totalFee;
  const effectiveTotalFeePips = Number(view.effectiveTotalFee);
  const buyFeePips = view.buyFee;
  const buyEffectiveTotalFeePips = Number(view.buyEffectiveTotalFee);
  const windowOpenOnChainClock = until > 0 && latestBlockTimestamp < BigInt(until);
  return {
    token,
    poolId: poolIdOf(key),
    key,
    hook: key.hooks,
    hookKnown,
    quote,
    quoteIsNative: eqAddr(quote, zeroAddress),
    quoteIsCurrency0,
    totalFeePips,
    effectiveTotalFeePips,
    buyFeePips,
    buyEffectiveTotalFeePips,
    antiSnipeActive:
      buyFeePips > totalFeePips || buyEffectiveTotalFeePips > effectiveTotalFeePips || windowOpenOnChainClock,
    earlyBuyFeeUntil: until > 0 ? until : null,
    feeLocked: view.config.feeLocked,
    stage: view.config.stage,
    recipient: view.config.recipient,
    sqrtPriceX96: view.sqrtPriceX96,
    activeLiquidity: view.activeLiquidity,
    graduationProgressBps: Number(view.graduationProgressBps),
  };
}

/** Null when `token` is not a Montra launch token (tokenView reverts). Throws on RPC failure (unknown). */
export async function getPoolInfo(token: Address): Promise<PoolInfo | null> {
  let view: TokenView;
  try {
    view = await tokenView(token);
  } catch (e) {
    if (isRevertOf(e, 'tokenView')) return null;
    throw e;
  }
  if (!view.config.exists) return null;
  if (!eqAddr(view.key.currency0, token) && !eqAddr(view.key.currency1, token)) return null;
  const [hookKnown, block] = await Promise.all([
    isKnownHook(view.key.hooks),
    publicClient.getBlock({ blockTag: 'latest' }),
  ]);
  return poolInfoFromView(view, hookKnown, block.timestamp);
}

type Quoted = { result: QuoteResult; refusal: string | null };

async function runQuote(info: PoolInfo, zeroForOne: boolean, amountIn: bigint): Promise<Quoted> {
  if (amountIn <= 0n || amountIn > UINT128_MAX) {
    throw new RangeError(`quote amountIn ${amountIn} is outside 1 to 2^128 - 1`);
  }
  try {
    return { result: { ok: true, amountOut: await quoteExactIn(info.key, zeroForOne, amountIn) }, refusal: null };
  } catch (e) {
    const data = revertDataOf(e);
    // Not a revert (timeout, rate limit, node down): unknown, never a refusal.
    if (data === undefined) throw e;
    const refusal = decodeRefusal(data);
    return { result: { ok: false, reason: `refused: ${refusal.summary}`, notSellableYet: false }, refusal: refusal.name };
  }
}

/** HYPE in -> tokens out, after every fee. ok: false only for a pool or hook refusal; throws on RPC failure. */
export async function quoteBuy(info: PoolInfo, hypeIn: bigint): Promise<QuoteResult> {
  return (await runQuote(info, info.quoteIsCurrency0, hypeIn)).result;
}

/**
 * Tokens in -> HYPE out, after every fee. notSellableYet = reverted at the opening price
 * (nothing at all is sellable yet, see the notes above). Throws on RPC failure.
 */
export async function quoteSell(info: PoolInfo, tokensIn: bigint): Promise<QuoteResult> {
  const zeroForOne = !info.quoteIsCurrency0;
  const first = await runQuote(info, zeroForOne, tokensIn);
  if (first.result.ok || !first.refusal || !SELL_LIQUIDITY_REFUSALS.has(first.refusal)) return first.result;
  let nothingSellable = true;
  if (tokensIn > SELL_PROBE_TOKENS) {
    const probe = await runQuote(info, zeroForOne, SELL_PROBE_TOKENS);
    nothingSellable = !probe.result.ok && probe.refusal !== null && SELL_LIQUIDITY_REFUSALS.has(probe.refusal);
  }
  return {
    ok: false,
    reason: `${first.result.reason}: ${nothingSellable ? 'nothing is sellable yet (no quote below the opening price)' : 'the pool cannot absorb this size'}`,
    notSellableYet: nothingSellable,
  };
}

function swapCall(info: PoolInfo, zeroForOne: boolean, amountIn: bigint, minAmountOut: bigint, recipient: Address, deadline: bigint): Hex {
  return encodeFunctionData({
    abi: launchRouterAbi,
    functionName: 'swapExactIn',
    args: [{ key: info.key, zeroForOne, amountIn, minAmountOut, recipient, deadline }],
  });
}

/** LaunchRouter.swapExactIn buying the token with the quote; value = hypeIn when the quote is native HYPE. */
export function buildBuy(info: PoolInfo, hypeIn: bigint, minTokensOut: bigint, recipient: Address, deadline: bigint): TxCall {
  return {
    to: MONTRA.LaunchRouter,
    data: swapCall(info, info.quoteIsCurrency0, hypeIn, minTokensOut, recipient, deadline),
    value: info.quoteIsNative ? hypeIn : 0n,
  };
}

/** LaunchRouter.swapExactIn selling the token for the quote; no value (needs an approval of the router first). */
export function buildSell(info: PoolInfo, tokensIn: bigint, minHypeOut: bigint, recipient: Address, deadline: bigint): TxCall {
  return {
    to: MONTRA.LaunchRouter,
    data: swapCall(info, !info.quoteIsCurrency0, tokensIn, minHypeOut, recipient, deadline),
    value: 0n,
  };
}

/** ERC-20 approve(spender, amount) on the token. The send function only allows the LaunchRouter as spender. */
export function buildApprove(token: Address, spender: Address, amount: bigint): TxCall {
  return {
    to: token,
    data: encodeFunctionData({ abi: launchTokenAbi, functionName: 'approve', args: [spender, amount] }),
    value: 0n,
  };
}

/** LaunchToken.burn(amount): burns from the caller's own balance. */
export function buildBurn(token: Address, amount: bigint): TxCall {
  return {
    to: token,
    data: encodeFunctionData({ abi: launchTokenAbi, functionName: 'burn', args: [amount] }),
    value: 0n,
  };
}

export async function tokenBalance(token: Address, owner: Address): Promise<bigint> {
  return publicClient.readContract({ address: token, abi: launchTokenAbi, functionName: 'balanceOf', args: [owner] });
}

export async function tokenAllowance(token: Address, owner: Address, spender: Address): Promise<bigint> {
  return publicClient.readContract({ address: token, abi: launchTokenAbi, functionName: 'allowance', args: [owner, spender] });
}

export async function tokenTotalSupply(token: Address): Promise<bigint> {
  return publicClient.readContract({ address: token, abi: launchTokenAbi, functionName: 'totalSupply' });
}

/** The 45-byte EIP-1167 minimal proxy runtime code for `master`, as a launch token's getCode returns it. Pure. */
export function eip1167Code(master: Address): Hex {
  return `0x363d3d373d3d3d363d73${master.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
}

/**
 * True only if the token's code is the EIP-1167 clone of factory.getModuleSet(row.moduleSetId).tokenMaster.
 * The clone must also have a supply (docs: "a clone with a supply is a launch"). Reads the pinned
 * factory proxy. Throws on RPC failure (unknown); a definite answer is { ok, reason }.
 */
export async function verifyLaunchClone(
  token: Address,
  configId: bigint,
): Promise<{ ok: boolean; reason: string; tokenMaster: Address | null }> {
  let row;
  try {
    row = await publicClient.readContract({
      address: MONTRA.LaunchFactory,
      abi: launchFactoryAbi,
      functionName: 'getConfig',
      args: [configId],
    });
  } catch (e) {
    if (isRevertOf(e, 'getConfig')) return { ok: false, reason: `factory.getConfig(${configId}) reverted: no such row`, tokenMaster: null };
    throw e;
  }
  if (!row.exists) return { ok: false, reason: `config ${configId} is not published`, tokenMaster: null };
  const mods = await publicClient.readContract({
    address: MONTRA.LaunchFactory,
    abi: launchFactoryAbi,
    functionName: 'getModuleSet',
    args: [row.moduleSetId],
  });
  if (!mods.exists || eqAddr(mods.tokenMaster, zeroAddress)) {
    return { ok: false, reason: `module set ${row.moduleSetId} is not published`, tokenMaster: null };
  }
  const tokenMaster = mods.tokenMaster;
  const code = await publicClient.getCode({ address: token });
  if (!code || code === '0x') return { ok: false, reason: 'no code at the token address', tokenMaster };
  if (code.toLowerCase() !== eip1167Code(tokenMaster)) {
    return {
      ok: false,
      reason: `runtime code (${(code.length - 2) / 2} bytes) is not the EIP-1167 clone of token master ${tokenMaster}`,
      tokenMaster,
    };
  }
  const supply = await tokenTotalSupply(token);
  if (supply === 0n) return { ok: false, reason: 'an EIP-1167 clone with no supply: never initialized by the factory', tokenMaster };
  return { ok: true, reason: `EIP-1167 clone of token master ${tokenMaster} (module set ${row.moduleSetId})`, tokenMaster };
}

/** Unix-seconds deadline `seconds` from now, as the router wants it. */
export function deadlineIn(seconds: number): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + seconds);
}
