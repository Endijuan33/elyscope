/**
 * Reading a Montra refusal (docs/montra/pages/15-build-on-montra.md, "Read a refusal").
 *
 * quoteExactIn reverts UnexpectedRevert(bytes reason); the V4Quoter
 * UnexpectedRevertBytes(bytes). Under that, the pool manager's own refusal is
 * the error itself, and a hook's arrives wrapped (ERC-7751) in
 * WrappedError(address target, bytes4 selector, bytes reason, bytes details).
 * Each layer is taken only if it is there.
 *
 * Verified on chain 2026-12-06: a sale quoted at an untouched opening price
 * reverts UnexpectedRevert > WrappedError(hook, afterSwap) > PartialFillRejected.
 */
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  decodeErrorResult,
  toFunctionSelector,
  type Abi,
  type Hex,
} from 'viem';
import type { Address } from '../config.js';
import { launchHookAbi, launchRouterAbi, poolManagerAbi } from './abis/index.js';

const REFUSAL_ABI = [...launchRouterAbi, ...poolManagerAbi, ...launchHookAbi].filter(
  (item) => item.type === 'error',
) as Abi;

/** Hook callback selectors (beforeSwap, afterSwap, ...) by selector, from the hook's ABI. */
const HOOK_CALLBACKS = new Map<string, string>(
  launchHookAbi
    .filter((item) => item.type === 'function')
    .map((fn) => [toFunctionSelector(fn).toLowerCase(), fn.name] as const),
);

export interface Refusal {
  /** The innermost error name, e.g. "PartialFillRejected", "PastOpening", "TooLittleReceived". */
  name: string;
  /** Every layer from the outside in, e.g. ["UnexpectedRevert", "WrappedError", "PartialFillRejected"]. */
  path: string[];
  /** The innermost error's decoded arguments, when it decoded. */
  args: readonly unknown[];
  /** WrappedError only: the contract that refused (the hook) and its callback's name or selector. */
  target: Address | null;
  callback: string | null;
  /** One line for logs and reasons, e.g. "PartialFillRejected (hook afterSwap)". */
  summary: string;
}

type Decoded = { errorName: string; args: readonly unknown[] };

function decodeOnce(data: Hex): Decoded | null {
  try {
    const d = decodeErrorResult({ abi: REFUSAL_ABI, data });
    return { errorName: d.errorName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

const isHex = (v: unknown): v is Hex => typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v);

function show(v: unknown): string {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'string') return v.length > 80 ? `${v.slice(0, 77)}...` : v;
  return String(v);
}

/** Pure: decodes revert data through UnexpectedRevert / UnexpectedRevertBytes and WrappedError. */
export function decodeRefusal(data: Hex | undefined | null): Refusal {
  const path: string[] = [];
  let target: Address | null = null;
  let callback: string | null = null;
  if (!data || data === '0x') {
    return { name: 'EmptyRevert', path: ['EmptyRevert'], args: [], target, callback, summary: 'reverted without data' };
  }
  let current = decodeOnce(data);
  let currentData: Hex = data;
  for (let depth = 0; current && depth < 4; depth++) {
    if ((current.errorName === 'UnexpectedRevert' || current.errorName === 'UnexpectedRevertBytes') && isHex(current.args[0])) {
      path.push(current.errorName);
      currentData = current.args[0];
      current = decodeOnce(currentData);
      continue;
    }
    if (current.errorName === 'WrappedError' && isHex(current.args[2])) {
      path.push('WrappedError');
      target = (current.args[0] as Address) ?? null;
      const selector = typeof current.args[1] === 'string' ? current.args[1].toLowerCase() : null;
      callback = selector ? (HOOK_CALLBACKS.get(selector) ?? selector) : null;
      currentData = current.args[2];
      current = decodeOnce(currentData);
      continue;
    }
    break;
  }
  const where = callback ? ` (hook ${callback})` : '';
  if (!current) {
    const name = currentData === '0x' ? 'EmptyRevert' : `UnknownError(${currentData.slice(0, 10)})`;
    path.push(name);
    return { name, path, args: [], target, callback, summary: `${name}${where}` };
  }
  path.push(current.errorName);
  const shownArgs = current.args.length ? `(${current.args.map(show).join(', ')})` : '';
  return {
    name: current.errorName,
    path,
    args: current.args,
    target,
    callback,
    summary: `${current.errorName}${shownArgs}${where}`,
  };
}

/**
 * The revert data of a failed contract call, or undefined when the error is not
 * a revert (transport failure, timeout, rate limit): those are "unknown", never
 * a refusal. A revert that carried no data gives "0x".
 *
 * viem also files a JSON-RPC -32603 internal error under "reverted", whatever
 * its message. Both public RPCs answer a real revert with code 3 "execution
 * reverted" (checked 2026-12-06), so without revert data a revert must show
 * code 3 or a node "execution reverted" message; anything else is a failed read.
 */
export function revertDataOf(err: unknown): Hex | undefined {
  if (!(err instanceof BaseError)) return undefined;
  const rev = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(rev instanceof ContractFunctionRevertedError)) return undefined;
  if (rev.raw && rev.raw !== '0x') return rev.raw;
  const reverted = err.walk(
    (e) =>
      e instanceof ExecutionRevertedError ||
      (typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 3),
  );
  return reverted ? '0x' : undefined;
}

/** True when `err` is a revert of the contract function `functionName` (not an RPC failure). */
export function isRevertOf(err: unknown, functionName: string): boolean {
  if (!(err instanceof BaseError)) return false;
  const exec = err.walk((e) => e instanceof ContractFunctionExecutionError);
  if (!(exec instanceof ContractFunctionExecutionError) || exec.functionName !== functionName) return false;
  return revertDataOf(err) !== undefined;
}
