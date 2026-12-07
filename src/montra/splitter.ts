/**
 * FeeSplitter reads and call builders (phases 5 and 6).
 * distribute() moves the hook's creator-side fees into the splitter (anyone
 * may call it); each recipient then collect(to, amount)s its own share; owed(address).
 * Docs: docs/montra/pages/19-contract-reference.md, 20-run-a-keeper.md, 06-fees.md.
 *
 * As-built notes (checked on chain 2026-12-06 against HERMES's splitter
 * 0x3ebd5cfb...): a splitter is an EIP-1167 clone of the row's splitterMaster,
 * its feeSource is the launch hook, and Collected(recipient, to, amount) names
 * the slot's recipient and, separately, where the amount was paid (`to` may
 * differ). Reads throw on RPC failure; nothing here returns a made-up 0.
 *
 * INTERFACE OWNED BY CORE (keep these names and shapes). Bodies: montra layer.
 */
import { encodeFunctionData, parseEventLogs, type Hex, type Log } from 'viem';
import { publicClient } from '../chain.js';
import type { Address } from '../config.js';
import { feeSplitterAbi } from './abis/index.js';
import type { TxCall } from './core.js';

export interface SplitterState {
  address: Address;
  recipients: Address[];
  shares: number[];
  token: Address;
  quote: Address;
  poolId: Hex;
  feeSource: Address;
  totalOwed: bigint;
  /** owed(recipient) for every recipient, keyed by lowercase address. */
  owed: Record<string, bigint>;
}

function read<F extends 'recipients' | 'shares' | 'token' | 'quote' | 'poolId' | 'feeSource' | 'totalOwed'>(
  splitter: Address,
  functionName: F,
) {
  return publicClient.readContract({ address: splitter, abi: feeSplitterAbi, functionName });
}

export async function readSplitter(splitter: Address): Promise<SplitterState> {
  const [recipients, shares, token, quote, poolId, feeSource, totalOwed] = await Promise.all([
    read(splitter, 'recipients'),
    read(splitter, 'shares'),
    read(splitter, 'token'),
    read(splitter, 'quote'),
    read(splitter, 'poolId'),
    read(splitter, 'feeSource'),
    read(splitter, 'totalOwed'),
  ]);
  const owedEach = await Promise.all(recipients.map((r) => owedTo(splitter, r)));
  const owed: Record<string, bigint> = {};
  recipients.forEach((r, i) => {
    owed[r.toLowerCase()] = owedEach[i]!;
  });
  return {
    address: splitter,
    recipients: [...recipients],
    shares: [...shares],
    token,
    quote,
    poolId,
    feeSource,
    totalOwed,
    owed,
  };
}

export async function owedTo(splitter: Address, who: Address): Promise<bigint> {
  return publicClient.readContract({ address: splitter, abi: feeSplitterAbi, functionName: 'owed', args: [who] });
}

/** FeeSplitter.distribute(): pulls the pool's creator-side fees and divides them. Anyone may send it. */
export function buildDistribute(splitter: Address): TxCall {
  return { to: splitter, data: encodeFunctionData({ abi: feeSplitterAbi, functionName: 'distribute' }), value: 0n };
}

/** FeeSplitter.collect(to, amount): the calling recipient's own share, paid to `to`. */
export function buildCollect(splitter: Address, to: Address, amount: bigint): TxCall {
  return {
    to: splitter,
    data: encodeFunctionData({ abi: feeSplitterAbi, functionName: 'collect', args: [to, amount] }),
    value: 0n,
  };
}

/**
 * Amount from the Collected event paid to `recipient`, or null if absent.
 * Matches the event's `recipient` (the slot that collected); the sender makes
 * every collect pay the collecting wallet itself, so `to` is the same wallet.
 * Several matching events in one receipt are summed.
 */
export function parseCollected(logs: Log[], recipient: Address): bigint | null {
  const events = parseEventLogs({ abi: feeSplitterAbi, logs, eventName: 'Collected', strict: true });
  let total: bigint | null = null;
  for (const e of events) {
    if (e.args.recipient.toLowerCase() !== recipient.toLowerCase()) continue;
    total = (total ?? 0n) + e.args.amount;
  }
  return total;
}
