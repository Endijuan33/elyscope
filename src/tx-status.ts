/**
 * Read-only: what became of a live transaction that left without a receipt.
 * Used by the send function (src/sender.ts, before a wallet sends again) and
 * by the agent's pending trades (src/agent/pending.ts). Nothing here signs or
 * sends.
 *
 * An RPC error is never read as "not mined": only the node's explicit "not
 * found" answers count, and a transaction is called dropped only when it can
 * no longer land:
 *   mined    a receipt exists (success or reverted)
 *   pending  the node still knows the transaction, or it is younger than
 *            DROPPED_AFTER_SEC: it can still land
 *   dropped  no receipt and its nonce was used by another transaction (re-read
 *            after the nonce, so a mine in between is not missed), or the node
 *            has not known it for DROPPED_AFTER_SEC while its nonce is still
 *            unused (the wallet's next transaction takes that nonce, so it can
 *            never land after that one)
 *   unknown  an RPC call failed: nothing can be concluded, ask again later
 */
import { TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex, type TransactionReceipt } from 'viem';
import { publicClient } from './chain.js';
import type { Address } from './config.js';
import { errMsg } from './log.js';

/** A 'sent' transaction the node does not know is treated as dropped after this long. */
export const DROPPED_AFTER_SEC = 900;

export type TxFate =
  | { state: 'mined'; receipt: TransactionReceipt }
  | { state: 'pending'; reason: string }
  | { state: 'dropped'; reason: string }
  | { state: 'unknown'; reason: string };

/** True when the node answered "not found" (viem's own error), not when the call failed. */
function notFound(e: unknown, cls: typeof TransactionNotFoundError | typeof TransactionReceiptNotFoundError): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur; i++) {
    if (cur instanceof cls || (cur as { name?: unknown }).name === cls.name) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

type Read<T> = { ok: true; value: T } | { ok: false; notFound: boolean; error: string };

async function receiptOf(hash: Hex): Promise<Read<TransactionReceipt>> {
  try {
    return { ok: true, value: await publicClient.getTransactionReceipt({ hash }) };
  } catch (e) {
    return { ok: false, notFound: notFound(e, TransactionReceiptNotFoundError), error: errMsg(e) };
  }
}

export interface SentTx {
  hash: Hex;
  /** The sending wallet (for the nonce read). */
  from: Address | null;
  /** The nonce it was signed with; null for rows recorded before nonces were stored. */
  nonce: number | null;
  /** Unix seconds when it was sent, and now. */
  sentAt: number;
  now: number;
}

export async function txFate(t: SentTx): Promise<TxFate> {
  const r = await receiptOf(t.hash);
  if (r.ok) return { state: 'mined', receipt: r.value };
  if (!r.notFound) return { state: 'unknown', reason: `receipt read failed: ${r.error}` };

  try {
    await publicClient.getTransaction({ hash: t.hash });
    return { state: 'pending', reason: 'the node still knows the transaction: it can still land' };
  } catch (e) {
    if (!notFound(e, TransactionNotFoundError)) return { state: 'unknown', reason: `transaction read failed: ${errMsg(e)}` };
  }

  const age = t.now - t.sentAt;
  if (t.nonce === null || !t.from) {
    return age > DROPPED_AFTER_SEC
      ? { state: 'dropped', reason: `unknown to the node after ${DROPPED_AFTER_SEC / 60} minutes (no nonce recorded): verify on the explorer` }
      : { state: 'pending', reason: 'not seen by the node yet' };
  }

  let latest: number;
  try {
    latest = await publicClient.getTransactionCount({ address: t.from, blockTag: 'latest' });
  } catch (e) {
    return { state: 'unknown', reason: `nonce read failed: ${errMsg(e)}` };
  }
  if (latest > t.nonce) {
    // The nonce is used. Read the receipt again: it may have been mined between the two reads.
    const again = await receiptOf(t.hash);
    if (again.ok) return { state: 'mined', receipt: again.value };
    if (!again.notFound) return { state: 'unknown', reason: `receipt read failed: ${again.error}` };
    return { state: 'dropped', reason: `nonce ${t.nonce} was used by another transaction: this one was replaced or dropped and can never land` };
  }
  return age > DROPPED_AFTER_SEC
    ? {
        state: 'dropped',
        reason: `unknown to the node for ${DROPPED_AFTER_SEC / 60} minutes and nonce ${t.nonce} is still unused: the next transaction reuses that nonce, so this one cannot land after it`,
      }
    : { state: 'pending', reason: `not seen by the node yet (nonce ${t.nonce} unused)` };
}
