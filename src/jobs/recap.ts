/**
 * Phase 7: the weekly recap post, built from the database only (no chain, no
 * API, no invented numbers). It runs right after the weekly settlement.
 *
 * "This week" is the 7 days up to the settlement slot: (slot - 7 days, slot].
 *   trades        positions closed in the week (each one a full round trip)
 *   win rate      closed with proceeds above cost / closed; null with no closed trade
 *   realized      sum of proceeds - cost of those positions, in HYPE; in USD only
 *                 when every closing sell recorded its HYPE/USD price, else null
 *   fees in       HYPE both wallets collected from the splitter in the week
 *   burned        tokens burned in the week, and in total
 *   wallet value  the latest settlement's AGENT wallet value (after it, when it
 *                 was executed); null before the first settlement
 *   next          the next settlement slot in risk.timezone
 *
 * A dry-run recap describes paper trades, and the recap post carries no
 * dry-run label, so it is only printed (never sent) unless POST_DRY_RUN=true.
 */
import { formatEther, formatUnits } from 'viem';
import { config } from '../config.js';
import { db } from '../db.js';
import { logger } from '../log.js';
import type { RecapPayload } from '../posting/types.js';
import { loadRisk } from '../risk.js';
import { formatSlot, isoWeekLabel, nextRun, parseSchedule, prevRun } from './schedule.js';
import { configuredLive, plain, safePublish, sumWei, toBig } from './util.js';

const log = logger('jobs.recap');

export interface RecapOptions {
  /** The settlement slot this recap closes (default: the latest one at or before now). */
  slot?: Date;
  /** Tests: the time used for "next settlement" (default now). */
  now?: Date;
}

export interface RecapResult {
  week: string;
  dryRun: boolean;
  payload: RecapPayload;
  posted: boolean;
  reason?: string;
  lines: string[];
}

export async function runRecap(opts: RecapOptions = {}): Promise<RecapResult> {
  const risk = loadRisk();
  const tz = risk.timezone;
  const sched = parseSchedule(risk.settlement.schedule);
  const at = opts.now ?? new Date();
  const slot = opts.slot ?? prevRun(sched, at, tz);
  const week = isoWeekLabel(slot, tz);
  const dryRun = !configuredLive();
  const flag = dryRun ? 1 : 0;
  const to = Math.floor(slot.getTime() / 1000);
  const from = to - 7 * 86_400;

  const closed = db()
    .prepare(
      `select id, cost_wei, proceeds_wei from positions where status = 'closed' and dry_run = ? and closed_at > ? and closed_at <= ? order by closed_at`,
    )
    .all(flag, from, to) as Array<{ id: number; cost_wei: string; proceeds_wei: string }>;
  let wins = 0;
  let realized: bigint | null = 0n;
  let realizedUsd: number | null = 0;
  const lastSellPrice = db().prepare(
    `select usd_per_hype from trades where position_id = ? and side = 'sell' and dry_run = ? and usd_per_hype is not null order by at desc, id desc limit 1`,
  );
  for (const p of closed) {
    const cost = toBig(p.cost_wei);
    const proceeds = toBig(p.proceeds_wei);
    if (cost === null || proceeds === null) {
      realized = null;
      realizedUsd = null;
      continue;
    }
    const pnl = proceeds - cost;
    if (pnl > 0n) wins += 1;
    if (realized !== null) realized += pnl;
    const px = lastSellPrice.get(p.id, flag) as { usd_per_hype: number } | undefined;
    realizedUsd = realizedUsd === null || !px ? null : realizedUsd + Number(formatEther(pnl)) * px.usd_per_hype;
  }
  const trades = closed.length;

  const feesIn = sumWei(
    `select amount_wei v from collections where dry_run = ? and role in ('AGENT','BUYBACK') and status in ('done','simulated') and at > ? and at <= ?`,
    flag,
    from,
    to,
  );
  const burnedWeek = sumWei(
    `select tokens_burned v from burns where dry_run = ? and status in ('done','simulated') and at > ? and at <= ?`,
    flag,
    from,
    to,
  );
  const burnedTotal = sumWei(`select tokens_burned v from burns where dry_run = ? and status in ('done','simulated')`, flag);
  const last = db()
    .prepare(`select status, wallet_value_wei, wallet_after_wei from settlements where dry_run = ? order by at desc, id desc limit 1`)
    .get(flag) as { status: string; wallet_value_wei: string | null; wallet_after_wei: string | null } | undefined;
  const walletWei = last ? toBig(last.status === 'done' ? last.wallet_after_wei : last.wallet_value_wei) : null;

  const payload: RecapPayload = {
    week,
    trades,
    winRatePct: trades ? Math.round((wins / trades) * 1000) / 10 : null,
    realizedHype: realized === null ? null : formatEther(realized),
    realizedUsd: realizedUsd === null ? null : Math.round(realizedUsd * 100) / 100,
    feesInHype: formatEther(feesIn),
    burnedWeek: formatUnits(burnedWeek, 18),
    burnedTotal: formatUnits(burnedTotal, 18),
    walletValueHype: walletWei === null ? null : formatEther(walletWei),
    nextSettlement: formatSlot(nextRun(sched, at, tz), tz),
  };

  const lines = [
    `Weekly recap ${week} (${dryRun ? 'DRY RUN, paper numbers' : 'LIVE'}), ${formatSlot(new Date(from * 1000), tz)} to ${formatSlot(slot, tz)}`,
    `  trades closed      ${payload.trades}`,
    `  win rate           ${payload.winRatePct === null ? 'no closed trades' : `${payload.winRatePct}%`}`,
    `  realized           ${payload.realizedHype ?? 'unknown'} HYPE${payload.realizedUsd === null ? '' : ` (${payload.realizedUsd} USD)`}`,
    `  fees in            ${payload.feesInHype} HYPE`,
    `  burned this week   ${payload.burnedWeek} tokens`,
    `  burned in total    ${payload.burnedTotal} tokens`,
    `  wallet value       ${payload.walletValueHype === null ? 'unknown' : `${payload.walletValueHype} HYPE`}`,
    `  next settlement    ${payload.nextSettlement}`,
  ].map(plain);

  if (dryRun && !config.postDryRun) {
    const reason = 'dry-run recap not posted: paper numbers only go to the console (POST_DRY_RUN=true)';
    log.info('recap printed only', { week, reason });
    return { week, dryRun, payload, posted: false, reason, lines: [...lines, reason] };
  }
  const pub = await safePublish('recap', week, payload);
  log.info('recap', { week, dryRun, posted: pub.posted, reason: pub.reason });
  return { week, dryRun, payload, posted: pub.posted, reason: pub.reason, lines };
}
