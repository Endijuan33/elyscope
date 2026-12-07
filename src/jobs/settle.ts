/**
 * Phase 7: weekly profit settlement with a high-water mark.
 *
 * RULES (docs/SPEC.md phase 7 and docs/CONTEXT.md note 8, which wins):
 * - Once a week at risk.settlement.schedule, in risk.timezone.
 * - Capital is the starting $100, every AGENT fee deposit and every manual
 *   top-up (capital_events). Capital is never profit.
 * - Only when ALL positions are closed (only closed trades count); otherwise
 *   the week is skipped and says so.
 * - The math runs in HYPE (the agent trades in HYPE); USD is used only for the
 *   minimum (risk.settlement.minProfitUsd, about $20) and for display:
 *       profitToDate = walletValue + takenOut - capitalIn
 *       profit       = profitToDate - hwm
 *   and after an executed settlement hwm = profitToDate. Adding back takenOut
 *   (what earlier settlements moved out) keeps the 30% that stayed from being
 *   counted against the wallet forever.
 * - A losing week (profit <= 0) or a profit under the minimum moves nothing:
 *   the HWM stays, so a small profit still counts next week.
 * - Otherwise: buybackPct (60%) to BUYBACK for buyback + burn, costsPct (10%)
 *   to COSTS_ADDRESS, staysPct (30%) stays in the AGENT wallet.
 *
 * FLOW
 * 1. One settlements row per ISO week and mode (week like 2026-W49): settle,
 *    roll ('rolled') or skip ('skipped'), with the full math printed.
 * 2. A settle row is 'approved' at once in dry-run. Live, the first
 *    risk.settlement.liveApprovalsRequired executed settlements stop at
 *    'pending_approval' and wait for the owner's Telegram /approve, which flips
 *    the row to 'approved'; the jobs service then executes it.
 * 3. Executing: sendTx 'settle_transfer' (settlementId) to COSTS_ADDRESS for
 *    the costs share and to BUYBACK for the buyback share. Each transfer is made
 *    once (a retry skips what was already sent). When both are made the row is
 *    'done' and the HWM moves, then the buyback routine spends exactly the
 *    buyback share (burns.source 'settlement'), then publish('settlement').
 *    If the buyback part stops early, its HYPE stays in BUYBACK and the next
 *    buyback run burns it.
 * 4. While one settlement waits for approval or execution, the next week skips
 *    (one settlement at a time, so the same profit is never paid twice).
 */
import { formatEther, parseEther } from 'viem';
import { config, type Address } from '../config.js';
import { db, kvGet, kvSet, now, toJson } from '../db.js';
import { capitalInWei, openPositions, takenOutWei, walletBalanceWei } from '../ledger.js';
import { errMsg, logger } from '../log.js';
import { hypeUsd, type UsdPrice } from '../price.js';
import { loadRisk, type Risk } from '../risk.js';
import { sendTx } from '../sender.js';
import { isKilled, isPaused } from '../state.js';
import { runBuyback, type BuybackResult } from './buyback.js';
import { sendAlert } from './monitor.js';
import { formatSlot, isoWeekLabel, parseSchedule, prevRun } from './schedule.js';
import { configuredLive, hypeOrNull, plain, safePublish, toBig } from './util.js';

const log = logger('jobs.settle');

// ---------------------------------------------------------------------------
// The pure function

export interface SettleInput {
  /** AGENT wallet value in HYPE wei with every position closed. */
  walletValue: bigint;
  /** Start + fee deposits + top-ups, in HYPE wei. */
  capitalIn: bigint;
  /** Everything earlier settlements moved out (buyback + costs). */
  takenOut: bigint;
  /** High-water mark as cumulative net profit (profitToDate at the last executed settlement). */
  hwm: bigint;
  /** The minimum profit in HYPE wei (minProfitUsd converted at the current price). */
  minProfit: bigint;
  openPositions: number;
}

export interface SettlementSplit {
  buybackPct: number;
  costsPct: number;
  staysPct: number;
}

export interface SettleResult {
  action: 'settle' | 'roll' | 'skip';
  /** Profit above the HWM (negative in a losing week). Null when skipped: not known with positions open. */
  profit: bigint | null;
  profitToDate: bigint | null;
  buyback: bigint;
  costs: bigint;
  stays: bigint;
  newHwm: bigint;
  walletAfter: bigint;
  reason: string;
}

