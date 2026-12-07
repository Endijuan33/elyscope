/**
 * The poster's Hyperliquid signal pass (called by `pnpm poster` after the
 * Montra pass, so Montra signals go first under the shared hourly limit).
 *
 * Same rule as Montra: a candidate is a pass with a score at or above
 * risk.posting.minScore, its builder check stored with a GitHub link and no
 * red flag, fresh (completed in the last SIGNAL_MAX_AGE_SEC) and not posted in
 * the current posting mode yet. publishHlSignal() keeps the dedupe, PAUSED,
 * POST_DRY_RUN and the hourly limit shared with the Montra signals.
 * Signals only: nothing here writes a call, so nothing is ever bought.
 */
import { config } from '../config.js';
import { db, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { publishHlSignal } from '../posting/index.js';
import { SIGNAL_MAX_AGE_SEC } from '../posting/loop.js';
import { loadRisk } from '../risk.js';
import { isPaused } from '../state.js';
import { formatHlSignal, hlPostRef } from './format.js';
import type { HlRow } from './store.js';

const log = logger('hl-poster');

/** The hl_signals rows to post now, oldest first. */
export function pendingHlSignals(limit = 25, nowSec = now()): HlRow[] {
  const minScore = loadRisk().posting.minScore;
  return db()
    .prepare(
      `select h.* from hl_signals h
       where h.status = 'pass' and h.score >= ? and h.builder_verdict is not null
         and h.builder_verdict <> 'red_flag' and coalesce(h.github_url, '') <> ''
         and max(coalesce(h.builder_checked_at, 0), coalesce(h.scanned_at, 0)) >= ?
         and not exists (
           select 1 from posts p where p.kind = 'signal' and p.ref = 'hl:' || h.chain || ':' || h.address
             and p.channel = 'telegram' and p.dry_run = ?
         )
       order by max(coalesce(h.builder_checked_at, 0), coalesce(h.scanned_at, 0)) asc, h.key asc
       limit ?`,
    )
    .all(minScore, nowSec - SIGNAL_MAX_AGE_SEC, config.postDryRun ? 1 : 0, limit) as HlRow[];
}

export interface HlSignalPass {
  candidates: number;
  posted: number;
  stoppedBy: string | null;
}

export async function postPendingHlSignals(nowSec = now()): Promise<HlSignalPass> {
  if (isPaused()) return { candidates: 0, posted: 0, stoppedBy: 'paused' };
  let rows: HlRow[];
  try {
    rows = pendingHlSignals(25, nowSec);
  } catch (err) {
    log.error('could not list pending Hyperliquid signals', { error: errMsg(err) });
    return { candidates: 0, posted: 0, stoppedBy: 'error' };
  }
  let posted = 0;
  for (const row of rows) {
    const msg = formatHlSignal(row, { siteUrl: config.siteUrl }, nowSec);
    const r = await publishHlSignal(hlPostRef(row), msg);
    if (r.posted) posted += 1;
    const reason = r.reason ?? '';
    if (reason.startsWith('rate limited') || reason === 'paused' || reason.startsWith('telegram')) {
      return { candidates: rows.length, posted, stoppedBy: reason };
    }
  }
  return { candidates: rows.length, posted, stoppedBy: null };
}
