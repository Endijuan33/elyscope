/**
 * Minimal Montra primitives shared by the send function and the montra layer:
 * registry lookups, the known-hook list, tokenView, quoteExactIn, and router
 * calldata decoding. Read-only. Core-owned: the montra layer builds on it.
 */
import { decodeFunctionData, stringToHex, zeroAddress, type Hex } from 'viem';
import { publicClient } from '../chain.js';
import type { Address } from '../config.js';
import { MONTRA } from './addresses.js';
import { launchLensAbi, launchpadRegistryAbi, launchRouterAbi } from './abis/index.js';

export const NATIVE: Address = zeroAddress;

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface SwapArgs {
  key: PoolKey;
  zeroForOne: boolean;
  amountIn: bigint;
  minAmountOut: bigint;
  recipient: Address;
  deadline: bigint;
}

/** A transaction a module wants to send. Hand it to sendTx() with a role and purpose. */
export interface TxCall {
  to: Address;
  data: Hex;
  value: bigint;
}

export const registryKey = (name: string): Hex => stringToHex(name, { size: 32 });

export async function registryGet(name: string): Promise<Address> {
  return publicClient.readContract({
    address: MONTRA.Registry,
    abi: launchpadRegistryAbi,
    functionName: 'get',
    args: [registryKey(name)],
  });
}

export interface MontraAddresses {
  factory: Address;
  router: Address;
  lens: Address;
  poolManager: Address;
  quoteRegistry: Address;
  universalRouter: Address;
  permit2: Address;
  quoter: Address;
  montra: Address;
}

const REGISTRY_NAMES = [
  'factory',
  'router',
  'lens',
  'poolManager',
  'quoteRegistry',
  'universalRouter',
  'permit2',
  'quoter',
  'montra',
] as const;

let addrCache: { at: number; v: MontraAddresses } | null = null;

/** Every address the registry names (cached 10 min). The lens is replaceable, so reads use this one. */
export async function montraAddresses(): Promise<MontraAddresses> {
  if (addrCache && Date.now() - addrCache.at < 10 * 60_000) return addrCache.v;
  const values = await Promise.all(REGISTRY_NAMES.map((n) => registryGet(n)));
  const v = Object.fromEntries(REGISTRY_NAMES.map((n, i) => [n, values[i]])) as unknown as MontraAddresses;
  addrCache = { at: Date.now(), v };
  return v;
}

let hooksCache: { at: number; hooks: Set<string> } | null = null;

export async function knownHooks(): Promise<Set<string>> {
  if (hooksCache && Date.now() - hooksCache.at < 10 * 60_000) return hooksCache.hooks;
  const list = await publicClient.readContract({
    address: MONTRA.Registry,
    abi: launchpadRegistryAbi,
    functionName: 'hooks',
  });
  hooksCache = { at: Date.now(), hooks: new Set(list.map((h) => h.toLowerCase())) };
  return hooksCache.hooks;
}

/** True only for a hook the factory announced (registry.hooks / isKnownHook). */
export async function isKnownHook(hook: Address): Promise<boolean> {
  return (await knownHooks()).has(hook.toLowerCase());
}

/** LaunchLens.tokenView: key, terms, price, fees and progress in one read. Reverts for a non-launch token. */
export async function tokenView(token: Address) {
  const { lens } = await montraAddresses();
  return publicClient.readContract({
    address: lens,
    abi: launchLensAbi,
    functionName: 'tokenView',
    args: [token],
  });
}
export type TokenView = Awaited<ReturnType<typeof tokenView>>;

/** LaunchRouter.quoteExactIn as an eth_call: the output after every fee. Throws when the pool refuses. */
export async function quoteExactIn(key: PoolKey, zeroForOne: boolean, amountIn: bigint): Promise<bigint> {
  const { result } = await publicClient.simulateContract({
    address: MONTRA.LaunchRouter,
    abi: launchRouterAbi,
    functionName: 'quoteExactIn',
    args: [key, zeroForOne, amountIn],
  });
  return result;
}

/** Decodes LaunchRouter.swapExactIn calldata, or null if it is anything else. */
export function decodeSwap(data: Hex): SwapArgs | null {
  try {
    const d = decodeFunctionData({ abi: launchRouterAbi, data });
    if (d.functionName !== 'swapExactIn') return null;
    const s = d.args[0];
    return {
      key: {
        currency0: s.key.currency0,
        currency1: s.key.currency1,
        fee: s.key.fee,
        tickSpacing: s.key.tickSpacing,
        hooks: s.key.hooks,
      },
      zeroForOne: s.zeroForOne,
      amountIn: s.amountIn,
      minAmountOut: s.minAmountOut,
      recipient: s.recipient,
      deadline: s.deadline,
    };
  } catch {
    return null;
  }
}

/** minAmountOut for a quote under a slippage cap in basis points (rounds down). */
export function minOut(quoted: bigint, slippageBps: number): bigint {
  return (quoted * BigInt(10_000 - slippageBps)) / 10_000n;
}