const pctBps = (p: number): bigint => BigInt(Math.round(p * 100));

export function settle(input: SettleInput, split: SettlementSplit = loadRisk().settlement): SettleResult {
  const { walletValue, capitalIn, takenOut, hwm, minProfit, openPositions: open } = input;
  if (walletValue < 0n || capitalIn < 0n || takenOut < 0n || hwm < 0n || minProfit < 0n) {
    throw new Error('settle(): amounts cannot be negative');
  }
  const bb = pctBps(split.buybackPct);
  const cs = pctBps(split.costsPct);
  const st = pctBps(split.staysPct);
  if (bb < 0n || cs < 0n || st < 0n || bb + cs + st !== 10_000n) throw new Error('settle(): the split must add up to 100%');

  const nothing = { buyback: 0n, costs: 0n, stays: 0n, newHwm: hwm, walletAfter: walletValue };
  if (open > 0) {
    return {
      action: 'skip',
      profit: null,
      profitToDate: null,
      ...nothing,
      reason: `${open} open position(s): the settlement runs only when every position is closed (only closed trades count)`,
    };
  }
  const profitToDate = walletValue + takenOut - capitalIn;
  const profit = profitToDate - hwm;
  if (profit <= 0n) {
    return {
      action: 'roll',
      profit,
      profitToDate,
      ...nothing,
      reason:
        profit < 0n
          ? `${formatEther(-profit)} HYPE below the high-water mark: a losing week, no buyback, and nothing counts as profit until the wallet is back above it`
          : 'no profit above the high-water mark: no buyback',
    };
  }
  if (profit < minProfit) {
    return {
      action: 'roll',
      profit,
      profitToDate,
      ...nothing,
      reason: `profit ${formatEther(profit)} HYPE is under the ${formatEther(minProfit)} HYPE minimum: it rolls to next week (the high-water mark stays, so it still counts)`,
    };
  }
  const buyback = (profit * bb) / 10_000n;
  const costs = (profit * cs) / 10_000n;
  const stays = profit - buyback - costs;
  return {
    action: 'settle',
    profit,
    profitToDate,
    buyback,
    costs,
    stays,
    newHwm: profitToDate,
    walletAfter: walletValue - buyback - costs,
    reason: `profit ${formatEther(profit)} HYPE above the high-water mark: ${split.buybackPct}% buyback and burn, ${split.costsPct}% running costs, ${split.staysPct}% stays`,
  };
}

// ---------------------------------------------------------------------------
// The job

interface SettlementRow {
  id: number;
  week: string;
  at: number;
  dry_run: number;
  status: string;
  wallet_value_wei: string | null;
  capital_in_wei: string | null;
  taken_out_wei: string | null;
  hwm_before_wei: string | null;
  profit_wei: string | null;
  buyback_wei: string | null;
  costs_wei: string | null;
  stays_wei: string | null;
  hwm_after_wei: string | null;
  wallet_after_wei: string | null;
  usd_per_hype: number | null;
  reason: string | null;
  txs_json: string | null;
  approved_by: string | null;
}

export interface SettlementTxs {
  costs: string | null;
  buyback: string | null;
  swaps: string[];
  burns: string[];
}

export interface SettlementRunResult {
  id: number | null;
  week: string;
  dryRun: boolean;
  /** The row's status after this run. */
  status: string;
  action: 'settle' | 'roll' | 'skip' | null;
  math: SettleResult | null;
  reason: string;
  txs: SettlementTxs;
  buyback: BuybackResult | null;
  lines: string[];
}

/** Retry an approved settlement at most this often. */
const RETRY_GAP_SEC = 600;
/** An approved settlement that moved nothing is given up (status 'failed', the profit rolls) after this many attempts. */
const MAX_ATTEMPTS_WITHOUT_TRANSFER = 6;

const emptyTxs = (): SettlementTxs => ({ costs: null, buyback: null, swaps: [], burns: [] });

