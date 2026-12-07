/**
 * Exits for open positions (phase 3a step 3). Runs every loop, PAUSED or not
 * (sells stay allowed while PAUSED). While KILL exists the loop does not run
 * at all: the send function refuses everything, sells included.
 *
 * Quotes: quoteSell returns ok: false only for a real pool or hook refusal and
 * THROWS when the quote cannot be read. A throw is "unknown": hold, no exit
 * decision from it except the time stop, and nothing is recorded as 0. A real
 * refusal on a held position is a liquidity break.
 *
 * A sale: find how much the pool takes (a full exit halves down to 1/16 of
 * what is left when the whole is refused; the rest follows in later loops),
 * approve the router when the allowance is short (purpose 'approve'), quote
 * that amount fresh, minOut under risk.slippageBps, then sendTx purpose
 * 'trade_sell'. Every executed exit posts publish('exit'). PnL is realized
 * only on close: proceeds - cost.
 */
import { formatEther } from 'viem';
import { fmtAmount } from '../units.js';
import type { Address } from '../config.js';
import { db, kvGet, kvSet } from '../db.js';
import { errMsg, logger } from '../log.js';
import { MONTRA } from '../montra/addresses.js';
import { minOut } from '../montra/core.js';
import {
  buildApprove,
  buildSell,
  deadlineIn,
  getPoolInfo,
  quoteSell,
  tokenAllowance,
  tokenBalance,
  type PoolInfo,
} from '../montra/pool.js';
import { publish } from '../posting/index.js';
import type { ExitPayload } from '../posting/types.js';
import { sendTx, type TxOutcome } from '../sender.js';
import { isKilled } from '../state.js';
import type { TickContext } from './context.js';
import { exitContext } from './exit-post.js';
import { decideExit, type ExitDecision, type NoQuoteKind, type SellQuote } from './exits.js';
import { gasFeeWei } from './fills.js';
import {
  big,
  insertTrade,
  journalSteps,
  openPositionRows,
  parseTpDone,
  pendingTradeOf,
  reconcileTokens,
  recordSell,
  setPeakValue,
  TOKENS_UNKNOWN,
  type PositionRow,
  type SignalMeta,
} from './journal.js';
import { AGENT_PARAMS } from './params.js';
import { savePendingSale } from './pending.js';
import { metaOf, signalByToken } from './signals.js';

const log = logger('agent');
const fmt = (wei: bigint): string => formatEther(wei);
/** Compact amount for human-readable reasons; payload fields keep exact decimals. */
const say = (wei: bigint): string => fmtAmount(wei);

export interface ExitPassResult {
  open: number;
  sold: number;
  refused: number;
  /** Sales sent without a receipt yet (live): settled by src/agent/pending.ts. */
  pending: number;
  /** Errors caught while checking positions (redacted), for the heartbeat. */
  errors: string[];
}

/** A full exit the pool refuses whole is tried at 1/2, 1/4, 1/8 and 1/16 of what is left. */
const CHUNK_STEPS = 4;

const lastGoodKey = (positionId: number): string => `agent:lastquote:${positionId}`;
/** A full exit that could only sell part keeps going in later loops until the position is closed. */
const exitingKey = (positionId: number): string => `agent:exiting:${positionId}`;

function clearExiting(positionId: number): void {
  db().prepare('delete from kv where k = ?').run(exitingKey(positionId));
}

function readExiting(positionId: number): { kind: ExitDecision['kind']; label: string; reason: string } | null {
  try {
    const v = kvGet(exitingKey(positionId));
    return v ? (JSON.parse(v) as { kind: ExitDecision['kind']; label: string; reason: string }) : null;
  } catch {
    return null;
  }
}

export function readLastGood(positionId: number): SellQuote | null {
  try {
    const v = kvGet(lastGoodKey(positionId));
    if (!v) return null;
    const j = JSON.parse(v) as { tokensIn: string; hypeOut: string };
    return { tokensIn: BigInt(j.tokensIn), hypeOut: BigInt(j.hypeOut) };
  } catch {
    return null;
  }
}

