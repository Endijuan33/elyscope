/**
 * Balances, capital and PnL derived from the journal and the chain.
 *
 * Live mode reads balances from the chain. Dry-run uses a paper wallet built
 * only from the journal: capital_events + simulated sells - simulated buys -
 * simulated settlement transfers (AGENT), and simulated collections +
 * settlement transfers in - simulated buybacks (BUYBACK). Writers must keep
 * those tables complete for the paper balance to be right.
 */
import type { Address } from './config.js';
import { config } from './config.js';
import { publicClient } from './chain.js';
import { db } from './db.js';
import type { WalletRole } from './env.js';
import { quoteExactIn, tokenView } from './montra/core.js';
import { isRevertOf } from './montra/refusal.js';

const big = (v: unknown): bigint => {
  try {
    return BigInt(String(v ?? '0'));
  } catch {
    return 0n;
  }
};

function sum(sql: string, ...params: unknown[]): bigint {
  return (db().prepare(sql).all(...params) as Array<{ v: string | null }>).reduce((a, r) => a + big(r.v), 0n);
}

const flag = (dryRun: boolean): number => (dryRun ? 1 : 0);

/** Capital in (start + fee deposits + top-ups), never profit. */
export function capitalInWei(dryRun: boolean): bigint {
  return sum('select amount_wei v from capital_events where dry_run = ?', flag(dryRun));
}

/** Everything settlements took out of the agent wallet (buyback + costs). */
export function takenOutWei(dryRun: boolean): bigint {
  return sum(
    `select value_wei v from sends where purpose = 'settle_transfer' and dry_run = ? and status in ('simulated','confirmed')`,
    flag(dryRun),
  );
}

export interface OpenPosition {
  id: number;
  token: string;
  tokens_left: string;
  cost_wei: string;
  opened_at: number;
  /** 'open' counts against maxOpenPositions; 'parked' (open longer than exits.parkAfterHours) does not. */
  status: 'open' | 'parked';
  parked_at: number | null;
}

/**
 * Statuses of a position that still holds its tokens: 'open', and 'parked' (open
 * longer than exits.parkAfterHours without its take-profit). Both are watched by
 * the exit loop, valued in equity and never sold at a loss; only 'open' takes a
 * slot of maxOpenPositions.
 */
export const HELD_STATUSES = `('open','parked')`;

/** Every position that still holds tokens: open and parked. Equity, settlement and the site use this. */
export function heldPositions(dryRun: boolean): OpenPosition[] {
  return db()
    .prepare(
      `select id, token, tokens_left, cost_wei, opened_at, status, parked_at from positions where status in ${HELD_STATUSES} and dry_run = ? order by id`,
    )
    .all(flag(dryRun)) as OpenPosition[];
}

/** Open positions only (parked ones excluded). */
export function openPositions(dryRun: boolean): OpenPosition[] {
  return heldPositions(dryRun).filter((p) => p.status === 'open');
}

/** Positions that take a slot of maxOpenPositions: status 'open' only, parked ones are free. */
export function openPositionCount(dryRun: boolean): number {
  return (db().prepare(`select count(*) n from positions where status = 'open' and dry_run = ?`).get(flag(dryRun)) as { n: number }).n;
}

export function parkedPositionCount(dryRun: boolean): number {
  return (db().prepare(`select count(*) n from positions where status = 'parked' and dry_run = ?`).get(flag(dryRun)) as { n: number }).n;
}

/** Realized PnL in HYPE wei of positions closed at or after `since` (unix seconds). */
export function realizedPnlWeiSince(since: number, dryRun: boolean): bigint {
  const rows = db()
    .prepare(
      `select cost_wei, proceeds_wei from positions where status = 'closed' and dry_run = ? and closed_at >= ?`,
    )
    .all(flag(dryRun), since) as Array<{ cost_wei: string; proceeds_wei: string }>;
  return rows.reduce((a, r) => a + big(r.proceeds_wei) - big(r.cost_wei), 0n);
}

