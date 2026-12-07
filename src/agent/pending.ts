/**
 * Live only. sendTx() returns status 'sent' (ok: false, with the tx hash) when
 * a transaction left this machine but no receipt was seen in time. The agent
 * never retries such a buy or sale. It records it as pending at once:
 *   - a pending buy is an open position flagged TOKENS_UNKNOWN, so nothing
 *     buys that token again (one position per token);
 *   - a pending sale is a trades row with status 'sent', and the position is
 *     held (no new sale) until it settles.
 * Each live loop settles them here from the receipt, read-only:
 *   confirmed  tokens / HYPE from the Swapped event, gas from the receipt
 *   reverted   a buy becomes a void position whose only cost is its gas; a
 *              sale is dropped, its gas (and its approval's) is charged to the
 *              position, and the position is managed again
 *   dropped    only when the chain says it can no longer land (src/tx-status.ts:
 *              its nonce was used by another transaction, or the node has not
 *              known it for 15 minutes and the nonce is unused). A buy is voided
 *              only when the wallet also holds none of the token. An RPC error
 *              is never read as "dropped": the trade stays pending.
 * Nothing unknown is recorded as 0.
 */
import { formatEther, parseEventLogs, type Hex, type TransactionReceipt } from 'viem';
import { fmtAmount } from '../units.js';
import type { Address } from '../config.js';
import { db, kvGet, kvSet } from '../db.js';
import { errMsg, logger } from '../log.js';
import { launchRouterAbi } from '../montra/abis/index.js';
import { MONTRA } from '../montra/addresses.js';
import { tokenBalance } from '../montra/pool.js';
import { publish } from '../posting/index.js';
import type { ExitPayload } from '../posting/types.js';
import type { TickContext } from './context.js';
import { exitContext } from './exit-post.js';
import { DROPPED_AFTER_SEC as FATE_DROPPED_AFTER_SEC, txFate } from '../tx-status.js';
import { big, chargeGas, getPosition, insertDecision, recordSell, TOKENS_UNKNOWN } from './journal.js';
import { metaOf, signalByToken } from './signals.js';

const log = logger('agent');
const fmt = (wei: bigint): string => formatEther(wei);
/** Compact amount for human-readable reasons; payload fields keep exact decimals. */
const say = (wei: bigint): string => fmtAmount(wei);

/** A transaction the node does not know is treated as dropped after this long (src/tx-status.ts). */
export const DROPPED_AFTER_SEC = FATE_DROPPED_AFTER_SEC;

export interface PendingSale {
  tradeId: number;
  close: boolean;
  /** Close after this sale and keep the rest as a moonbag. */
  moonbag?: boolean;
  exitReason: string;
  label: string;
  kind: string | null;
  tpHit: number[];
  peakValueWei: string | null;
  partOfExit: boolean;
  approveGasWei: string | null;
}

const pendingSaleKey = (positionId: number): string => `agent:pendingsale:${positionId}`;

export function savePendingSale(positionId: number, sale: PendingSale): void {
  kvSet(pendingSaleKey(positionId), JSON.stringify(sale));
}

function readPendingSale(positionId: number): PendingSale | null {
  try {
    const v = kvGet(pendingSaleKey(positionId));
    return v ? (JSON.parse(v) as PendingSale) : null;
  } catch {
    return null;
  }
}

function clearPendingSale(positionId: number): void {
  db().prepare('delete from kv where k = ?').run(pendingSaleKey(positionId));
}

interface TradeRow {
  id: number;
  position_id: number | null;
  token: string;
  side: 'buy' | 'sell';
  at: number;
  amount_in: string;
  quoted_out: string | null;
  min_out: string | null;
  usd_per_hype: number | null;
  usd_source: string | null;
  tx_hash: string | null;
}

export interface SettleResult {
  settled: number;
  pending: number;
  errors: string[];
}

export async function settlePendingTrades(ctx: TickContext): Promise<SettleResult> {
  const res: SettleResult = { settled: 0, pending: 0, errors: [] };
  const rows = db().prepare(`select * from trades where status = 'sent' and dry_run = 0 order by id`).all() as TradeRow[];
  for (const t of rows) {
    try {
      if ((await settleOne(t, ctx)) === 'settled') res.settled += 1;
      else res.pending += 1;
    } catch (e) {
      res.errors.push(`settling trade ${t.id}: ${errMsg(e)}`);
      log.error('pending trade not settled', { tradeId: t.id, error: errMsg(e) });
    }
  }
  return res;
}