function parseTxs(json: string | null): SettlementTxs {
  if (!json) return emptyTxs();
  try {
    const v = JSON.parse(json) as Partial<SettlementTxs>;
    return { costs: v.costs ?? null, buyback: v.buyback ?? null, swaps: v.swaps ?? [], burns: v.burns ?? [] };
  } catch {
    return emptyTxs();
  }
}

const txList = (t: SettlementTxs): string[] => [t.costs, t.buyback, ...t.swaps, ...t.burns].filter((x): x is string => !!x);

function rowByWeek(week: string, flag: number): SettlementRow | undefined {
  return db().prepare('select * from settlements where week = ? and dry_run = ?').get(week, flag) as SettlementRow | undefined;
}

function rowById(id: number): SettlementRow | undefined {
  return db().prepare('select * from settlements where id = ?').get(id) as SettlementRow | undefined;
}

/** The HWM: profitToDate at the last executed settlement of this mode (0 before the first). */
export function currentHwm(dryRun: boolean): bigint {
  const r = db()
    .prepare(`select hwm_after_wei from settlements where dry_run = ? and status = 'done' order by at desc, id desc limit 1`)
    .get(dryRun ? 1 : 0) as { hwm_after_wei: string | null } | undefined;
  return toBig(r?.hwm_after_wei) ?? 0n;
}

function transferMade(id: number, to: Address, dryRun: boolean): { tx_hash: string | null } | undefined {
  return db()
    .prepare(
      `select tx_hash from sends where purpose = 'settle_transfer' and ref = ? and lower(to_addr) = ? and dry_run = ? and status in ('simulated','sent','confirmed') order by id desc limit 1`,
    )
    .get(String(id), to.toLowerCase(), dryRun ? 1 : 0) as { tx_hash: string | null } | undefined;
}

interface RowFields {
  week: string;
  dryRun: boolean;
  status: string;
  walletValue: bigint | null;
  capitalIn: bigint | null;
  takenOut: bigint | null;
  hwmBefore: bigint;
  math: SettleResult | null;
  usd: number | null;
  reason: string;
  approvedBy: string | null;
}

