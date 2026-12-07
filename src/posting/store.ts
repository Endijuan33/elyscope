/**
 * The `posts` table: one row per message per channel. The unique key
 * (kind, ref, channel, dry_run) is what makes "one post per token ever" hold
 * across restarts. dry_run = 1 rows are POST_DRY_RUN prints.
 */
import { db, now } from '../db.js';
import type { PostKind } from './types.js';

export type Channel = 'telegram' | 'x' | 'x_reply' | 'console';

export interface PostRow {
  id: number;
  kind: string;
  ref: string;
  channel: string;
  dry_run: number;
  message_id: string | null;
  body: string;
  created_at: number;
}

export function findPost(kind: PostKind, ref: string, channel: Channel, dryRun: boolean): PostRow | undefined {
  return db()
    .prepare('select * from posts where kind = ? and ref = ? and channel = ? and dry_run = ?')
    .get(kind, ref, channel, dryRun ? 1 : 0) as PostRow | undefined;
}

/** Inserts a post row. Returns its id, or null when the same (kind, ref, channel, dry_run) already exists. */
export function recordPost(
  kind: PostKind,
  ref: string,
  channel: Channel,
  dryRun: boolean,
  messageId: string | null,
  body: string,
): number | null {
  const r = db()
    .prepare(
      `insert into posts (kind, ref, channel, dry_run, message_id, body, created_at)
       values (?, ?, ?, ?, ?, ?, ?)
       on conflict (kind, ref, channel, dry_run) do nothing`,
    )
    .run(kind, ref, channel, dryRun ? 1 : 0, messageId, body, now());
  return r.changes === 1 ? Number(r.lastInsertRowid) : null;
}

/** Posts of `kind` on `channel` created at or after `since` (unix seconds). */
export function countPostsSince(kind: PostKind, channel: Channel, dryRun: boolean, since: number): number {
  const row = db()
    .prepare('select count(*) n from posts where kind = ? and channel = ? and dry_run = ? and created_at >= ?')
    .get(kind, channel, dryRun ? 1 : 0, since) as { n: number };
  return row.n;
}
