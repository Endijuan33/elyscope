/**
 * The agent's journal: decisions (every step and refusal with its reasons),
 * positions and trades. Paper trades are written with status 'simulated' so
 * the paper ledger in src/ledger.ts stays exact:
 *   paper balance = capital + simulated sell amount_out - simulated buy amount_in - settlements
 * and realized PnL = proceeds - cost of closed positions.
 */
import { fmtAmount } from '../units.js';
import { db, now, toJson } from '../db.js';
import { logger } from '../log.js';
import type { UsdPrice } from '../price.js';
import { stableReason } from './reasons.js';

const log = logger('agent');

export type Stage = 'copy' | 'onchain' | 'builder' | 'gate' | 'sizing' | 'risk' | 'post' | 'send' | 'exit';
export type Action = 'buy' | 'skip' | 'sell' | 'hold' | 'refused';

export interface Step {
  stage: Stage;
  action: Action;
  reason: string;
  sizeWei?: bigint | null;
  sizeUsd?: number | null;
  data?: unknown;
}

export interface SignalMeta {
  onchainScore: number | null;
  builderScore: number | null;
  builderVerdict: string | null;
  githubUrl: string | null;
}

export const NO_META: SignalMeta = { onchainScore: null, builderScore: null, builderVerdict: null, githubUrl: null };

export const big = (v: unknown): bigint => {
  try {
    return BigInt(String(v ?? '0'));
  } catch {
    return 0n;
  }
};

const flag = (dryRun: boolean): number => (dryRun ? 1 : 0);

// ---------------------------------------------------------------------------
// Decisions

export function insertDecision(token: string | null, meta: SignalMeta, step: Step, dryRun: boolean, at: number = now()): number {
  const sizeUsd = typeof step.sizeUsd === 'number' && Number.isFinite(step.sizeUsd) ? step.sizeUsd : null;
  const r = db()
    .prepare(
      `insert into decisions (at, token, action, stage, reason, onchain_score, builder_score, builder_verdict, github_url, size_wei, size_usd, data_json, dry_run)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      at,
      token ? token.toLowerCase() : null,
      step.action,
      step.stage,
      step.reason,
      meta.onchainScore,
      meta.builderScore,
      meta.builderVerdict,
      meta.githubUrl,
      step.sizeWei === undefined || step.sizeWei === null ? null : step.sizeWei.toString(),
      sizeUsd,
      step.data === undefined ? null : toJson(step.data),
      flag(dryRun),
    );
  log.info('decision', { token, stage: step.stage, action: step.action, reason: step.reason, dryRun });
  return Number(r.lastInsertRowid);
}

interface DecisionKeyRow {
  stage: string;
  action: string;
  reason: string;
}

export function lastDecision(token: string, dryRun: boolean): DecisionKeyRow | undefined {
  return db()
    // Builders List status lines (stage 'builders') are not agent decisions.
    .prepare(`select stage, action, reason from decisions where token = ? and dry_run = ? and stage <> 'builders' order by id desc limit 1`)
    .get(token.toLowerCase(), flag(dryRun)) as DecisionKeyRow | undefined;
}

export const decisionKey = (d: DecisionKeyRow): string => `${d.stage}|${d.action}|${stableReason(d.reason)}`;

/**
 * Writes the steps of one evaluation. Unless `force`, nothing is written when
 * the final step equals the last journaled decision for the token (same stage,
 * action and reason): the journal records each change, not every loop.
 */
export function journalSteps(token: string, meta: SignalMeta, steps: Step[], dryRun: boolean, force = false): boolean {
  const final = steps[steps.length - 1];
  if (!final) return false;
  if (!force) {
    const last = lastDecision(token, dryRun);
    if (last && decisionKey(last) === decisionKey(final)) return false;
  }
  const at = now();
  db().transaction(() => {
    for (const s of steps) insertDecision(token, meta, s, dryRun, at);
  }).immediate();
  return true;
}

// ---------------------------------------------------------------------------
// Positions and trades

export interface PositionRow {
  id: number;
  token: string;
  opened_at: number;
  closed_at: number | null;
  status: string;
  dry_run: number;
  cost_wei: string;
  tokens_bought: string;
  tokens_left: string;
  proceeds_wei: string;
  peak_value_wei: string | null;
  tp_done: string;
  exit_reason: string | null;
  builder_verdict: string | null;
  call_post_id: number | null;
  /** Set when the position was parked (status 'parked'), else null. */
  parked_at?: number | null;
}

/**
 * Every position the exit loop watches: open AND parked. A parked position frees
 * its slot of maxOpenPositions but still waits for its take-profit exactly like
 * an open one, and is never sold at a loss.
 */
export function openPositionRows(dryRun: boolean): PositionRow[] {
  return db()
    .prepare(`select * from positions where status in ('open','parked') and dry_run = ? order by id`)
    .all(flag(dryRun)) as PositionRow[];
}

export function getPosition(id: number): PositionRow | undefined {
  return db().prepare('select * from positions where id = ?').get(id) as PositionRow | undefined;
}

/** One entry per token and mode: a token the agent already traded is not bought again (one call per token). */
export function hasPosition(token: string, dryRun: boolean): boolean {
  return !!db().prepare('select 1 from positions where token = ? and dry_run = ? limit 1').get(token.toLowerCase(), flag(dryRun));
}

export function parseTpDone(json: string | null): number[] {
  try {
    const v: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : [];
  } catch {
    return [];
  }
}

/** 'sent': the transaction left (live) but no receipt was seen yet; src/agent/pending.ts settles it. */
export type TradeStatus = 'simulated' | 'sent' | 'confirmed' | 'failed';

export interface TradeInsert {
  positionId: number | null;
  token: string;
  side: 'buy' | 'sell';
  at: number;
  dryRun: boolean;
  amountIn: bigint;
  amountOut: bigint | null;
  quotedOut: bigint | null;
  minOut: bigint | null;
  usd: UsdPrice | null;
  txHash: string | null;
  status: TradeStatus;
  reason: string | null;
}

export function insertTrade(t: TradeInsert): number {
  const r = db()
    .prepare(
      `insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, quoted_out, min_out, usd_per_hype, usd_source, tx_hash, status, reason)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      t.positionId,
      t.token.toLowerCase(),
      t.side,
      t.at,
      flag(t.dryRun),
      t.amountIn.toString(),
      t.amountOut === null ? null : t.amountOut.toString(),
      t.quotedOut === null ? null : t.quotedOut.toString(),
      t.minOut === null ? null : t.minOut.toString(),
      t.usd?.usd ?? null,
      t.usd?.source ?? null,
      t.txHash,
      t.status,
      t.reason,
    );
  return Number(r.lastInsertRowid);
}

