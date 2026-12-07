/**
 * Telegram broadcasts to the public bot's subscribers.
 *
 * publish() records the 'telegram' posts row and then enqueues one broadcasts
 * row for it (enqueueBroadcast). The sending happens in the background, in
 * small batches, so no loop waits for a long audience:
 *
 * - kickBroadcasts() drains in this process (agent, jobs or poster) without
 *   blocking the caller; the poster also drains every few seconds, which picks
 *   up a broadcast another process left behind (crash, restart, one-shot job).
 * - One process sends at a time: a lease in kv (LEASE_KEY) that is renewed
 *   before every message and expires on its own if the holder dies. That keeps the
 *   overall rate under Telegram's limit even with several processes.
 * - Limits: at most MAX_PER_SEC messages per second overall and one message
 *   per chat per PER_CHAT_GAP_MS. A 429 pauses the broadcast for retry_after,
 *   then the same chat is retried. A 403 (bot blocked, user deactivated) marks
 *   the subscriber inactive. Any other error is logged, that chat is skipped,
 *   and the broadcast goes on: one failing subscriber never blocks the others.
 * - Progress (the last chat id handled) is stored after every message, so a
 *   restart resumes where it stopped. Calls go before anything else.
 * - POST_DRY_RUN: nothing is ever enqueued or sent (publish prints once).
 * - Hyperliquid perps posts (kind 'perps') skip the chats that sent /perps off.
 * - URL buttons: a post's reply_markup is stored in post_markup next to its
 *   row and goes with the message to every chat, also after a restart.
 */
import { randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { db, kvGet, kvSet, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { parseMarkup } from './store.js';
import { activeSubscribersAfter, markBlocked } from './subscribers.js';
import { botConfigured, sendMessage, TelegramError, type InlineKeyboard } from './telegram.js';

const log = logger('broadcast');

export const MAX_PER_SEC = 25;
export const PER_CHAT_GAP_MS = 1_000;
export const BATCH = 25;
export const LEASE_MS = 30_000;
export const LEASE_KEY = 'telegram:broadcast_lease';
export const MAX_429_RETRIES = 5;
/** A broadcast nobody could send for this long is dropped, not sent late. */
export const BROADCAST_MAX_AGE_SEC = 6 * 3600;
/** After this many failures in a row Telegram itself looks down: stop, keep the cursor, try again later. */
export const MAX_FAILURES_IN_A_ROW = 10;
export const DOWN_BACKOFF_MS = 60_000;

export interface DrainDeps {
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Sends one message with its URL buttons (null: none). Default: sendMessage. */
  send?: (chatId: string, html: string, replyMarkup: InlineKeyboard | null) => Promise<unknown>;
}

export interface DrainResult {
  /** Broadcasts finished in this run. */
  broadcasts: number;
  sent: number;
  failed: number;
  blocked: number;
  /** Another process holds the lease. */
  busy: boolean;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** Spacing for the overall and the per-chat limits. */
class Pacer {
  private last = Number.NEGATIVE_INFINITY;
  private readonly perChat = new Map<number, number>();
  constructor(
    private readonly nowMs: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async wait(chatId: number): Promise<void> {
    const due = Math.max(this.last + 1000 / MAX_PER_SEC, (this.perChat.get(chatId) ?? Number.NEGATIVE_INFINITY) + PER_CHAT_GAP_MS);
    const t = this.nowMs();
    if (due > t) await this.sleep(due - t);
  }

  mark(chatId: number): void {
    const t = this.nowMs();
    this.last = t;
    this.perChat.set(chatId, t);
    if (this.perChat.size > 20_000) {
      for (const [id, at] of this.perChat) if (t - at > PER_CHAT_GAP_MS) this.perChat.delete(id);
    }
  }
}

const defaultPacer = new Pacer(Date.now, realSleep);
const leaseOwner = `${process.pid}:${randomBytes(4).toString('hex')}`;
let downUntilMs = 0;
let running: Promise<DrainResult> | null = null;
let rerun = false;

/** Tests only. */
export function resetBroadcastStateForTest(): void {
  downUntilMs = 0;
  rerun = false;
}

// ---------------------------------------------------------------------------
// queue

/** Queues the broadcast of a recorded 'telegram' posts row. Null when it is already queued. */
export function enqueueBroadcast(postId: number, at = now()): number | null {
  const r = db().prepare('insert into broadcasts (post_id, created_at) values (?, ?) on conflict (post_id) do nothing').run(postId, at);
  return r.changes === 1 ? Number(r.lastInsertRowid) : null;
}

export function broadcastStatus(postId: number): string | null {
  const r = db().prepare('select status from broadcasts where post_id = ?').get(postId) as { status: string } | undefined;
  return r?.status ?? null;
}

interface PendingBroadcast {
  id: number;
  created_at: number;
  cursor: number | null;
  kind: string;
  ref: string;
  body: string;
  /** post_markup.reply_markup JSON, null when the post has no buttons. */
  reply_markup: string | null;
}

function nextBroadcast(): PendingBroadcast | undefined {
  return db()
    .prepare(
      `select b.id, b.created_at, b.cursor, p.kind, p.ref, p.body, m.reply_markup
       from broadcasts b join posts p on p.id = b.post_id
       left join post_markup m on m.post_id = p.id
       where b.status = 'pending'
       order by case p.kind when 'call' then 0 else 1 end, b.id
       limit 1`,
    )
    .get() as PendingBroadcast | undefined;
}

function finish(id: number, status: 'done' | 'expired', atSec: number): void {
  db().prepare(`update broadcasts set status = ?, done_at = ? where id = ? and status = 'pending'`).run(status, atSec, id);
}

// ---------------------------------------------------------------------------
// lease (one sending process at a time)

function takeLease(nowMs: number, holdMs: number): boolean {
  const tx = db().transaction((): boolean => {
    const v = kvGet(LEASE_KEY);
    if (v) {
      const [owner, until] = v.split(' ');
      if (owner !== leaseOwner && Number(until) > nowMs) return false;
    }
    kvSet(LEASE_KEY, `${leaseOwner} ${Math.ceil(nowMs + holdMs)}`);
    return true;
  });
  return tx.immediate();
}

function releaseLease(): void {
  const tx = db().transaction(() => {
    if (kvGet(LEASE_KEY)?.startsWith(`${leaseOwner} `)) db().prepare('delete from kv where k = ?').run(LEASE_KEY);
  });
  tx.immediate();
}

// ---------------------------------------------------------------------------
// sending

type Outcome = 'sent' | 'failed' | 'blocked';

async function sendOne(
  b: PendingBroadcast,
  chatId: number,
  d: { nowMs: () => number; sleep: (ms: number) => Promise<void>; send: NonNullable<DrainDeps['send']>; pacer: Pacer },
): Promise<{ outcome: Outcome; telegramDown: boolean }> {
  const markup = parseMarkup(b.reply_markup);
  for (let attempt = 0; ; attempt++) {
    await d.pacer.wait(chatId);
    try {
      await d.send(String(chatId), b.body, markup);
      d.pacer.mark(chatId);
      return { outcome: 'sent', telegramDown: false };
    } catch (err) {
      d.pacer.mark(chatId);
      const status = err instanceof TelegramError ? err.status : null;
      if (status === 403) {
        markBlocked(chatId, Math.floor(d.nowMs() / 1000));
        log.info('subscriber blocked the bot or is gone: marked inactive', { broadcastId: b.id, chatId });
        return { outcome: 'blocked', telegramDown: false };
      }
      if (status === 429 && attempt < MAX_429_RETRIES) {
        const retrySec = err instanceof TelegramError && err.retryAfterSec !== null ? err.retryAfterSec : 1;
        const waitMs = retrySec * 1000 + 250;
        log.warn('telegram rate limit: waiting', { broadcastId: b.id, retryAfterSec: retrySec });
        takeLease(d.nowMs(), waitMs + LEASE_MS);
        await d.sleep(waitMs);
        continue;
      }
      log.warn('broadcast send failed: skipped', { broadcastId: b.id, kind: b.kind, chatId, error: errMsg(err) });
      // No status (network), 5xx or 401: Telegram or the bot itself, not this chat.
      return { outcome: 'failed', telegramDown: status === null || status === 401 || status >= 500 };
    }
  }
}

/**
 * Sends pending broadcasts until none is left (or the lease is lost, or
 * Telegram looks down). Never throws for a send error. Does nothing in
 * POST_DRY_RUN or without a bot token.
 */
export async function drainBroadcasts(deps: DrainDeps = {}): Promise<DrainResult> {
  const res: DrainResult = { broadcasts: 0, sent: 0, failed: 0, blocked: 0, busy: false };
  if (config.postDryRun || !botConfigured()) return res;
  const nowMs = deps.nowMs ?? Date.now;
  if (nowMs() < downUntilMs) return res;
  const sleep = deps.sleep ?? realSleep;
  const send =
    deps.send ??
    ((chatId: string, html: string, replyMarkup: InlineKeyboard | null) => sendMessage(chatId, html, { retry429: false, replyMarkup }));
  const pacer = deps.nowMs || deps.sleep ? new Pacer(nowMs, sleep) : defaultPacer;
  const d = { nowMs, sleep, send, pacer };

  if (!takeLease(nowMs(), LEASE_MS)) {
    res.busy = true;
    return res;
  }
  let failuresInARow = 0;
  const progress = db().prepare(
    'update broadcasts set cursor = ?, sent = sent + ?, failed = failed + ?, blocked = blocked + ? where id = ?',
  );
  try {
    for (;;) {
      if (!takeLease(nowMs(), LEASE_MS)) {
        res.busy = true;
        break;
      }
      const b = nextBroadcast();
      if (!b) break;
      const nowSec = Math.floor(nowMs() / 1000);
      if (b.created_at < nowSec - BROADCAST_MAX_AGE_SEC) {
        finish(b.id, 'expired', nowSec);
        log.warn('broadcast too old: dropped', { broadcastId: b.id, kind: b.kind, ref: b.ref });
        continue;
      }
      // /perps off: those chats get no Hyperliquid perps post.
      const chats = activeSubscribersAfter(b.cursor, BATCH, { skipPerpsMuted: b.kind === 'perps' });
      if (chats.length === 0) {
        finish(b.id, 'done', nowSec);
        res.broadcasts += 1;
        const c = db().prepare('select sent, failed, blocked from broadcasts where id = ?').get(b.id) as Record<string, number>;
        log.info('broadcast done', { broadcastId: b.id, kind: b.kind, ref: b.ref, ...c });
        continue;
      }
      for (const chatId of chats) {
        // Renewed before every message, not once per batch: one slow send (up to the 15 s
        // request timeout) is shorter than the lease, a batch of slow sends is not. A lease
        // that ran out mid-batch let a second process send the same broadcast again.
        if (!takeLease(nowMs(), LEASE_MS)) {
          res.busy = true;
          return res;
        }
        const { outcome, telegramDown } = await sendOne(b, chatId, d);
        progress.run(chatId, outcome === 'sent' ? 1 : 0, outcome === 'failed' ? 1 : 0, outcome === 'blocked' ? 1 : 0, b.id);
        res[outcome] += 1;
        failuresInARow = telegramDown ? failuresInARow + 1 : 0;
        if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
          downUntilMs = nowMs() + DOWN_BACKOFF_MS;
          log.error('telegram looks down: broadcasts paused', { broadcastId: b.id, retryInMs: DOWN_BACKOFF_MS });
          return res;
        }
      }
    }
  } finally {
    releaseLease();
  }
  return res;
}

/**
 * Starts draining in the background in this process and returns at once
 * (the promise settles when this run is over; it never rejects).
 */
export function kickBroadcasts(): Promise<void> {
  if (running) {
    rerun = true;
    return running.then(() => undefined);
  }
  const empty: DrainResult = { broadcasts: 0, sent: 0, failed: 0, blocked: 0, busy: false };
  running = (async () => {
    let last = empty;
    do {
      rerun = false;
      last = await drainBroadcasts();
    } while (rerun && !last.busy);
    return last;
  })()
    .catch((err: unknown) => {
      log.error('broadcast drain failed', { error: errMsg(err) });
      return empty;
    })
    .then((last) => {
      running = null;
      // Another process is sending: look again once its lease could have run out.
      if (last.busy) setTimeout(() => void kickBroadcasts(), 5_000).unref();
      return last;
    });
  return running.then(() => undefined);
}

/** Resolves when this process is not draining (tests). */
export async function broadcastIdle(): Promise<void> {
  while (running) await running;
}

/**
 * Waits (at most `maxMs`) until the broadcast of `postId` is finished. Used
 * for calls, so subscribers normally see the call before the buy; it never
 * holds the buy longer than `maxMs`. Returns the broadcast status.
 */
export async function waitForBroadcast(postId: number, maxMs: number): Promise<string | null> {
  const deadline = Date.now() + maxMs;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([kickBroadcasts(), new Promise<void>((r) => (timer = setTimeout(r, maxMs)))]);
  clearTimeout(timer);
  for (;;) {
    const st = broadcastStatus(postId);
    if (st !== 'pending' || Date.now() >= deadline) return st;
    await realSleep(Math.min(100, deadline - Date.now()));
  }
}