function saveLastGood(positionId: number, q: SellQuote | null): void {
  if (!q) return;
  kvSet(lastGoodKey(positionId), JSON.stringify({ tokensIn: q.tokensIn.toString(), hypeOut: q.hypeOut.toString() }));
}

function journalExit(
  p: PositionRow,
  meta: SignalMeta,
  action: 'sell' | 'hold' | 'refused',
  reason: string,
  dryRun: boolean,
  data?: Record<string, unknown>,
  force = false,
): void {
  journalSteps(p.token, meta, [{ stage: 'exit', action, reason, data: { positionId: p.id, ...data } }], dryRun, force);
}

export async function manageOpenPositions(ctx: TickContext): Promise<ExitPassResult> {
  const rows = openPositionRows(ctx.dryRun);
  const res: ExitPassResult = { open: rows.length, sold: 0, refused: 0, pending: 0, errors: [] };
  for (const p of rows) {
    if (isKilled()) break;
    try {
      const r = await manageOne(p, ctx);
      if (r === 'sold') res.sold += 1;
      if (r === 'refused') res.refused += 1;
      if (r === 'pending') res.pending += 1;
    } catch (e) {
      res.errors.push(`exit check for position ${p.id}: ${errMsg(e)}`);
      log.error('exit check failed', { positionId: p.id, token: p.token, error: errMsg(e) });
    }
  }
  return res;
}

type ExitOutcome = 'hold' | 'sold' | 'refused' | 'pending';

async function manageOne(row: PositionRow, ctx: TickContext): Promise<ExitOutcome> {
  let p = row;
  const token = p.token.toLowerCase() as Address;
  const meta = metaOf(signalByToken(token), p.builder_verdict);

  const pending = pendingTradeOf(p.id);
  if (pending) {
    journalExit(p, meta, 'hold', `${pending.side} pending (${pending.tx_hash ?? 'no hash'}): waiting for its receipt, nothing is sent again`, ctx.dryRun);
    return 'hold';
  }

  if (!ctx.dryRun) {
    // Live: the chain is the truth for what the wallet holds.
    let chainBal: bigint | null = null;
    try {
      chainBal = await tokenBalance(token, ctx.agent);
    } catch {
      chainBal = null;
    }
    if (p.exit_reason?.startsWith(TOKENS_UNKNOWN)) {
      if (chainBal === null || chainBal <= 0n) {
        journalExit(p, meta, 'hold', 'tokens received unknown and the balance cannot be read yet: holding', ctx.dryRun);
        return 'hold';
      }
      p = reconcileTokens(p.id, chainBal);
    }
    if (chainBal !== null && chainBal < big(p.tokens_left)) p = { ...p, tokens_left: chainBal.toString() };
  }
  const left = big(p.tokens_left);
  if (left <= 0n) {
    journalExit(p, meta, 'hold', `nothing left to sell: ${p.exit_reason ?? 'review by hand'}`, ctx.dryRun);
    return 'hold';
  }

  let info: PoolInfo | null = null;
  try {
    info = await getPoolInfo(token);
  } catch (e) {
    journalExit(p, meta, 'hold', `pool read failed (unknown), cannot quote or build the exit: ${errMsg(e)}`, ctx.dryRun);
    return 'hold';
  }
  if (!info) {
    journalExit(p, meta, 'hold', 'pool info unavailable, cannot quote or build the exit', ctx.dryRun);
    return 'hold';
  }

  let quote: SellQuote | null = null;
  let noQuote: { kind: NoQuoteKind; reason: string } | null = null;
  try {
    const q = await quoteSell(info, left);
    if (q.ok) quote = { tokensIn: left, hypeOut: q.amountOut };
    else noQuote = { kind: q.notSellableYet ? 'not_sellable' : 'refused', reason: q.reason };
  } catch (e) {
    noQuote = { kind: 'unknown', reason: errMsg(e) };
  }

  const decided = decideExit(
    {
      now: ctx.now,
      openedAt: p.opened_at,
      costWei: big(p.cost_wei),
      tokensBought: big(p.tokens_bought),
      tokensLeft: left,
      peakValueWei: p.peak_value_wei === null ? null : big(p.peak_value_wei),
      tpDone: parseTpDone(p.tp_done),
      quote,
      noQuote,
      lastGoodQuote: readLastGood(p.id),
    },
    ctx.risk.exits,
  );
  const unfinished = readExiting(p.id);
  const raw: ExitDecision = unfinished
    ? {
        ...decided,
        action: 'sell',
        kind: unfinished.kind,
        label: unfinished.label,
        reason: `finishing the exit started earlier (${unfinished.reason})`,
        sellTokens: left,
        full: true,
        tpHit: [],
        keepMoonbag: false,
      }
    : decided;

  // Owner rule (2026-12-07): never ever sell at a loss. Whatever rule fired (an exit
  // started earlier included), a sale needs a known sell price at or above the
  // entry price per token. Unknown is not good enough: hold.
  const d: ExitDecision =
    raw.action === 'sell' && ctx.risk.exits.neverSellAtLoss && (raw.multiple === null || raw.multiple < 1)
      ? {
          ...raw,
          action: 'hold',
          kind: null,
          label: null,
          sellTokens: 0n,
          full: false,
          tpHit: [],
          keepMoonbag: false,
          reason: `never sell at a loss: ${raw.label ?? raw.kind ?? 'exit'} would sell at ${raw.multiple === null ? 'an unknown price' : `${raw.multiple.toFixed(3)}x of entry`}, holding`,
        }
      : raw;
  if (raw.action === 'sell' && d.action === 'hold' && unfinished) clearExiting(p.id);

  if (d.peakValueWei !== null && d.peakValueWei.toString() !== p.peak_value_wei) setPeakValue(p.id, d.peakValueWei);
  if (d.action === 'hold') {
    saveLastGood(p.id, d.lastGoodQuote);
    if (!quote) journalExit(p, meta, 'hold', d.reason, ctx.dryRun);
    return 'hold';
  }
  const r = await executeSell({ ...p, peak_value_wei: d.peakValueWei?.toString() ?? p.peak_value_wei }, meta, info, d, left, ctx);
  if (r === 'sold') saveLastGood(p.id, d.lastGoodQuote);
  return r;
}