async function settleOne(t: TradeRow, ctx: TickContext): Promise<'settled' | 'pending'> {
  if (!t.tx_hash) {
    await failed(t, null, 'was recorded without a tx hash', ctx);
    return 'settled';
  }
  const send = db()
    .prepare(`select nonce from sends where tx_hash = ? and dry_run = 0 order by id desc limit 1`)
    .get(t.tx_hash) as { nonce: number | null } | undefined;
  const fate = await txFate({ hash: t.tx_hash as Hex, from: ctx.agent, nonce: send?.nonce ?? null, sentAt: t.at, now: ctx.now });
  if (fate.state === 'pending' || fate.state === 'unknown') return 'pending'; // it may still land: try again next loop
  if (fate.state === 'dropped') {
    if (t.side === 'buy') {
      // Never void a buy whose tokens may be in the wallet: read the balance first.
      let bal: bigint | null;
      try {
        bal = await tokenBalance(t.token as Address, ctx.agent);
      } catch {
        bal = null;
      }
      if (bal === null) return 'pending';
      if (bal > 0n) {
        log.error('pending buy looks dropped but the wallet holds the token: review by hand', { tradeId: t.id, txHash: t.tx_hash });
        return 'pending';
      }
    }
    await failed(t, null, `got no receipt and can no longer land (${fate.reason})`, ctx);
    return 'settled';
  }
  const receipt: TransactionReceipt = fate.receipt;
  const gas = receipt.gasUsed * receipt.effectiveGasPrice;
  if (receipt.status !== 'success') {
    await failed(t, gas, 'reverted on chain', ctx);
    return 'settled';
  }
  // Only the pinned LaunchRouter's own Swapped event counts (any contract can emit one).
  const swapped = parseEventLogs({ abi: launchRouterAbi, logs: receipt.logs, eventName: 'Swapped' }).find(
    (l) => l.address.toLowerCase() === MONTRA.LaunchRouter.toLowerCase() && l.args.recipient.toLowerCase() === ctx.agent.toLowerCase(),
  );
  const out = swapped?.args.amountOut ?? null;
  if (t.side === 'buy') await confirmedBuy(t, out, gas, ctx);
  else await confirmedSell(t, out, gas, ctx);
  return 'settled';
}

async function confirmedBuy(t: TradeRow, out: bigint | null, gas: bigint, ctx: TickContext): Promise<void> {
  let tokens = out;
  if (tokens === null) {
    try {
      tokens = await tokenBalance(t.token as Address, ctx.agent);
    } catch {
      tokens = null;
    }
  }
  const cost = big(t.amount_in) + gas;
  db().transaction(() => {
    db()
      .prepare(`update trades set status = 'confirmed', amount_out = ?, reason = ? where id = ?`)
      .run(tokens === null ? null : tokens.toString(), `confirmed after a receipt timeout${tokens === null ? '; tokens unknown' : ''}`, t.id);
    if (t.position_id === null) return;
    if (tokens !== null) {
      db()
        .prepare(`update positions set cost_wei = ?, tokens_bought = ?, tokens_left = ?, exit_reason = null where id = ? and status in ('open','parked')`)
        .run(cost.toString(), tokens.toString(), tokens.toString(), t.position_id);
    } else {
      db()
        .prepare(`update positions set cost_wei = ?, exit_reason = ? where id = ? and status in ('open','parked')`)
        .run(cost.toString(), `${TOKENS_UNKNOWN}: buy confirmed, the balance is read from the chain next`, t.position_id);
    }
  }).immediate();
  insertDecision(
    t.token,
    metaOf(signalByToken(t.token)),
    {
      stage: 'send',
      action: 'buy',
      reason: `pending buy confirmed: ${say(big(t.amount_in))} HYPE for ${tokens === null ? 'unknown' : say(tokens)} tokens, gas ${say(gas)} HYPE, tx ${t.tx_hash}`,
      data: { tradeId: t.id, positionId: t.position_id, txHash: t.tx_hash },
    },
    false,
  );
}