/**
 * exit_reason prefix of an open live position whose received tokens are not
 * known (no Swapped event, balance unreadable). The trade keeps amount_out
 * NULL; the position holds min_out (the least the router could deliver) until
 * the exit loop reconciles it from the chain balance. Never a made-up number.
 */
export const TOKENS_UNKNOWN = 'tokens received unknown';

export interface BuyRecord {
  token: string;
  at: number;
  dryRun: boolean;
  /** HYPE the swap took. */
  amountIn: bigint;
  /** Live only: gas paid for the buy (added to the position's cost). Null in dry-run or when unknown. */
  gasWei: bigint | null;
  /** Tokens received: the Swapped event when live, the fresh quote in dry-run. Null when unknown. */
  tokens: bigint | null;
  quotedOut: bigint | null;
  minOut: bigint;
  usd: UsdPrice | null;
  txHash: string | null;
  status: 'simulated' | 'confirmed' | 'sent';
  note: string | null;
  builderVerdict: string | null;
  callPostId: number | null;
  /** exit_reason to mark the position with (defaults to the TOKENS_UNKNOWN note when tokens is null). */
  flag?: string | null;
}

export function recordBuy(b: BuyRecord): { positionId: number; tradeId: number } {
  return db().transaction(() => {
    const cost = b.amountIn + (b.gasWei ?? 0n);
    const held = b.tokens ?? b.minOut;
    const flagged =
      b.flag ?? (b.tokens === null ? `${TOKENS_UNKNOWN}: holding min_out ${held} until the chain balance is read (review the tx)` : null);
    const p = db()
      .prepare(
        `insert into positions (token, opened_at, status, dry_run, cost_wei, tokens_bought, tokens_left, proceeds_wei, peak_value_wei, tp_done, exit_reason, builder_verdict, call_post_id)
         values (?, ?, 'open', ?, ?, ?, ?, '0', null, '[]', ?, ?, ?)`,
      )
      .run(b.token.toLowerCase(), b.at, flag(b.dryRun), cost.toString(), held.toString(), held.toString(), flagged, b.builderVerdict, b.callPostId);
    const positionId = Number(p.lastInsertRowid);
    const tradeId = insertTrade({
      positionId,
      token: b.token,
      side: 'buy',
      at: b.at,
      dryRun: b.dryRun,
      amountIn: b.amountIn,
      amountOut: b.tokens,
      quotedOut: b.quotedOut,
      minOut: b.minOut,
      usd: b.usd,
      txHash: b.txHash,
      status: b.status,
      reason: b.note,
    });
    return { positionId, tradeId };
  }).immediate();
}

export interface SellRecord {
  position: PositionRow;
  at: number;
  dryRun: boolean;
  tokensSold: bigint;
  /** HYPE received: the Swapped event when live, the fresh quote in dry-run. Null when unknown. */
  amountOut: bigint | null;
  /** Live only: gas for the approve and the sell (taken off the proceeds). Null in dry-run or when unknown. */
  gasWei: bigint | null;
  quotedOut: bigint | null;
  minOut: bigint;
  usd: UsdPrice | null;
  txHash: string | null;
  status: 'simulated' | 'confirmed';
  note: string | null;
  /** Settles this existing (pending) trade row instead of inserting a new one. */
  tradeId?: number;
  /** Sell everything left and close the position. */
  close: boolean;
  /** Close the position after this sale and keep the tokens left in the wallet as a moonbag. */
  moonbag?: boolean;
  exitReason: string;
  tpHit: number[];
  /** Peak value of tokens_left before this sale (rescaled to what is left after it). */
  peakValueWei: bigint | null;
}

