/**
 * Posting entry point used by the agent and the jobs.
 * INTERFACE OWNED BY CORE (keep this signature). Implementation: the posting work.
 *
 * Channels per kind:
 * - signal, call, recap: the Telegram channel (TELEGRAM_CHAT_ID), plus X (main post
 *   without links, links in a reply) when X_ENABLED.
 * - exit, buyback, settlement: the Telegram channel.
 * - alert: the owner's private chat (TELEGRAM_OWNER_ID).
 *
 * Gates, in order: payload check, PAUSED (signal, call, recap), KILL (call: no buy
 * can follow), the stored-row gate for signals (on-chain pass, min score, builder
 * check stored), dedupe per (kind, ref, channel, mode), the hourly signal limit.
 * POST_DRY_RUN prints instead of sending and records dry_run = 1 rows. A row is
 * written only after its channel accepted the message (or it was printed), and
 * always before publish() returns: a 'call' row is what lets sendTx() buy.
 */
import { config } from '../config.js';
import { db, now } from '../db.js';
import { errMsg, logger, redact } from '../log.js';
import { loadRisk } from '../risk.js';
import { isKilled, isPaused } from '../state.js';
import {
  formatAlert,
  formatBuyback,
  formatCall,
  formatExit,
  formatRecap,
  formatSettlement,
  formatSignal,
  htmlToPlain,
  type Formatted,
} from './format.js';
import { validatePayload } from './payloads.js';
import { signalView, type SignalRow } from './signal-view.js';
import { countPostsSince, findPost, recordPost, type Channel } from './store.js';
import { botConfigured, sendMessage } from './telegram.js';
import { hasLink, isAddress } from './text.js';
import type { PayloadByKind, PostKind, PublishResult } from './types.js';
import { postTweet, xCredentials, XError } from './x.js';

export type * from './types.js';

const log = logger('posting');

const X_KINDS: ReadonlySet<PostKind> = new Set<PostKind>(['signal', 'call', 'recap']);
const PAUSABLE: ReadonlySet<PostKind> = new Set<PostKind>(['signal', 'call', 'recap']);

// In-process state: one publish per (kind, ref) at a time, and back-off after channel errors.
const inFlight = new Map<string, Promise<unknown>>();
let tgFailures = 0;
let tgBlockedUntil = 0;
let xBlockedUntil = 0;
let warnedNoX = false;

/** Tests only: forget back-off state between cases. */
export function resetPostingStateForTest(): void {
  tgFailures = 0;
  tgBlockedUntil = 0;
  xBlockedUntil = 0;
  warnedNoX = false;
}

/** True while Telegram failures keep the poster loop backing off (calls and alerts still try). */
export function telegramBackingOff(): boolean {
  return Date.now() < tgBlockedUntil;
}

/**
 * Posts one item to its channels (Telegram channel, X; alerts to the owner chat),
 * honouring POST_DRY_RUN, X_ENABLED, PAUSED, dedupe and rate limits.
 * `ref` is the dedupe key: token address for signal/call, position id for exit,
 * run id for buyback, settlement week for settlement/recap, any id for alert.
 * Never throws: failures come back as { posted: false, reason }.
 */
