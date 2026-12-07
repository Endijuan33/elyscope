/**
 * The buy limits sendTx enforces, checked by the agent BEFORE it posts a
 * call, so a call never goes out for a buy the send function would refuse.
 * Same formulas and wording as src/sender.ts (checkTradeBuy). sendTx stays
 * the authority: it checks every limit again at send time.
 */
import { formatEther } from 'viem';
import { db } from '../db.js';
import { agentEquityForRiskWei, capitalInWei, openPositionCount, realizedPnlWeiSince, takenOutWei } from '../ledger.js';
import { insaneHypeUsd, type UsdPrice } from '../price.js';
import type { Risk } from '../risk.js';
import { isPaused } from '../state.js';
import { startOfDay } from '../time.js';

/** Buys counted against maxTradesPerDay: exactly the rows the send function counts. */
export function buysToday(dryRun: boolean, timezone: string): number {
  return (
    db()
      .prepare(
        `select count(*) n from sends where purpose = 'trade_buy' and dry_run = ? and at >= ? and status in ('simulated','sent','confirmed')`,
      )
      .get(dryRun ? 1 : 0, startOfDay(timezone)) as { n: number }
  ).n;
}

export interface Drawdown {
  /** (equity + taken out) / capital - 1, in percent; null when capital or equity is unknown. */
  pct: number | null;
  equityWei: bigint | null;
  capitalWei: bigint;
  takenOutWei: bigint;
  unknown: string[];
}

export async function drawdown(dryRun: boolean): Promise<Drawdown> {
  const capitalWei = capitalInWei(dryRun);
  const taken = takenOutWei(dryRun);
  const eq = await agentEquityForRiskWei(dryRun);
  if (capitalWei <= 0n || eq.equity === null) {
    return { pct: null, equityWei: eq.equity, capitalWei, takenOutWei: taken, unknown: eq.unknown };
  }
  const pct = (Number(formatEther(eq.equity + taken)) / Number(formatEther(capitalWei)) - 1) * 100;
  return { pct, equityWei: eq.equity, capitalWei, takenOutWei: taken, unknown: [] };
}

export type PreCheck = { ok: true } | { ok: false; reason: string; tripKill: boolean };

const no = (reason: string, tripKill = false): PreCheck => ({ ok: false, reason, tripKill });

export async function preBuyRisk(dryRun: boolean, risk: Risk, price: UsdPrice | null): Promise<PreCheck> {
  if (isPaused()) return no('PAUSED: no new buys, buybacks, settlements or launches');
  // Parked positions do not take a slot: openPositionCount counts status 'open' only.
  if (openPositionCount(dryRun) >= risk.maxOpenPositions) return no(`max open positions (${risk.maxOpenPositions}) reached`);
  if (risk.maxTradesPerDay !== null && buysToday(dryRun, risk.timezone) >= risk.maxTradesPerDay) return no(`max trades per day (${risk.maxTradesPerDay}) reached`);
  const badPrice = insaneHypeUsd(price);
  if (badPrice || !price) return no(badPrice ?? 'HYPE/USD price unknown: USD limits cannot be applied');
  const pnlTodayUsd = Number(formatEther(realizedPnlWeiSince(startOfDay(risk.timezone), dryRun))) * price.usd;
  if (pnlTodayUsd <= risk.dailyLossStopUsd) {
    return no(`daily loss stop: realized ${pnlTodayUsd.toFixed(2)} USD today (limit ${risk.dailyLossStopUsd})`);
  }
  const dd = await drawdown(dryRun);
  if (dd.capitalWei <= 0n) return no('no capital recorded in capital_events');
  if (dd.pct === null) return no(`equity unknown (${dd.unknown.join(', ')}): drawdown check cannot run`);
  if (dd.pct <= risk.totalDrawdownStopPct) return no(`drawdown stop: ${dd.pct.toFixed(1)}%, KILL tripped`, true);
  return { ok: true };
}
