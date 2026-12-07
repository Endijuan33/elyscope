/**
 * Parking (owner decision 2026-12-07). A position open longer than
 * exits.parkAfterHours that has not reached a take-profit rung becomes status
 * 'parked':
 *   - it no longer counts against maxOpenPositions (src/agent/risk-check.ts and
 *     the send function count status 'open' only), so it frees its slot;
 *   - it is never sold at a loss (the exit loop and sendTx guards stay);
 *   - the exit loop keeps watching it for the take-profit (cost x 1.1, then the
 *     moonbag close) exactly like an open position;
 *   - it still blocks a second buy of the same token (one buy per token).
 * Runs every loop, PAUSED or not. Positions older than the limit when this rule
 * started are parked by the first loop that runs it.
 */
import { db } from '../db.js';
import { logger } from '../log.js';
import type { TickContext } from './context.js';
import { insertDecision, parseTpDone, pendingTradeOf } from './journal.js';
import { metaOf, signalByToken } from './signals.js';

const log = logger('agent');

interface ParkCandidate {
  id: number;
  token: string;
  opened_at: number;
  tp_done: string;
  builder_verdict: string | null;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "3 days" for 72 h, "36 hours" for 36 h. */
export function parkAfterText(hours: number): string {
  return hours % 24 === 0 ? plural(hours / 24, 'day') : plural(hours, 'hour');
}

/** The journal line of a parked position, e.g. "Parked after 3 days: frees its slot, still waits for 3x, never sold at a loss". */
export function parkReason(hours: number, takeProfitAt: number | null): string {
  const waits = takeProfitAt === null ? 'its take-profit' : `${takeProfitAt}x`;
  return `Parked after ${parkAfterText(hours)}: frees its slot, still waits for ${waits}, never sold at a loss`;
}

/** Parks every open position of the current mode that is due. Returns the ids parked. */
export function parkStalePositions(ctx: TickContext): number[] {
  const hours = ctx.risk.exits.parkAfterHours;
  if (hours === null || hours === undefined) return [];
  const cutoff = ctx.now - Math.round(hours * 3600);
  const rows = db()
    .prepare(
      `select id, token, opened_at, tp_done, builder_verdict from positions
       where status = 'open' and dry_run = ? and opened_at <= ? order by id`,
    )
    .all(ctx.dryRun ? 1 : 0, cutoff) as ParkCandidate[];
  const rungs = [...ctx.risk.exits.takeProfit].map((r) => r.atMultiple).sort((a, b) => a - b);
  const parked: number[] = [];
  for (const p of rows) {
    const done = parseTpDone(p.tp_done);
    // Reached a take-profit rung already: not parked (with a moonbag the last rung closes it anyway).
    if (done.length > 0) continue;
    // A trade still waiting for its receipt settles first.
    if (pendingTradeOf(p.id)) continue;
    const changed = db()
      .prepare(`update positions set status = 'parked', parked_at = ? where id = ? and status = 'open'`)
      .run(ctx.now, p.id).changes;
    if (changed !== 1) continue;
    parked.push(p.id);
    const next = rungs.find((m) => !done.includes(m)) ?? null;
    const reason = parkReason(hours, next);
    insertDecision(
      p.token,
      metaOf(signalByToken(p.token), p.builder_verdict),
      {
        stage: 'exit',
        action: 'hold',
        reason,
        data: { positionId: p.id, parked: true, openedAt: p.opened_at, parkedAt: ctx.now, ageHours: Math.round(((ctx.now - p.opened_at) / 3600) * 10) / 10 },
      },
      ctx.dryRun,
      ctx.now,
    );
    log.info('position parked', { positionId: p.id, token: p.token, openedAt: p.opened_at, parkAfterHours: hours, dryRun: ctx.dryRun });
  }
  return parked;
}