export interface SellResult {
  tradeId: number;
  closed: boolean;
  /** Set when the position stays open because the proceeds are unknown (needs a human). */
  needsReview: boolean;
  position: PositionRow;
}

export function recordSell(s: SellRecord): SellResult {
  return db().transaction(() => {
    const p = s.position;
    let tradeId: number;
    if (s.tradeId !== undefined) {
      tradeId = s.tradeId;
      db()
        .prepare('update trades set status = ?, amount_out = ?, reason = coalesce(?, reason) where id = ?')
        .run(s.status, s.amountOut === null ? null : s.amountOut.toString(), s.note, tradeId);
    } else {
      tradeId = insertTrade({
        positionId: p.id,
        token: p.token,
        side: 'sell',
        at: s.at,
        dryRun: s.dryRun,
        amountIn: s.tokensSold,
        amountOut: s.amountOut,
        quotedOut: s.quotedOut,
        minOut: s.minOut,
        usd: s.usd,
        txHash: s.txHash,
        status: s.status,
        reason: s.note,
      });
    }
    const before = big(p.tokens_left);
    let left = before - s.tokensSold;
    if (left < 0n || (s.close && !s.moonbag)) left = 0n;
    const needsReview = s.amountOut === null;
    const proceeds = big(p.proceeds_wei) + (s.amountOut ?? 0n) - (s.gasWei ?? 0n);
    const tpDone = [...new Set([...parseTpDone(p.tp_done), ...s.tpHit])].sort((a, b) => a - b);
    const peak = left > 0n && s.peakValueWei !== null && before > 0n ? (s.peakValueWei * left) / before : null;
    const closed = (left === 0n || s.moonbag === true) && !needsReview;
    const exitReason = needsReview
      ? `proceeds unknown after ${s.txHash ?? 'the sale'}: review by hand before trusting PnL`
      : closed
        ? left > 0n
          ? `${s.exitReason}, moonbag kept: ${fmtAmount(left)} tokens`
          : s.exitReason
        : p.exit_reason;
    // A sale that does not close the position keeps its status: open stays open, parked stays parked.
    db()
      .prepare(
        `update positions set tokens_left = ?, proceeds_wei = ?, tp_done = ?, peak_value_wei = ?,
         status = case when ? = 1 then 'closed' when status = 'parked' then 'parked' else 'open' end, closed_at = ?, exit_reason = ? where id = ?`,
      )
      .run(
        left.toString(),
        proceeds.toString(),
        JSON.stringify(tpDone),
        peak === null ? null : peak.toString(),
        closed ? 1 : 0,
        closed ? s.at : null,
        exitReason,
        p.id,
      );
    return { tradeId, closed, needsReview, position: getPosition(p.id)! };
  }).immediate();
}

/** Live only: replace a TOKENS_UNKNOWN position's placeholder with the balance read from the chain. */
export function reconcileTokens(positionId: number, chainBalance: bigint): PositionRow {
  db()
    .prepare(`update positions set tokens_bought = ?, tokens_left = ?, exit_reason = null where id = ? and status in ('open','parked')`)
    .run(chainBalance.toString(), chainBalance.toString(), positionId);
  log.info('position tokens reconciled from the chain', { positionId, tokens: chainBalance.toString() });
  return getPosition(positionId)!;
}

/**
 * Live only: gas paid by an exit attempt that sold nothing (an approval before a
 * refused or reverted sale, a reverted sale) is added to the position's cost
 * (cost_wei is "HYPE spent, fees included"), so realized PnL counts every
 * attempt. The gas of a sale that went through comes off its proceeds instead
 * (recordSell), so nothing is counted twice.
 */
export function chargeGas(positionId: number, gasWei: bigint): void {
  if (gasWei <= 0n) return;
  const p = getPosition(positionId);
  if (!p) return;
  db().prepare('update positions set cost_wei = ? where id = ?').run((big(p.cost_wei) + gasWei).toString(), positionId);
  log.info('exit attempt gas charged to the position', { positionId, gasWei: gasWei.toString() });
}

export function setPeakValue(positionId: number, peakWei: bigint | null): void {
  db()
    .prepare('update positions set peak_value_wei = ? where id = ?')
    .run(peakWei === null ? null : peakWei.toString(), positionId);
}

/** The trade of this position still waiting for its receipt (live), if any. */
export function pendingTradeOf(positionId: number): { id: number; side: string; tx_hash: string | null } | undefined {
  return db()
    .prepare(`select id, side, tx_hash from trades where position_id = ? and status = 'sent' order by id limit 1`)
    .get(positionId) as { id: number; side: string; tx_hash: string | null } | undefined;
}