function writeRow(existingId: number | null, f: RowFields): number {
  const m = f.math;
  const skip = !m || m.action === 'skip';
  const vals = [
    now(),
    f.status,
    f.walletValue?.toString() ?? null,
    f.capitalIn?.toString() ?? null,
    f.takenOut?.toString() ?? null,
    f.hwmBefore.toString(),
    m?.profit?.toString() ?? null,
    skip ? null : m.buyback.toString(),
    skip ? null : m.costs.toString(),
    skip ? null : m.stays.toString(),
    (m?.newHwm ?? f.hwmBefore).toString(),
    skip ? null : m.walletAfter.toString(),
    f.usd,
    f.reason,
    f.approvedBy,
  ];
  if (existingId !== null) {
    db()
      .prepare(
        `update settlements set at = ?, status = ?, wallet_value_wei = ?, capital_in_wei = ?, taken_out_wei = ?, hwm_before_wei = ?,
         profit_wei = ?, buyback_wei = ?, costs_wei = ?, stays_wei = ?, hwm_after_wei = ?, wallet_after_wei = ?, usd_per_hype = ?,
         reason = ?, approved_by = ?, txs_json = null where id = ?`,
      )
      .run(...vals, existingId);
    return existingId;
  }
  const r = db()
    .prepare(
      `insert into settlements (at, status, wallet_value_wei, capital_in_wei, taken_out_wei, hwm_before_wei, profit_wei, buyback_wei,
       costs_wei, stays_wei, hwm_after_wei, wallet_after_wei, usd_per_hype, reason, approved_by, week, dry_run)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(...vals, f.week, f.dryRun ? 1 : 0);
  return Number(r.lastInsertRowid);
}

const h = (wei: bigint | null | undefined): string => (wei === null || wei === undefined ? 'unknown' : `${formatEther(wei)} HYPE`);

function mathLines(
  m: SettleResult,
  s: { wallet: bigint; capitalIn: bigint; takenOut: bigint; hwm: bigint; minProfit: bigint | null; price: UsdPrice | null; open: number; risk: Risk; dryRun: boolean },
): string[] {
  const usd = (wei: bigint | null): string =>
    wei === null || !s.price ? '' : ` (about ${(Number(formatEther(wei)) * s.price.usd).toFixed(2)} USD)`;
  const lines = [
    `  open positions       ${s.open}`,
    `  wallet value         ${h(s.wallet)}${usd(s.wallet)} (${s.dryRun ? 'paper wallet' : 'on chain'}, every position closed)`,
    `  capital in           ${h(s.capitalIn)} (start + fee deposits + top-ups: capital, never profit)`,
    `  taken out so far     ${h(s.takenOut)} (earlier settlement transfers)`,
    `  profit to date       ${h(m.profitToDate)} = wallet value + taken out - capital in`,
    `  high-water mark      ${h(s.hwm)} (profit to date at the last executed settlement)`,
    `  profit this week     ${h(m.profit)}${usd(m.profit)} = profit to date - high-water mark`,
    `  minimum              ${s.risk.settlement.minProfitUsd} USD = ${s.minProfit === null ? 'unknown (no HYPE/USD price)' : h(s.minProfit)}${s.price ? ` at ${s.price.usd} USD per HYPE from ${s.price.source}` : ''}`,
    `  decision             ${m.action}: ${m.reason}`,
  ];
  if (m.action === 'settle') {
    lines.push(
      `  buyback ${s.risk.settlement.buybackPct}%          ${h(m.buyback)}${usd(m.buyback)} to BUYBACK, bought back and burned`,
      `  costs ${s.risk.settlement.costsPct}%            ${h(m.costs)}${usd(m.costs)} to COSTS_ADDRESS`,
      `  stays ${s.risk.settlement.staysPct}%            ${h(m.stays)}${usd(m.stays)} in the AGENT wallet`,
      `  wallet after         ${h(m.walletAfter)}`,
      `  new high-water mark  ${h(m.newHwm)}`,
    );
  } else {
    lines.push(`  high-water mark stays ${h(m.newHwm)}`);
  }
  return lines;
}

async function publishSettlement(id: number, week: string, m: SettleResult | null, action: SettleResult['action'], reason: string, txs: SettlementTxs, dryRun: boolean): Promise<void> {
  const settled = action === 'settle';
  await safePublish('settlement', week, {
    settlementId: id,
    week,
    action,
    profitHype: hypeOrNull(m?.profit),
    buybackHype: m && action !== 'skip' ? hypeOrNull(settled ? m.buyback : 0n) : null,
    costsHype: m && action !== 'skip' ? hypeOrNull(settled ? m.costs : 0n) : null,
    staysHype: m && action !== 'skip' ? hypeOrNull(settled ? m.stays : 0n) : null,
    reason: plain(reason),
    txs: txList(txs),
    dryRun,
  });
}

export interface SettlementOptions {
  /** The weekly slot this run is for (default: the latest slot at or before now). */
  slot?: Date;
  /** Re-run a week whose row is 'skipped' or 'failed' (CLI). */
  force?: boolean;
}

export async function runSettlement(opts: SettlementOptions = {}): Promise<SettlementRunResult> {
  const risk = loadRisk();
  const tz = risk.timezone;
  const slot = opts.slot ?? prevRun(parseSchedule(risk.settlement.schedule), new Date(), tz);
  const week = isoWeekLabel(slot, tz);
  const dryRun = !configuredLive();
  const flag = dryRun ? 1 : 0;
  const res: SettlementRunResult = {
    id: null,
    week,
    dryRun,
    status: 'none',
    action: null,
    math: null,
    reason: '',
    txs: emptyTxs(),
    buyback: null,
    lines: [],
  };
  const say = (line: string): void => {
    res.lines.push(plain(line));
  };
  say(`Weekly settlement ${week} (${dryRun ? 'DRY RUN' : 'LIVE'}), slot ${formatSlot(slot, tz)}`);

  const existing = rowByWeek(week, flag);
  if (existing) {
    const rerun = opts.force === true && (existing.status === 'skipped' || existing.status === 'failed');
    if (!rerun) {
      if (existing.status === 'approved') return executeSettlement(existing.id, res.lines);
      res.id = existing.id;
      res.status = existing.status;
      res.reason = `already recorded for ${week}: #${existing.id} ${existing.status}${existing.reason ? ` (${existing.reason})` : ''}`;
      say(res.reason);
      return res;
    }
    say(`re-running ${week}: #${existing.id} was ${existing.status}`);
  }
  const existingId = existing ? existing.id : null;
  const hwm = currentHwm(dryRun);

  /**
   * A skipped week is posted publicly only for the reasons the rules announce
   * (open positions, a price that cannot be read). KILL, PAUSED (no new posts)
   * and setup problems go to the owner as an alert instead.
   */
  const skipRow = async (
    reason: string,
    fields: Partial<RowFields> = {},
    tell: 'public' | 'owner' = 'owner',
  ): Promise<SettlementRunResult> => {
    res.action = 'skip';
    res.status = 'skipped';
    res.reason = reason;
    res.id = writeRow(existingId, {
      week,
      dryRun,
      status: 'skipped',
      walletValue: null,
      capitalIn: null,
      takenOut: null,
      hwmBefore: hwm,
      math: null,
      usd: null,
      reason,
      approvedBy: null,
      ...fields,
    });
    say(`skipped: ${reason}`);
    log.info('settlement skipped', { week, dryRun, reason });
    if (tell === 'public') await publishSettlement(res.id, week, fields.math ?? null, 'skip', reason, res.txs, dryRun);
    else await sendAlert('settlement_skipped', String(res.id), 'warn', `Settlement ${week} (#${res.id}) skipped: ${reason}`);
    return res;
  };

  if (isKilled()) return skipRow('KILL file present: no settlement this week (the profit rolls to next week)');
  if (isPaused()) return skipRow('PAUSED: no settlement this week (the profit rolls to next week)');
  if (!config.wallets.AGENT) return skipRow('AGENT_ADDRESS is not set');
  if (!config.wallets.BUYBACK) return skipRow('BUYBACK_ADDRESS is not set');
  if (!config.costsAddress) return skipRow('COSTS_ADDRESS is not set (the running-costs wallet, a public address)');
  const unfinished = db()
    .prepare(`select id, week, status from settlements where dry_run = ? and status in ('pending_approval','approved') and week != ? limit 1`)
    .get(flag, week) as { id: number; week: string; status: string } | undefined;
  if (unfinished) {
    return skipRow(`settlement ${unfinished.week} (#${unfinished.id}) is still ${unfinished.status}: one settlement at a time`);
  }

  const open = openPositions(dryRun).length;
  const capitalIn = capitalInWei(dryRun);
  const takenOut = takenOutWei(dryRun);
  const wallet = await walletBalanceWei('AGENT', dryRun);
  const price = await hypeUsd();
  const known = { capitalIn, takenOut, walletValue: wallet };
  if (capitalIn <= 0n) {
    return skipRow('no capital recorded in capital_events: record the starting capital first, or all of the wallet would count as profit', known);
  }
  if (wallet === null) return skipRow('AGENT wallet value unknown', known);

  const minProfit = price ? parseEther((risk.settlement.minProfitUsd / price.usd).toFixed(18)) : null;
  let math = settle({ walletValue: wallet, capitalIn, takenOut, hwm, minProfit: minProfit ?? 0n, openPositions: open }, risk.settlement);
  if (math.action === 'settle' && minProfit === null) {
    math = { ...math, action: 'skip', buyback: 0n, costs: 0n, stays: 0n, newHwm: hwm, walletAfter: wallet, reason: 'HYPE/USD price unknown: the minimum cannot be applied, the profit rolls to next week' };
  }
  res.math = math;
  res.action = math.action;
  res.lines.push(...mathLines(math, { wallet, capitalIn, takenOut, hwm, minProfit, price, open, risk, dryRun }).map(plain));
  log.info('settlement math', {
    week,
    dryRun,
    action: math.action,
    wallet,
    capitalIn,
    takenOut,
    hwm,
    profit: math.profit,
    buyback: math.buyback,
    costs: math.costs,
    stays: math.stays,
    newHwm: math.newHwm,
  });

  const fields: RowFields = {
    week,
    dryRun,
    status: 'skipped',
    walletValue: wallet,
    capitalIn,
    takenOut,
    hwmBefore: hwm,
    math,
    usd: price?.usd ?? null,
    reason: math.reason,
    approvedBy: null,
  };
  if (math.action === 'skip') return skipRow(math.reason, fields, 'public');

  if (math.action === 'roll') {
    res.status = 'rolled';
    res.reason = math.reason;
    res.id = writeRow(existingId, { ...fields, status: 'rolled' });
    await publishSettlement(res.id, week, math, 'roll', math.reason, res.txs, dryRun);
    return res;
  }

  const required = risk.settlement.liveApprovalsRequired;
  const liveDone = (db().prepare(`select count(*) n from settlements where dry_run = 0 and status = 'done'`).get() as { n: number }).n;
  const needsApproval = !dryRun && liveDone < required;
  const status = needsApproval ? 'pending_approval' : 'approved';
  const approvedBy = dryRun ? 'auto: dry-run' : needsApproval ? null : `auto: ${liveDone} live settlements done, ${required} needed approval`;
  res.id = writeRow(existingId, { ...fields, status, approvedBy });
  res.status = status;
  res.reason = math.reason;

  if (needsApproval) {
    const msg = `Settlement ${week} (#${res.id}) waits for your approval (${liveDone + 1} of the first ${required}): profit ${h(math.profit)}, ${h(math.buyback)} to buyback and burn, ${h(math.costs)} to running costs, ${h(math.stays)} stays. Approve it with /approve in Telegram.`;
    say(msg);
    await sendAlert('settlement_approval', String(res.id), 'info', msg);
    return res;
  }
  return executeSettlement(res.id, res.lines);
}