async function send(req: Parameters<typeof sendTx>[0]): Promise<{ out: TxOutcome | null; error: string | null }> {
  try {
    return { out: await sendTx(req), error: null };
  } catch (e) {
    return { out: null, error: errMsg(e) };
  }
}

type Sellable = { ok: true; amount: bigint; quoted: bigint } | { ok: false; reason: string };

/** How much of `want` the pool takes now. A full exit halves down when the whole is refused. */
async function sellableAmount(info: PoolInfo, want: bigint, full: boolean): Promise<Sellable> {
  let amount = want;
  let lastRefusal = '';
  for (let step = 0; step <= (full ? CHUNK_STEPS : 0) && amount > 0n; step++, amount /= 2n) {
    let q;
    try {
      q = await quoteSell(info, amount);
    } catch (e) {
      return { ok: false, reason: `sell quote unknown (${errMsg(e)}): retry next loop` };
    }
    if (q.ok) return { ok: true, amount, quoted: q.amountOut };
    if (q.notSellableYet) return { ok: false, reason: `nothing is sellable yet: ${q.reason}` };
    lastRefusal = q.reason;
  }
  return {
    ok: false,
    reason: full ? `the pool refuses even 1/${2 ** CHUNK_STEPS} of what is left: ${lastRefusal}` : `the pool refuses this sale: ${lastRefusal}`,
  };
}

