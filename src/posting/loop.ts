/**
 * The poster's signal pass: finds stored signals that should be posted and
 * hands each one to publish('signal'), which re-checks every gate itself.
 *
 * A signal is a candidate when it is an on-chain pass with a score at or above
 * risk.posting.minScore, its builder check is stored with a GitHub link and no
 * red flag (owner rule: no GitHub link, no signal), it is fresh (completed in
 * the last SIGNAL_MAX_AGE_SEC, so a backlog never floods the channel after a
 * restart or after POST_DRY_RUN is flipped), and it has no Telegram post in the
 * current posting mode yet. Oldest first; stops at the hourly limit. Errors on
 * the optional extra chat (TELEGRAM_CHAT_ID) do not hold signals back: the
 * subscriber broadcast runs on its own (broadcast.ts).
 *
 * Late confirmations (src/builder/confirm.ts): a builder ok the project has not
 * confirmed is posted as a capped signal ("not confirmed by the project yet").
 * When a re-check confirms it and the fresh on-chain re-check passes, the
 * 'confirmed' post goes out once (pendingConfirmations), within
 * CONFIRMED_MAX_AGE_SEC of the confirmation. Such a token never gets a plain
 * signal post afterwards, and neither does one whose fresh on-chain re-check
 * was refused.
 */
import { config } from '../config.js';
import { db, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { loadRisk } from '../risk.js';
import { isPaused } from '../state.js';
import { publish } from './index.js';

const log = logger('poster');

export const SIGNAL_MAX_AGE_SEC = 6 * 3600;
/** A confirmation is news while the buy window it opened is recent: not posted later than this. */
export const CONFIRMED_MAX_AGE_SEC = 3600;

export function pendingSignals(limit = 25, nowSec = now()): string[] {
  const minScore = loadRisk().posting.minScore;
  const rows = db()
    .prepare(
      `select s.token from signals s
       where s.onchain_status = 'pass' and s.onchain_score >= ? and s.builder_verdict is not null
         and s.builder_verdict <> 'red_flag' and coalesce(s.github_url, '') <> ''
         and max(coalesce(s.builder_checked_at, 0), s.scanned_at) >= ?
         and coalesce(s.confirm_state, '') not in ('confirmed', 'onchain_failed')
         and not exists (
           select 1 from posts p where p.kind = 'signal' and p.ref = lower(s.token) and p.channel = 'telegram' and p.dry_run = ?
         )
       order by max(coalesce(s.builder_checked_at, 0), s.scanned_at) asc, s.token asc
       limit ?`,
    )
    .all(minScore, nowSec - SIGNAL_MAX_AGE_SEC, config.postDryRun ? 1 : 0, limit) as Array<{ token: string }>;
  return rows.map((r) => r.token.toLowerCase());
}

/** Late confirmations to post: confirmed with a fresh on-chain pass, recent, not posted in this mode yet. */
export function pendingConfirmations(limit = 10, nowSec = now()): string[] {
  const minScore = loadRisk().posting.minScore;
  const rows = db()
    .prepare(
      `select s.token from signals s
       where s.confirm_state = 'confirmed' and s.confirmed_at >= ?
         and s.onchain_status = 'pass' and s.onchain_score >= ? and s.builder_verdict is not null
         and s.builder_verdict <> 'red_flag' and coalesce(s.github_url, '') <> ''
         and not exists (
           select 1 from posts p where p.kind = 'confirmed' and p.ref = lower(s.token) and p.channel = 'telegram' and p.dry_run = ?
         )
       order by s.confirmed_at asc, s.token asc
       limit ?`,
    )
    .all(nowSec - CONFIRMED_MAX_AGE_SEC, minScore, config.postDryRun ? 1 : 0, limit) as Array<{ token: string }>;
  return rows.map((r) => r.token.toLowerCase());
}

export interface SignalPass {
  candidates: number;
  posted: number;
  stoppedBy: string | null;
}

export async function postPendingSignals(): Promise<SignalPass> {
  if (isPaused()) return { candidates: 0, posted: 0, stoppedBy: 'paused' };
  let tokens: Array<{ kind: 'confirmed' | 'signal'; token: string }>;
  try {
    // Confirmations first: each one opened a short buy window just now.
    tokens = [...pendingConfirmations().map((token) => ({ kind: 'confirmed' as const, token })), ...pendingSignals().map((token) => ({ kind: 'signal' as const, token }))];
  } catch (err) {
    log.error('could not list pending signals', { error: errMsg(err) });
    return { candidates: 0, posted: 0, stoppedBy: 'error' };
  }
  let posted = 0;
  for (const { kind, token } of tokens) {
    const r = await publish(kind, token, { token: token as `0x${string}` });
    if (r.posted) posted += 1;
    const reason = r.reason ?? '';
    if (reason.startsWith('rate limited') || reason === 'paused' || reason.startsWith('telegram')) {
      return { candidates: tokens.length, posted, stoppedBy: reason };
    }
  }
  return { candidates: tokens.length, posted, stoppedBy: null };
}
