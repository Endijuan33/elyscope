/**
 * Exits for open and parked positions (phase 3a step 3; parked: src/agent/park.ts,
 * watched for the take-profit exactly like open ones). Runs every loop, PAUSED or not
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
 *
 * Never sell at a loss (exits.neverSellAtLoss, owner rule): besides the
 * decision's multiple, the sale itself is checked on its final quote, before the
 * approval and again after it. The worst fill the slippage allows, minus the
 * expected gas (approve + sell), must cover the entry value of the tokens sold
 * (amount x cost / tokens bought), or the position is held. minOut is floored at
 * that value, so the router reverts a fill under it, and sendTx checks it again
 * from the position row (costBasis).
 *
 * Gas: a sale that went through pays its own gas (and its approval's) out of
 * its proceeds. Every other attempt that cost gas (an approval before a sale
 * that did not happen, a reverted sale) is charged to the position's cost.
 */
import { formatEther } from 'viem';
import { fmtAmount } from '../units.js';
import { publicClient } from '../chain.js';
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
import { decideExit, type ExitDecision, type ExitRules, type NoQuoteKind, type SellQuote } from './exits.js';
import { gasFeeWei } from './fills.js';
import {
  big,
  chargeGas,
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

type Exiting = { kind: ExitDecision['kind']; label: string; reason: string };

/** True when the rule behind an exit kind is switched off in config (null). */
export function exitKindDisabled(kind: ExitDecision['kind'], rules: ExitRules): boolean {
  switch (kind) {
    case 'stop_loss':
      return rules.stopLossPct === null;
    case 'trailing_stop':
      return rules.trailingStopPct === null;
    case 'liquidity_break':
      return rules.liquidityBreakPct === null;
    case 'time_stop':
      return rules.timeStopHours === null;
    default:
      return false;
  }
}

/** An unfinished exit, or null. One whose rule is now off in config is dropped (never finished). */
function readExiting(positionId: number, rules: ExitRules): Exiting | null {
  let e: Exiting | null;
  try {
    const v = kvGet(exitingKey(positionId));
    e = v ? (JSON.parse(v) as Exiting) : null;
  } catch {
    e = null;
  }
  if (e && exitKindDisabled(e.kind, rules)) {
    clearExiting(positionId);
    log.warn('unfinished exit dropped: its rule is off in config', { positionId, kind: e.kind });
    return null;
  }
  return e;
}

/**
 * On start: drops every unfinished exit (agent:exiting:*) whose rule is now off
 * in config (stop loss, trailing stop, liquidity break or time stop set to null),
 * so an exit started under an older config is never finished under the new one.
 */
export function clearDisabledExits(rules: ExitRules): number {
  const rows = db().prepare(`select k, v from kv where k like 'agent:exiting:%'`).all() as Array<{ k: string; v: string }>;
  let cleared = 0;
  for (const r of rows) {
    let kind: ExitDecision['kind'] | 'unreadable';
    try {
      kind = (JSON.parse(r.v) as Exiting).kind;
    } catch {
      kind = 'unreadable';
    }
    if (kind === 'unreadable' || exitKindDisabled(kind, rules)) {
      db().prepare('delete from kv where k = ?').run(r.k);
      cleared += 1;
      log.warn('unfinished exit cleared on start', { key: r.k, kind });
    }
  }
  return cleared;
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
  const unfinished = readExiting(p.id, ctx.risk.exits);
  // An unfinished exit never sells the moonbag share: with exits.moonbagPct > 0 it
  // sells at most what is left minus that share, then closes keeping the rest.
  const moonbagPct = ctx.risk.exits.moonbagPct ?? 0;
  const moonbag = moonbagPct > 0 ? (left * BigInt(Math.round(moonbagPct * 100))) / 10_000n : 0n;
  const raw: ExitDecision = unfinished
    ? {
        ...decided,
        action: 'sell',
        kind: unfinished.kind,
        label: unfinished.label,
        reason: `finishing the exit started earlier (${unfinished.reason})`,
        sellTokens: left - moonbag,
        full: moonbag === 0n,
        tpHit: [],
        keepMoonbag: moonbag > 0n,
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
  if (r === 'sold' || r === 'hold') saveLastGood(p.id, d.lastGoodQuote);
  return r;
}

async function send(req: Parameters<typeof sendTx>[0], dryRun: boolean): Promise<{ out: TxOutcome | null; error: string | null }> {
  try {
    const out = await sendTx({ ...req, expectedDryRun: dryRun });
    if (out.ok && out.dryRun !== dryRun) return { out: null, error: 'transaction mode changed before submission' };
    return { out, error: null };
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
): Promise<ExitOutcome> {
  const token = p.token.toLowerCase() as Address;
  const want = d.full || d.sellTokens >= left ? left : d.sellTokens;
  const refuse = (reason: string, data?: Record<string, unknown>): 'refused' => {
    journalExit(p, meta, 'refused', `${d.label}: ${reason}`, ctx.dryRun, { kind: d.kind, ...data });
    return 'refused';
  };
  const hold = (reason: string): 'hold' => {
    journalExit(p, meta, 'hold', `${d.label}: ${reason}`, ctx.dryRun, { kind: d.kind });
    return 'hold';
  };
  /** Live: charges a confirmed or reverted transaction's gas to the position (an attempt that sold nothing). */
  const charge = async (o: TxOutcome | null): Promise<void> => {
    if (!o || o.dryRun || !o.txHash || (o.status !== 'confirmed' && o.status !== 'failed')) return;
    const g = await gasFeeWei(o);
    if (g === null) log.warn('exit attempt gas unknown: not charged', { positionId: p.id, txHash: o.txHash });
    else chargeGas(p.id, g);
  };

  // Never sell at a loss: the cost basis and a gas estimate must be known.
  const never = ctx.risk.exits.neverSellAtLoss;
  const cost = big(p.cost_wei);
  const bought = big(p.tokens_bought);
  let gasPerTx = 0n;
  if (never) {
    if (cost <= 0n || bought <= 0n) return hold('never sell at a loss: the cost basis is unknown, holding');
    try {
      gasPerTx = (await publicClient.getGasPrice()) * AGENT_PARAMS.gasUnitsPerTx;
    } catch (e) {
      return hold(`never sell at a loss: gas price unknown (${errMsg(e)}), cannot check the sale covers entry after gas: holding`);
    }
  }
  /** Least HYPE this sale may return: the entry value of the tokens plus the gas of `txs` transactions. */
  const floorOf = (amount: bigint, txs: bigint): bigint => (amount * cost + bought - 1n) / bought + gasPerTx * txs;
  /** Null when the worst allowed fill minus gas covers entry; else why the sale is held. */
  const atLoss = (amount: bigint, quoted: bigint, txs: bigint): string | null => {
    if (!never) return null;
    const worst = minOut(quoted, ctx.risk.slippageBps);
    const gas = gasPerTx * txs;
    const entry = floorOf(amount, 0n);
    if (worst - gas >= entry) return null;
    return `never sell at a loss: the worst allowed fill ${say(worst)} HYPE minus gas ${say(gas)} HYPE is under the entry value ${say(entry)} HYPE of ${say(amount)} tokens, holding`;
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
  const needsApprove = allowance === null || allowance < amount;
  const txs = needsApprove ? 2n : 1n;
  // Checked before the approval too, so no approval gas is spent on a sale that would be held.
  const early = atLoss(amount, size.quoted, txs);
  if (early) return hold(early);
  let approveOut: TxOutcome | null = null;
  if (needsApprove) {
    const ap = buildApprove(token, MONTRA.LaunchRouter, left);
    const { out, error } = await send({ role: 'AGENT', purpose: 'approve', to: ap.to, data: ap.data, value: ap.value, ref: token }, ctx.dryRun);
    if (!out) return refuse(`approve error: ${error}`);
    await charge(out); // the approval's gas is a cost of the position whether or not the sale follows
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
  const late = atLoss(amount, quoted, txs);
  if (late) return hold(late);
  let min = minOut(quoted, ctx.risk.slippageBps);
  if (never) {
    // The chain itself refuses a fill under entry + gas.
    const floor = floorOf(amount, txs);
    if (floor > min) min = floor;
  }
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
  const { out, error } = await send({
    role: 'AGENT',
    purpose: 'trade_sell',
    to: tx.to,
    data: tx.data,
    value: tx.value,
    ref: token,
    costBasis: { positionId: p.id, costWei: cost, tokensBought: bought },
  }, ctx.dryRun);
  if (!out) return refuse(`sell error: ${error}`, wouldBe);
  if (out.status === 'sent') {
    // Left this machine, no receipt yet: pending, never sent again. src/agent/pending.ts settles it.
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
      // The approval's gas was already charged to the position above.
      approveGasWei: null,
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
      await charge(out); // a reverted sale still paid its gas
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
    // The approval's gas was charged to the position when it confirmed: only the sale's own gas here.
    const sellGas = await gasFeeWei(out);
    if (sellGas === null) gasNote = 'gas fee unknown: proceeds are before gas';
    gasWei = sellGas ?? 0n;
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

  const finalCost = big(rec.position.cost_wei);
  const pnl = rec.closed ? big(rec.position.proceeds_wei) - finalCost : null;
  const payload: ExitPayload = {
    positionId: p.id,
    token,
    symbol: signalByToken(token)?.symbol ?? null,
    reason: label,
    soldTokens: fmt(amount),
    proceedsHype: amountOut === null ? null : fmt(amountOut),
    pnlHype: pnl === null ? null : fmt(pnl),
    pnlPct: pnl === null || finalCost <= 0n ? null : Number((pnl * 1_000_000n) / finalCost) / 10_000,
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
