/** Read-only chain helpers for sizing and for recording fills. Nothing here sends. */
import type { Hex } from 'viem';
import { publicClient } from '../chain.js';
import type { Address } from '../config.js';
import { openPositionCount, parkedPositionCount } from '../ledger.js';
import { tokenBalance } from '../montra/pool.js';
import type { TxOutcome } from '../sender.js';
import { AGENT_PARAMS } from './params.js';

/**
 * Gas to keep free above the reserve before a buy: the buy itself, its later
 * approve + sell, and an approve + sell for every position already open or parked.
 * Null when the gas price cannot be read.
 */
export async function gasHeadroomWei(dryRun: boolean): Promise<bigint | null> {
  try {
    const gasPrice = await publicClient.getGasPrice();
    const txs = 3n + 2n * BigInt(openPositionCount(dryRun) + parkedPositionCount(dryRun));
    return gasPrice * AGENT_PARAMS.gasUnitsPerTx * txs;
  } catch {
    return null;
  }
}

/** Live only: what a confirmed transaction paid in gas (gasUsed x effectiveGasPrice), null when unknown. */
export async function gasFeeWei(out: TxOutcome): Promise<bigint | null> {
  if (out.dryRun || !out.txHash) return null;
  try {
    const r = await publicClient.getTransactionReceipt({ hash: out.txHash as Hex });
    return r.gasUsed * r.effectiveGasPrice;
  } catch {
    return null;
  }
}

/**
 * Tokens a buy delivered. Dry-run: the send function's fresh quote. Live: the
 * Swapped event, or the wallet's token balance read from the chain when the
 * event is missing (one position per token, so the balance is the fill). Null
 * when neither is known: unknown, never 0.
 */
export async function tokensReceived(out: TxOutcome, token: Address, agent: Address, tries = 3): Promise<bigint | null> {
  if (out.dryRun) return out.amountOut ?? out.quoted ?? null;
  if (out.amountOut !== undefined) return out.amountOut;
  for (let i = 0; i < tries; i++) {
    try {
      return await tokenBalance(token, agent);
    } catch {
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return null;
}
