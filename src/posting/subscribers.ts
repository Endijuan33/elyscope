/**
 * Public bot subscribers. Anyone who sends /start to the bot in a private
 * chat is subscribed; /stop unsubscribes; a 403 from Telegram (bot blocked,
 * user deactivated) marks the chat inactive. Only the chat id and dates are
 * stored: no names, no usernames, nothing else about a user.
 */
import { db, now } from '../db.js';

export type SubscribeOutcome = 'new' | 'again' | 'already';
export type UnsubscribeOutcome = 'stopped' | 'not_subscribed';

interface SubscriberRow {
  chat_id: number;
  active: number;
}

/** A Telegram chat id we accept: a non-zero safe integer. */
export function validChatId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id !== 0;
}

function row(chatId: number): SubscriberRow | undefined {
  return db().prepare('select chat_id, active from subscribers where chat_id = ?').get(chatId) as SubscriberRow | undefined;
}

/** /start. Idempotent: an active subscriber stays as it is. */
export function subscribe(chatId: number, at = now()): SubscribeOutcome {
  if (!validChatId(chatId)) throw new Error('invalid chat id');
  const r = row(chatId);
  if (!r) {
    db().prepare('insert into subscribers (chat_id, subscribed_at, active) values (?, ?, 1)').run(chatId, at);
    return 'new';
  }
  if (r.active === 1) return 'already';
  db()
    .prepare('update subscribers set active = 1, subscribed_at = ?, stopped_at = null, blocked_at = null where chat_id = ?')
    .run(at, chatId);
  return 'again';
}

/** /stop. */
export function unsubscribe(chatId: number, at = now()): UnsubscribeOutcome {
  if (!validChatId(chatId)) throw new Error('invalid chat id');
  const r = db().prepare('update subscribers set active = 0, stopped_at = ? where chat_id = ? and active = 1').run(at, chatId);
  return r.changes === 1 ? 'stopped' : 'not_subscribed';
}

/** Telegram answered 403: the bot was blocked or the user is gone. */
export function markBlocked(chatId: number, at = now()): void {
  db().prepare('update subscribers set active = 0, blocked_at = ? where chat_id = ?').run(at, chatId);
}

export function activeSubscriberCount(): number {
  return (db().prepare('select count(*) n from subscribers where active = 1').get() as { n: number }).n;
}

/** Active chat ids after `cursor` (exclusive), in chat_id order. */
export function activeSubscribersAfter(cursor: number | null, limit: number): number[] {
  const rows = db()
    .prepare('select chat_id from subscribers where active = 1 and (? is null or chat_id > ?) order by chat_id limit ?')
    .all(cursor, cursor, limit) as Array<{ chat_id: number }>;
  return rows.map((r) => r.chat_id);
}
