import { describe, expect, it } from 'vitest';
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  RpcRequestError,
  type Hex,
} from 'viem';
import { launchHookAbi, launchRouterAbi, poolManagerAbi } from '../../src/montra/abis/index.js';
import { MONTRA } from '../../src/montra/addresses.js';
import { decodeRefusal, isRevertOf, revertDataOf } from '../../src/montra/refusal.js';
import { fixture } from './helpers/fake-rpc.js';

const cap = fixture<{ opening_sell: { raw: Hex } }>('chain/capture.json');

const AFTER_SWAP = '0xb47b2fb1';
const HOOK_CALL_FAILED = '0xa9e35b2f';
const hookError = (name: 'PastOpening' | 'PartialFillRejected' | 'UnknownPool'): Hex =>
  encodeErrorResult({ abi: launchHookAbi, errorName: name });
const wrapped = (inner: Hex): Hex =>
  encodeErrorResult({ abi: poolManagerAbi, errorName: 'WrappedError', args: [MONTRA.LaunchHook, AFTER_SWAP, inner, HOOK_CALL_FAILED] });
const unexpected = (inner: Hex): Hex => encodeErrorResult({ abi: launchRouterAbi, errorName: 'UnexpectedRevert', args: [inner] });

describe('decodeRefusal', () => {
  it('reads the real refusal of a sale at an untouched opening price (captured on chain)', () => {
    const r = decodeRefusal(cap.opening_sell.raw);
    expect(r.name).toBe('PartialFillRejected');
    expect(r.path).toEqual(['UnexpectedRevert', 'WrappedError', 'PartialFillRejected']);
    expect(r.target?.toLowerCase()).toBe(MONTRA.LaunchHook.toLowerCase());
    expect(r.callback).toBe('afterSwap');
    expect(r.summary).toBe('PartialFillRejected (hook afterSwap)');
  });

  it('takes UnexpectedRevert, then WrappedError, then the hook error (PastOpening)', () => {
    const r = decodeRefusal(unexpected(wrapped(hookError('PastOpening'))));
    expect(r.name).toBe('PastOpening');
    expect(r.path).toEqual(['UnexpectedRevert', 'WrappedError', 'PastOpening']);
  });

  it('takes each layer only if it is there', () => {
    const bare = encodeErrorResult({ abi: poolManagerAbi, errorName: 'SafeCastOverflow' });
    expect(decodeRefusal(unexpected(bare)).path).toEqual(['UnexpectedRevert', 'SafeCastOverflow']);
    expect(decodeRefusal(wrapped(hookError('UnknownPool'))).path).toEqual(['WrappedError', 'UnknownPool']);
    const router = encodeErrorResult({ abi: launchRouterAbi, errorName: 'TooLittleReceived', args: [5n, 7n] });
    const r = decodeRefusal(router);
    expect(r.name).toBe('TooLittleReceived');
    expect(r.args).toEqual([5n, 7n]);
    expect(r.summary).toBe('TooLittleReceived(5, 7)');
  });

  it("reads the V4Quoter's UnexpectedRevertBytes layer too", () => {
    const quoter = encodeErrorResult({
      abi: poolManagerAbi,
      errorName: 'UnexpectedRevertBytes',
      args: [wrapped(hookError('PartialFillRejected'))],
    });
    expect(decodeRefusal(quoter).path).toEqual(['UnexpectedRevertBytes', 'WrappedError', 'PartialFillRejected']);
  });

  it('names an empty revert, an unknown selector and a plain Error(string)', () => {
    expect(decodeRefusal('0x').name).toBe('EmptyRevert');
    expect(decodeRefusal(undefined).summary).toBe('reverted without data');
    expect(decodeRefusal('0xdeadbeef').name).toBe('UnknownError(0xdeadbeef)');
    expect(decodeRefusal(unexpected('0xdeadbeef')).path).toEqual(['UnexpectedRevert', 'UnknownError(0xdeadbeef)']);
    const msg = encodeErrorResult({
      abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
      errorName: 'Error',
      args: ['nope'],
    });
    const r = decodeRefusal(msg);
    expect(r.name).toBe('Error');
    expect(r.summary).toBe('Error(nope)');
  });
});

describe('revertDataOf / isRevertOf', () => {
  /** What viem throws for a failed readContract, over the JSON-RPC error a node sent. */
  const executionError = (data: Hex, functionName = 'quoteExactIn', code = 3, message = 'execution reverted') =>
    new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({
        abi: launchRouterAbi,
        data,
        functionName,
        cause: new RpcRequestError({ body: {}, error: { code, message, data }, url: 'https://fake-rpc.invalid' }),
      }),
      { abi: launchRouterAbi, functionName, args: [] },
    );

  it('returns the raw revert data of a contract revert, "0x" for one without data', () => {
    expect(revertDataOf(executionError(cap.opening_sell.raw))).toBe(cap.opening_sell.raw);
    expect(revertDataOf(executionError('0x', 'tokenView'))).toBe('0x');
  });

  it('returns undefined for anything that is not a revert (unknown, not a refusal)', () => {
    expect(revertDataOf(new Error('socket hang up'))).toBeUndefined();
    expect(revertDataOf('oops')).toBeUndefined();
    // viem files a -32603 under "reverted" whatever it says; without data or code 3 it is a failed read.
    expect(revertDataOf(executionError('0x', 'tokenView', -32603, 'upstream request timed out'))).toBeUndefined();
  });

  it('isRevertOf names the reverting function', () => {
    expect(isRevertOf(executionError('0x', 'tokenView'), 'tokenView')).toBe(true);
    expect(isRevertOf(executionError('0x', 'getConfig'), 'tokenView')).toBe(false);
    expect(isRevertOf(new Error('timeout'), 'tokenView')).toBe(false);
  });
});
