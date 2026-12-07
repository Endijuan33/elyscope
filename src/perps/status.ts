/**
 * Perps health for the owner's /status (read in the poster process, from what
 * the perps service writes to kv and the perps tables). Plain text lines.
 */
import { db, kvGet } from '../db.js';

function ago(sec: number): string {
  if (sec < 90) return `${sec} s ago`;
  if (sec < 5400) return `${Math.round(sec / 60)} min ago`;
  if (sec < 172800) return `${Math.round(sec / 3600)} h ago`;
  return `${Math.round(sec / 86400)} days ago`;
}

export const HEARTBEAT_STALE_SEC = 180;

export function perpsStatusLines(nowSec: number): string[] {
  const hb = Number(kvGet('perps:heartbeat') ?? NaN);
  const lines: string[] = ['Hyperliquid perps (elyscope-perps):'];
  if (!Number.isFinite(hb)) {
    lines.push('  service: never ran (unit not enabled?)');
    return lines;
  }
  const age = Math.max(0, nowSec - hb);
  lines.push(`  service: ${age > HEARTBEAT_STALE_SEC ? 'DOWN or stuck' : 'running'}, last heartbeat ${ago(age)}`);
  lines.push(`  orders: ${kvGet('perps:mode') ?? 'unknown'}`);
  const lastHour = Number(kvGet('perps:last_hour') ?? NaN);
  lines.push(`  last scored hour: ${Number.isFinite(lastHour) ? `${new Date(lastHour * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'none yet'}`);
  const calls = db().prepare('select count(*) n from perps_calls where entry_at > ?').get(nowSec - 86400) as { n: number };
  const open = db().prepare(`select dry_run, count(*) n from perps_positions where status in ('opening', 'open') group by dry_run`).all() as Array<{ dry_run: number; n: number }>;
  const live = open.find((r) => r.dry_run === 0)?.n ?? 0;
  const sim = open.find((r) => r.dry_run === 1)?.n ?? 0;
  lines.push(`  calls in 24 h: ${calls.n}; open positions: ${live} live, ${sim} simulated`);
  const pnl = db().prepare(`select dry_run, count(*) n, sum(pnl_usd) s from perps_positions where status = 'closed' and pnl_usd is not null group by dry_run`).all() as Array<{ dry_run: number; n: number; s: number }>;
  const l = pnl.find((r) => r.dry_run === 0);
  if (l) lines.push(`  live result: ${l.s >= 0 ? '+' : ''}$${l.s.toFixed(2)} over ${l.n} closed`);
  const streams = kvGet('perps:streams');
  if (streams) lines.push(`  data: ${streams}`);
  const err = kvGet('perps:last_error');
  if (err) lines.push(`  last error: ${err.slice(0, 200)}`);
  return lines;
}