/** Dry-run only: the paper balance of AGENT or BUYBACK from the journal. */
export function paperBalanceWei(role: WalletRole): bigint {
  if (role === 'AGENT') {
    return (
      capitalInWei(true) +
      sum(`select amount_out v from trades where dry_run = 1 and side = 'sell' and status = 'simulated'`) -
      sum(`select amount_in v from trades where dry_run = 1 and side = 'buy' and status = 'simulated'`) -
      takenOutWei(true)
    );
  }
  if (role === 'BUYBACK') {
    const buyback = config.wallets.BUYBACK?.toLowerCase() ?? '';
    return (
      sum(
        `select amount_wei v from collections where dry_run = 1 and role = 'BUYBACK' and status in ('simulated','done')`,
      ) +
      sum(
        `select value_wei v from sends where dry_run = 1 and purpose = 'settle_transfer' and status = 'simulated' and lower(to_addr) = ?`,
        buyback,
      ) -
      sum(`select hype_in_wei v from burns where dry_run = 1 and status in ('simulated','done')`)
    );
  }
  return 0n;
}

/** Live: chain balance. Dry-run: paper balance for AGENT/BUYBACK, chain for the rest. Null if unknown. */
export async function walletBalanceWei(role: WalletRole, dryRun: boolean): Promise<bigint | null> {
  if (dryRun && (role === 'AGENT' || role === 'BUYBACK')) return paperBalanceWei(role);
  const address = config.wallets[role];
  if (!address) return null;
  try {
    return await publicClient.getBalance({ address });
  } catch {
    return null;
  }
}

/** Sell-side value of `amount` tokens in HYPE wei, or null when it cannot be quoted. */
export async function sellValueWei(token: Address, amount: bigint): Promise<bigint | null> {
  if (amount <= 0n) return 0n;
  try {
    const v = await tokenView(token);
    return await quoteExactIn(v.key, !v.config.quoteIsCurrency0, amount);
  } catch {
    return null;
  }
}

/**
 * AGENT equity for the RISK checks only (drawdown). Like agentEquityWei, except a
 * position the pool refuses to buy back (a real contract refusal, not an RPC
 * failure) counts as 0: the worst case, which can only make the drawdown stop trip
 * sooner, and one rugged position no longer blocks every buy forever. An RPC
 * failure still makes equity unknown. Never use this for display.
 */
export async function agentEquityForRiskWei(
  dryRun: boolean,
): Promise<{ equity: bigint | null; unknown: string[]; unsellable: string[] }> {
  const unknown: string[] = [];
  const unsellable: string[] = [];
  const balance = await walletBalanceWei('AGENT', dryRun);
  if (balance === null) unknown.push('agent balance');
  let total = balance ?? 0n;
  // Parked positions still hold their tokens: they count in equity like open ones.
  for (const p of heldPositions(dryRun)) {
    const amount = big(p.tokens_left);
    if (amount <= 0n) continue;
    try {
      const v = await tokenView(p.token as Address);
      total += await quoteExactIn(v.key, !v.config.quoteIsCurrency0, amount);
    } catch (e) {
      if (isRevertOf(e, 'quoteExactIn')) unsellable.push(`position ${p.id} (${p.token})`);
      else unknown.push(`position ${p.id} (${p.token})`);
    }
  }
  return { equity: unknown.length ? null : total, unknown, unsellable };
}

/** AGENT equity in HYPE wei: balance plus every open or parked position at its sell quote. Null when anything is unknown. */
export async function agentEquityWei(dryRun: boolean): Promise<{ equity: bigint | null; unknown: string[] }> {
  const unknown: string[] = [];
  const balance = await walletBalanceWei('AGENT', dryRun);
  if (balance === null) unknown.push('agent balance');
  let total = balance ?? 0n;
  for (const p of heldPositions(dryRun)) {
    const v = await sellValueWei(p.token as Address, big(p.tokens_left));
    if (v === null) unknown.push(`position ${p.id} (${p.token})`);
    else total += v;
  }
  return { equity: unknown.length ? null : total, unknown };
}