async function confirmedSell(t: TradeRow, out: bigint | null, gas: bigint, ctx: TickContext): Promise<void> {
  if (t.position_id === null) return;
  const position = getPosition(t.position_id);
  if (!position) return;
  const sale = readPendingSale(t.position_id);
  const gasWei = gas + (sale?.approveGasWei ? big(sale.approveGasWei) : 0n);
  const usd = t.usd_per_hype !== null && t.usd_source ? { usd: t.usd_per_hype, source: t.usd_source, at: 0 } : null;
  const rec = recordSell({
    position,
    at: ctx.now,
    dryRun: false,
    tokensSold: big(t.amount_in),
    amountOut: out,
    gasWei,
    quotedOut: t.quoted_out === null ? null : big(t.quoted_out),
    minOut: big(t.min_out),
    usd,
    txHash: t.tx_hash,
    status: 'confirmed',
    note: `confirmed after a receipt timeout${out === null ? '; HYPE received unknown' : ''}`,
    tradeId: t.id,
    close: sale?.close ?? false,
    moonbag: sale?.moonbag ?? false,
    exitReason: sale?.exitReason ?? 'exit',
    tpHit: sale?.tpHit ?? [],
    peakValueWei: sale?.peakValueWei ? big(sale.peakValueWei) : null,
  });
  clearPendingSale(t.position_id);
  if (sale?.partOfExit && !rec.closed && !rec.needsReview) {
    kvSet(`agent:exiting:${t.position_id}`, JSON.stringify({ kind: sale.kind, label: sale.exitReason, reason: 'part of an earlier exit' }));
  }
  const cost = big(rec.position.cost_wei);
  const pnl = rec.closed ? big(rec.position.proceeds_wei) - cost : null;
  const payload: ExitPayload = {
    positionId: t.position_id,
    token: t.token as Address,
    symbol: signalByToken(t.token)?.symbol ?? null,
    reason: sale?.label ?? 'exit',
    soldTokens: fmt(big(t.amount_in)),
    proceedsHype: out === null ? null : fmt(out),
    pnlHype: pnl === null ? null : fmt(pnl),
    pnlPct: pnl === null || cost <= 0n ? null : Number((pnl * 1_000_000n) / cost) / 10_000,
    txHash: t.tx_hash,
    dryRun: false,
    ...exitContext({
      token: t.token,
      position: rec.position,
      closed: rec.closed,
      tokensSold: big(t.amount_in),
      amountOut: out,
      exitKind: sale?.kind ?? null,
      usdPerHype: usd?.usd ?? null,
    }),
  };
  try {
    await publish('exit', `${t.position_id}:${t.id}`, payload);
  } catch (e) {
    log.warn('exit post failed', { positionId: t.position_id, error: errMsg(e) });
  }
  insertDecision(
    t.token,
    metaOf(signalByToken(t.token), position.builder_verdict),
    {
      stage: 'exit',
      action: 'sell',
      reason:
        `pending sale confirmed (${sale?.label ?? 'exit'}): sold ${say(big(t.amount_in))} tokens for ${out === null ? 'unknown' : say(out)} HYPE, tx ${t.tx_hash}` +
        (rec.closed ? `; closed, realized ${say(pnl!)} HYPE` : rec.needsReview ? '; proceeds unknown, review by hand' : ''),
      data: { positionId: t.position_id, tradeId: t.id, kind: sale?.kind ?? null, closed: rec.closed },
    },
    false,
  );
}

async function failed(t: TradeRow, gas: bigint | null, why: string, ctx: TickContext): Promise<void> {
  // A failed sale still paid its gas (and its approval's, kept with the pending sale):
  // charged to the position, so its PnL counts every attempt.
  const sale = t.side === 'sell' && t.position_id !== null ? readPendingSale(t.position_id) : null;
  const sellGas = t.side === 'sell' ? (gas ?? 0n) + (sale?.approveGasWei ? big(sale.approveGasWei) : 0n) : 0n;
  db().transaction(() => {
    if (sellGas > 0n && t.position_id !== null) chargeGas(t.position_id, sellGas);
    db().prepare(`update trades set status = 'failed', reason = ? where id = ?`).run(`the transaction ${why}`, t.id);
    if (t.side === 'buy' && t.position_id !== null) {
      db()
        .prepare(
          `update positions set status = 'closed', closed_at = ?, cost_wei = ?, tokens_bought = '0', tokens_left = '0', proceeds_wei = '0', exit_reason = ?
           where id = ? and status in ('open','parked')`,
        )
        .run(
          ctx.now,
          (gas ?? 0n).toString(),
          `void: the buy ${why} (${t.tx_hash ?? 'no hash'}), no tokens; ${gas === null ? 'no gas known' : 'its gas is the only cost'}`,
          t.position_id,
        );
    }
  }).immediate();
  if (t.side === 'sell' && t.position_id !== null) clearPendingSale(t.position_id);
  insertDecision(
    t.token,
    metaOf(signalByToken(t.token)),
    {
      stage: t.side === 'buy' ? 'send' : 'exit',
      action: 'refused',
      reason: `pending ${t.side} ${why}: ${t.tx_hash ?? 'no hash'}${t.side === 'sell' ? '; the position is managed again' : '; the position is void'}`,
      data: { tradeId: t.id, positionId: t.position_id, gasWei: gas === null ? null : gas.toString() },
    },
    false,
  );
}