async function executeSell(
  p: PositionRow,
  meta: SignalMeta,
  info: PoolInfo,
  d: ExitDecision,
  left: bigint,
  ctx: TickContext,
): Promise<Exclude<ExitOutcome, 'hold'>> {
  const token = p.token.toLowerCase() as Address;
  const want = d.full || d.sellTokens >= left ? left : d.sellTokens;
  const refuse = (reason: string, data?: Record<string, unknown>): 'refused' => {
    journalExit(p, meta, 'refused', `${d.label}: ${reason}`, ctx.dryRun, { kind: d.kind, ...data });
    return 'refused';
  };

  // 1. How much the pool takes right now.
  const size = await sellableAmount(info, want, d.full);
  if (!size.ok) return refuse(size.reason);
  const amount = size.amount;
  const partOfExit = d.full && amount < left;

  // 2. Approve the router when the allowance is short (the token is the ERC-20 input of a sale).
  let allowance: bigint | null = null;
  try {
    allowance = await tokenAllowance(token, ctx.agent, MONTRA.LaunchRouter);
  } catch {
    allowance = null;
  }
  let approveOut: TxOutcome | null = null;
  if (allowance === null || allowance < amount) {
    const ap = buildApprove(token, MONTRA.LaunchRouter, left);
    const { out, error } = await send({ role: 'AGENT', purpose: 'approve', to: ap.to, data: ap.data, value: ap.value, ref: token });
    if (!out) return refuse(`approve error: ${error}`);
    if (!out.ok) return refuse(`approve refused: ${out.reason ?? out.status}`, { sendId: out.sendId });
    approveOut = out;
  }

  // 3. A fresh quote for that amount, then the sale.
  let quoted = size.quoted;
  if (approveOut) {
    try {
      const q = await quoteSell(info, amount);
      if (!q.ok) return refuse(`sell quote refused after the approval: ${q.reason}`);
      quoted = q.amountOut;
    } catch (e) {
      return refuse(`sell quote unknown after the approval (${errMsg(e)}): retry next loop`);
    }
  }
  const min = minOut(quoted, ctx.risk.slippageBps);
  const deadline = deadlineIn(AGENT_PARAMS.deadlineSec);
  const tx = buildSell(info, amount, min, ctx.agent, deadline);
  const wouldBe = {
    to: tx.to,
    data: tx.data,
    tokensIn: amount.toString(),
    quotedOut: quoted.toString(),
    minOut: min.toString(),
    deadline: deadline.toString(),
  };
  const label = partOfExit ? `${d.label} (part: the pool took ${say(amount)} of ${say(left)} tokens)` : (d.label ?? 'exit');
  const { out, error } = await send({ role: 'AGENT', purpose: 'trade_sell', to: tx.to, data: tx.data, value: tx.value, ref: token });
  if (!out) return refuse(`sell error: ${error}`, wouldBe);
  if (out.status === 'sent') {
    // Left this machine, no receipt yet: pending, never sent again. src/agent/pending.ts settles it.
    const apGas = approveOut && !approveOut.dryRun ? await gasFeeWei(approveOut) : 0n;
    const tradeId = insertTrade({
      positionId: p.id,
      token,
      side: 'sell',
      at: ctx.now,
      dryRun: false,
      amountIn: amount,
      amountOut: null,
      quotedOut: out.quoted ?? quoted,
      minOut: min,
      usd: ctx.price,
      txHash: out.txHash ?? null,
      status: 'sent',
      reason: out.reason ?? 'sent, no receipt yet',
    });
    savePendingSale(p.id, {
      tradeId,
      close: amount >= left,
      moonbag: d.keepMoonbag,
      exitReason: d.label ?? d.kind ?? 'exit',
      label,
      kind: d.kind,
      tpHit: d.tpHit,
      peakValueWei: d.peakValueWei === null ? null : d.peakValueWei.toString(),
      partOfExit,
      approveGasWei: apGas === null ? null : apGas.toString(),
    });
    journalExit(
      p,
      meta,
      'sell',
      `${label}: sale sent, no receipt yet (${out.txHash ?? 'no hash'}): pending, never sent again`,
      ctx.dryRun,
      { ...wouldBe, kind: d.kind, sendId: out.sendId, status: out.status, txHash: out.txHash ?? null, tradeId },
      true,
    );
    return 'pending';
  }
  if (!out.ok) {
    if (out.status === 'failed') {
      insertTrade({
        positionId: p.id,
        token,
        side: 'sell',
        at: ctx.now,
        dryRun: out.dryRun,
        amountIn: amount,
        amountOut: null,
        quotedOut: out.quoted ?? quoted,
        minOut: min,
        usd: ctx.price,
        txHash: out.txHash ?? null,
        status: 'failed',
        reason: out.reason ?? 'failed',
      });
    }
    return refuse(`sell refused: ${out.reason ?? out.status}`, { ...wouldBe, sendId: out.sendId, txHash: out.txHash ?? null });
  }

  // Dry-run: the send function's fresh quote. Live: the Swapped event; unknown stays null (never 0).
  const amountOut = out.dryRun ? (out.amountOut ?? out.quoted ?? null) : (out.amountOut ?? null);
  let gasWei: bigint | null = null;
  let gasNote: string | null = null;
  if (!out.dryRun) {
    const sellGas = await gasFeeWei(out);
    const apGas = approveOut && !approveOut.dryRun ? await gasFeeWei(approveOut) : 0n;
    if (sellGas === null || apGas === null) gasNote = 'gas fee unknown: proceeds are before gas';
    gasWei = (sellGas ?? 0n) + (apGas ?? 0n);
  }
  const rec = recordSell({
    position: p,
    at: ctx.now,
    dryRun: out.dryRun,
    tokensSold: amount,
    amountOut,
    gasWei,
    quotedOut: out.quoted ?? quoted,
    minOut: min,
    usd: ctx.price,
    txHash: out.txHash ?? null,
    status: out.dryRun ? 'simulated' : 'confirmed',
    note: [out.note, gasNote].filter(Boolean).join('; ') || null,
    close: amount >= left,
    moonbag: d.keepMoonbag,
    exitReason: d.label ?? d.kind ?? 'exit',
    tpHit: d.tpHit,
    peakValueWei: d.peakValueWei,
  });

  if (partOfExit && !rec.closed) {
    kvSet(exitingKey(p.id), JSON.stringify({ kind: d.kind, label: d.label ?? 'exit', reason: d.reason.slice(0, 200) }));
  } else if (rec.closed) {
    db().prepare('delete from kv where k in (?, ?)').run(exitingKey(p.id), lastGoodKey(p.id));
  }

  const cost = big(rec.position.cost_wei);
  const pnl = rec.closed ? big(rec.position.proceeds_wei) - cost : null;
  const payload: ExitPayload = {
    positionId: p.id,
    token,
    symbol: signalByToken(token)?.symbol ?? null,
    reason: label,
    soldTokens: fmt(amount),
    proceedsHype: amountOut === null ? null : fmt(amountOut),
    pnlHype: pnl === null ? null : fmt(pnl),
    pnlPct: pnl === null || cost <= 0n ? null : Number((pnl * 1_000_000n) / cost) / 10_000,
    txHash: out.txHash ?? null,
    dryRun: out.dryRun,
    ...exitContext({
      token,
      position: rec.position,
      closed: rec.closed,
      tokensSold: amount,
      amountOut,
      exitKind: d.kind,
      usdPerHype: ctx.price?.usd ?? null,
      poolId: info.poolId,
      sqrtPriceX96: info.sqrtPriceX96,
    }),
  };
  try {
    // One post per exit event: a take-profit, each part of an exit and the final exit each post.
    await publish('exit', `${p.id}:${rec.tradeId}`, payload);
  } catch (e) {
    log.warn('exit post failed', { positionId: p.id, error: errMsg(e) });
  }
  journalExit(
    p,
    meta,
    'sell',
    `${label}: ${d.reason}; sold ${say(amount)} tokens for ${amountOut === null ? 'unknown' : say(amountOut)} HYPE` +
      (out.dryRun ? ' (simulated, nothing sent)' : ` (tx ${out.txHash})`) +
      (rec.closed ? `; closed, realized ${say(pnl!)} HYPE` : rec.needsReview ? '; proceeds unknown, review by hand' : ''),
    ctx.dryRun,
    { ...wouldBe, kind: d.kind, partial: partOfExit, sendId: out.sendId, status: out.status, txHash: out.txHash ?? null, tradeId: rec.tradeId, closed: rec.closed, multiple: d.multiple },
    true,
  );
  return 'sold';
}