export async function publish<K extends PostKind>(kind: K, ref: string, payload: PayloadByKind[K]): Promise<PublishResult> {
  const key = `${kind}:${String(ref).toLowerCase()}`;
  const prev = inFlight.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => publishLocked(kind, ref, payload));
  inFlight.set(key, run);
  try {
    return await run;
  } catch (err) {
    log.error('publish failed', { kind, ref, error: errMsg(err) });
    return { posted: false, postIds: [], reason: `error: ${errMsg(err)}` };
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

function refuse(kind: PostKind, ref: string, reason: string, level: 'info' | 'warn' = 'info'): PublishResult {
  log[level]('not posted', { kind, ref, reason });
  return { posted: false, postIds: [], reason };
}

async function publishLocked<K extends PostKind>(kind: K, rawRef: string, payload: PayloadByKind[K]): Promise<PublishResult> {
  const dryRun = config.postDryRun;
  const checked = validatePayload(kind, payload);
  if (!checked.ok) return refuse(kind, rawRef, `invalid payload: ${checked.reason}`, 'warn');

  let ref = String(rawRef ?? '').trim();
  if (!ref || ref.length > 120) return refuse(kind, rawRef, 'invalid ref');
  if (kind === 'signal' || kind === 'call') {
    if (!isAddress(ref)) return refuse(kind, ref, 'ref must be the token address');
    ref = ref.toLowerCase();
    const token = (payload as PayloadByKind['signal']).token.toLowerCase();
    if (token !== ref) return refuse(kind, ref, 'ref does not match the payload token', 'warn');
  }

  if (PAUSABLE.has(kind) && isPaused()) return refuse(kind, ref, 'paused');
  if (kind === 'call' && isKilled()) return refuse(kind, ref, 'KILL is set: no buy can follow, so no call');

  // Build the message from the stored row or the typed payload.
  let msg: Formatted;
  const ctx = { siteUrl: config.siteUrl };
  switch (kind) {
    case 'signal': {
      const row = db().prepare('select * from signals where token = ?').get(ref) as SignalRow | undefined;
      if (!row) return refuse(kind, ref, 'no stored signal for this token');
      const v = signalView(row);
      if (v.onchain.status !== 'pass') return refuse(kind, ref, `on-chain ${v.onchain.status}: never posted`);
      let minScore: number;
      try {
        minScore = loadRisk().posting.minScore;
      } catch (err) {
        return refuse(kind, ref, `risk config invalid: ${errMsg(err)}`, 'warn');
      }
      if (v.onchain.score === null || v.onchain.score < minScore) {
        return refuse(kind, ref, `on-chain score ${v.onchain.score ?? 'unknown'} below the posting minimum ${minScore}`);
      }
      if (!v.builder.checked) return refuse(kind, ref, 'builder check not stored yet');
      // Owner rule (2026-12-07): no GitHub link, no signal. A red flag is never posted as a signal.
      if (!v.builder.githubUrl) return refuse(kind, ref, 'no GitHub link: signals need one');
      if (v.builder.verdict === 'red_flag') return refuse(kind, ref, 'builder red flag: never posted as a signal');
      msg = formatSignal(v, ctx);
      break;
    }
    case 'call':
      msg = formatCall(payload as PayloadByKind['call'], ctx);
      break;
    case 'exit':
      msg = formatExit(payload as PayloadByKind['exit']);
      break;
    case 'buyback':
      msg = formatBuyback(payload as PayloadByKind['buyback']);
      break;
    case 'settlement': {
      let split = { buybackPct: 60, costsPct: 10, staysPct: 30 };
      try {
        const s = loadRisk().settlement;
        split = { buybackPct: s.buybackPct, costsPct: s.costsPct, staysPct: s.staysPct };
      } catch (err) {
        return refuse(kind, ref, `risk config invalid: ${errMsg(err)}`, 'warn');
      }
      msg = formatSettlement(payload as PayloadByKind['settlement'], split);
      break;
    }
    case 'recap':
      msg = formatRecap(payload as PayloadByKind['recap'], ctx);
      break;
    case 'alert':
      msg = formatAlert(payload as PayloadByKind['alert']);
      break;
    default:
      return refuse(kind, ref, `unknown kind ${String(kind)}`, 'warn');
  }
  if (msg.x && hasLink(msg.x)) return refuse(kind, ref, 'internal: the X main post would contain a link', 'warn');

  const wantX = X_KINDS.has(kind) && config.xEnabled && msg.x !== null;
  const tgDone = !!findPost(kind, ref, 'telegram', dryRun);
  const xDone = !wantX || !!findPost(kind, ref, 'x', dryRun);
  if (tgDone && xDone) return refuse(kind, ref, 'duplicate');

  if (kind === 'signal' && !tgDone) {
    let maxPerHour: number;
    try {
      maxPerHour = loadRisk().posting.maxPostsPerHour;
    } catch (err) {
      return refuse(kind, ref, `risk config invalid: ${errMsg(err)}`, 'warn');
    }
    if (countPostsSince('signal', 'telegram', dryRun, now() - 3600) >= maxPerHour) {
      return refuse(kind, ref, `rate limited: ${maxPerHour} signal posts per hour`);
    }
  }

  const postIds: number[] = [];
  const failures: string[] = [];

  // Telegram first: for a call, its row must exist before the buy can go.
  if (!tgDone) {
    const target = kind === 'alert' ? config.telegram.ownerId : config.telegram.chatId;
    const r = await deliverTelegram(kind, ref, target, msg.telegram, dryRun);
    if (r.ok) {
      if (r.id !== null) postIds.push(r.id);
    } else failures.push(r.reason);
  }

  if (wantX && !xDone) {
    const r = await deliverX(kind, ref, msg.x!, msg.xReply, dryRun);
    if (r.ok) postIds.push(...r.ids);
    else failures.push(r.reason);
  }

  if (postIds.length === 0) {
    return refuse(kind, ref, failures.join('; ') || 'nothing was posted', 'warn');
  }
  return failures.length ? { posted: true, postIds, reason: `partly posted: ${failures.join('; ')}` } : { posted: true, postIds };
}

// ---------------------------------------------------------------------------
// channels

type Delivery = { ok: true; id: number | null } | { ok: false; reason: string };

function printPost(kind: PostKind, ref: string, channel: Channel, to: string, text: string): void {
  const header = `[POST_DRY_RUN] ${channel} ${kind} ${ref} (to ${to})`;
  process.stdout.write(redact(`\n${header}\n${text}\n[end of ${kind}]\n\n`));
}

async function deliverTelegram(
  kind: PostKind,
  ref: string,
  target: string | undefined,
  html: string,
  dryRun: boolean,
): Promise<Delivery> {
  const to = kind === 'alert' ? 'owner chat' : 'channel';
  if (dryRun) {
    printPost(kind, ref, 'telegram', to, htmlToPlain(html));
    const id = recordPost(kind, ref, 'telegram', true, null, html);
    return id === null ? { ok: false, reason: 'duplicate' } : { ok: true, id };
  }
  if (!target || !botConfigured()) return { ok: false, reason: `telegram ${to} not configured` };
  if (kind !== 'call' && kind !== 'alert' && telegramBackingOff()) return { ok: false, reason: 'telegram backing off after errors' };
  try {
    const { messageId } = await sendMessage(target, html);
    tgFailures = 0;
    tgBlockedUntil = 0;
    const id = recordPost(kind, ref, 'telegram', false, messageId, html);
    log.info('posted', { kind, ref, channel: 'telegram', messageId });
    return { ok: true, id };
  } catch (err) {
    tgFailures += 1;
    tgBlockedUntil = Date.now() + Math.min(600_000, 15_000 * 2 ** Math.min(tgFailures - 1, 6));
    log.error('telegram send failed', { kind, ref, error: errMsg(err), failures: tgFailures });
    return { ok: false, reason: `telegram: ${errMsg(err)}` };
  }
}

async function deliverX(
  kind: PostKind,
  ref: string,
  main: string,
  reply: string | null,
  dryRun: boolean,
): Promise<{ ok: true; ids: number[] } | { ok: false; reason: string }> {
  if (dryRun) {
    printPost(kind, ref, 'x', 'X', main);
    const ids: number[] = [];
    const id = recordPost(kind, ref, 'x', true, null, main);
    if (id !== null) ids.push(id);
    if (reply) {
      printPost(kind, ref, 'x_reply', 'X reply', reply);
      const rid = recordPost(kind, ref, 'x_reply', true, null, reply);
      if (rid !== null) ids.push(rid);
    }
    return ids.length ? { ok: true, ids } : { ok: false, reason: 'duplicate' };
  }
  if (!xCredentials()) {
    if (!warnedNoX) log.warn('X_ENABLED is true but the X credentials are not set: X skipped');
    warnedNoX = true;
    return { ok: false, reason: 'x credentials not set' };
  }
  if (Date.now() < xBlockedUntil) return { ok: false, reason: 'x rate limited, waiting for the reset' };
  try {
    const { id: tweetId } = await postTweet(main);
    const ids: number[] = [];
    const id = recordPost(kind, ref, 'x', false, tweetId, main);
    if (id !== null) ids.push(id);
    log.info('posted', { kind, ref, channel: 'x', tweetId });
    if (reply) {
      try {
        const { id: replyId } = await postTweet(reply, tweetId);
        const rid = recordPost(kind, ref, 'x_reply', false, replyId, reply);
        if (rid !== null) ids.push(rid);
      } catch (err) {
        log.error('x reply failed', { kind, ref, error: errMsg(err) });
      }
    }
    return { ok: true, ids };
  } catch (err) {
    if (err instanceof XError && err.status === 429) {
      xBlockedUntil = err.resetAt ? err.resetAt * 1000 : Date.now() + 15 * 60_000;
    }
    log.error('x post failed', { kind, ref, error: errMsg(err) });
    return { ok: false, reason: `x: ${errMsg(err)}` };
  }
}