/**
 * Executes an 'approved' settlement: the two transfers (each made once), then
 * 'done', then the buyback for exactly the buyback share, then the post.
 * Safe to call again: it continues where it stopped.
 */
export async function executeSettlement(id: number, linesSoFar: string[] = []): Promise<SettlementRunResult> {
  const row = rowById(id);
  const res: SettlementRunResult = {
    id,
    week: row?.week ?? 'unknown',
    dryRun: row ? row.dry_run === 1 : true,
    status: row?.status ?? 'none',
    action: row ? 'settle' : null,
    math: null,
    reason: '',
    txs: parseTxs(row?.txs_json ?? null),
    buyback: null,
    lines: linesSoFar,
  };
  const say = (line: string): void => {
    res.lines.push(plain(line));
  };
  const wait = (reason: string): SettlementRunResult => {
    res.reason = reason;
    say(`waiting: ${reason}`);
    log.info('settlement waits', { id, reason });
    return res;
  };
  if (!row) return wait('no such settlement');
  if (row.status !== 'approved') return wait(`status is ${row.status}, not approved`);
  const dryRun = row.dry_run === 1;
  if (isKilled()) return wait('KILL file present: the approved settlement waits');
  if (isPaused()) return wait('PAUSED: the approved settlement waits');
  if (configuredLive() === dryRun) return wait(`settlement #${id} is ${dryRun ? 'dry-run' : 'live'} but DRY_RUN says otherwise now`);
  const costsAddr = config.costsAddress;
  const buybackAddr = config.wallets.BUYBACK;
  if (!costsAddr || !buybackAddr) return wait('COSTS_ADDRESS or BUYBACK_ADDRESS is not set');

  const attempts = Number(kvGet(`settle:attempts:${id}`) ?? 0) + 1;
  kvSet(`settle:attempts:${id}`, String(attempts));
  kvSet(`settle:attempt:${id}`, String(now()));

  const costs = toBig(row.costs_wei) ?? 0n;
  const buyback = toBig(row.buyback_wei) ?? 0n;
  const transfers: Array<['costs' | 'buyback', Address, bigint]> = [
    ['costs', costsAddr, costs],
    ['buyback', buybackAddr, buyback],
  ];
  for (const [label, to, amount] of transfers) {
    if (amount <= 0n) continue;
    const made = transferMade(id, to, dryRun);
    if (made) {
      res.txs[label] = made.tx_hash ?? res.txs[label];
      continue;
    }
    const out = await sendTx({ role: 'AGENT', purpose: 'settle_transfer', to, value: amount, settlementId: id });
    if (!out.ok) {
      const reason = `${label} transfer of ${h(amount)} ${out.status}: ${out.reason ?? ''}`;
      const anyMade = transfers.some(([, addr, amt]) => amt > 0n && transferMade(id, addr, dryRun));
      if (!anyMade && attempts >= MAX_ATTEMPTS_WITHOUT_TRANSFER) {
        db().prepare(`update settlements set status = 'failed', reason = ?, txs_json = ? where id = ?`).run(
          `gave up after ${attempts} attempts, nothing was moved: ${reason}`,
          toJson(res.txs),
          id,
        );
        res.status = 'failed';
        res.reason = reason;
        say(`failed: ${reason}. Nothing moved; the profit rolls to the next settlement.`);
        return res;
      }
      db().prepare('update settlements set reason = ?, txs_json = ? where id = ?').run(`waiting to retry: ${reason}`, toJson(res.txs), id);
      await sendAlert('settlement_transfer', `${id}:${label}:${attempts}`, 'error', `Settlement ${row.week} (#${id}): ${reason}. It stays approved and is retried.`);
      return wait(reason);
    }
    res.txs[label] = out.txHash ?? null;
    say(`${label}: ${h(amount)} to ${to} ${out.status}${out.txHash ? `, tx ${out.txHash}` : ''}`);
  }

  // Both transfers made: the settlement is executed and the high-water mark moves now.
  db().prepare(`update settlements set status = 'done', txs_json = ? where id = ?`).run(toJson(res.txs), id);
  res.status = 'done';

  let reason = row.reason ?? 'settled';
  if (buyback > 0n) {
    try {
      const bb = await runBuyback({ source: 'settlement', amountWei: buyback, runId: `settlement-${row.week}-${id}`, publish: false });
      res.buyback = bb;
      res.lines.push(...bb.lines);
      res.txs.swaps = bb.clips.map((c) => c.swapTx).filter((x): x is `0x${string}` => !!x);
      res.txs.burns = bb.clips.map((c) => c.burnTx).filter((x): x is `0x${string}` => !!x);
      reason = `${reason}; buyback ${bb.status}: ${formatEther(bb.hypeIn)} HYPE in, ${formatEther(bb.tokensBurned)} tokens burned${bb.reason ? ` (${bb.reason})` : ''}`;
      if (bb.status !== 'done') {
        await sendAlert(
          'settlement_buyback',
          String(id),
          'warn',
          `Settlement ${row.week} (#${id}) moved its funds, but the buyback ${bb.status}: ${bb.reason ?? ''}. The HYPE waits in BUYBACK for the next buyback run.`,
        );
      }
    } catch (e) {
      reason = `${reason}; buyback error: ${errMsg(e)} (the HYPE waits in BUYBACK for the next buyback run)`;
      await sendAlert('settlement_buyback', String(id), 'error', `Settlement ${row.week} (#${id}) buyback error: ${errMsg(e)}`);
    }
  }
  db().prepare('update settlements set txs_json = ?, reason = ? where id = ?').run(toJson(res.txs), plain(reason), id);
  res.reason = reason;
  say(`done: ${reason}`);

  const done = rowById(id)!;
  const math: SettleResult = {
    action: 'settle',
    profit: toBig(done.profit_wei),
    profitToDate: toBig(done.hwm_after_wei),
    buyback,
    costs,
    stays: toBig(done.stays_wei) ?? 0n,
    newHwm: toBig(done.hwm_after_wei) ?? 0n,
    walletAfter: toBig(done.wallet_after_wei) ?? 0n,
    reason,
  };
  res.math = math;
  await publishSettlement(id, done.week, math, 'settle', reason, res.txs, dryRun);
  log.info('settlement done', { id, week: done.week, dryRun, txs: txList(res.txs) });
  return res;
}

/** Executes approved settlements of the current mode (after an /approve, or a retry), at most once per 10 minutes each. */
export async function resumeApprovedSettlements(): Promise<SettlementRunResult[]> {
  const flag = configuredLive() ? 0 : 1;
  const rows = db().prepare(`select id from settlements where status = 'approved' and dry_run = ? order by id`).all(flag) as Array<{ id: number }>;
  const out: SettlementRunResult[] = [];
  for (const r of rows) {
    const last = Number(kvGet(`settle:attempt:${r.id}`) ?? 0);
    if (now() - last < RETRY_GAP_SEC) continue;
    out.push(await executeSettlement(r.id));
  }
  return out;
}
