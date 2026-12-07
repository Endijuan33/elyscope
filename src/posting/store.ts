/**
 * The `posts` table: one row per message per channel. The unique key
 * (kind, ref, channel, dry_run) is what makes "one post per token ever" hold
 * across restarts. dry_run = 1 rows are POST_DRY_RUN prints.
 */
import { db, now } from '../db.js';
import { cleanKeyboard, type InlineKeyboard } from './telegram.js';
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

/**
 * Inserts a post row, with its Telegram URL buttons (post_markup) when given.
 * Returns its id, or null when the same (kind, ref, channel, dry_run) already exists.
 */
export function recordPost(
  kind: PostKind,
  ref: string,
  channel: Channel,
  dryRun: boolean,
  messageId: string | null,
  body: string,
  replyMarkup: InlineKeyboard | null = null,
): number | null {
  const markup = cleanKeyboard(replyMarkup);
  return db().transaction((): number | null => {
    const r = db()
      .prepare(
        `insert into posts (kind, ref, channel, dry_run, message_id, body, created_at)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict (kind, ref, channel, dry_run) do nothing`,
      )
      .run(kind, ref, channel, dryRun ? 1 : 0, messageId, body, now());
    if (r.changes !== 1) return null;
    const id = Number(r.lastInsertRowid);
    if (markup) db().prepare('insert or replace into post_markup (post_id, reply_markup) values (?, ?)').run(id, JSON.stringify(markup));
    return id;
  }).immediate();
}

/** The URL buttons stored with a posts row, or null. */
export function postMarkup(postId: number): InlineKeyboard | null {
  const r = db().prepare('select reply_markup from post_markup where post_id = ?').get(postId) as { reply_markup: string } | undefined;
  return parseMarkup(r?.reply_markup);
}

export function parseMarkup(json: unknown): InlineKeyboard | null {
  if (typeof json !== 'string' || !json) return null;
  try {
    return cleanKeyboard(JSON.parse(json));
  } catch {
    return null;
  }
}

/** Posts of `kind` on `channel` created at or after `since` (unix seconds). */
export function countPostsSince(kind: PostKind, channel: Channel, dryRun: boolean, since: number): number {
  const row = db()
    .prepare('select count(*) n from posts where kind = ? and channel = ? and dry_run = ? and created_at >= ?')
    .get(kind, channel, dryRun ? 1 : 0, since) as { n: number };
  return row.n;
}
