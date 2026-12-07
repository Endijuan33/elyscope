/**
 * Posting entry point used by the agent and the jobs.
 * INTERFACE OWNED BY CORE (keep this signature). Implementation: the posting work.
 *
 * Channels per kind:
 * - signal, call, recap: every subscriber of the public bot (a background
 *   broadcast, see broadcast.ts), the optional extra Telegram chat
 *   TELEGRAM_CHAT_ID when it is set, plus X (main post without links, links in
 *   a reply) when X_ENABLED.
 * - exit, buyback, settlement: the bot subscribers and the optional extra chat.
 * - alert: the owner's private chat (TELEGRAM_OWNER_ID) only, never a subscriber.
 * - builders (a Builders List status change): the bot subscribers and the optional
 *   extra chat, never X; at most posting.maxPostsPerHour an hour, deduped per ref.
 * - confirmed (a late confirmation, src/builder/confirm.ts): the bot subscribers
 *   and the optional extra chat, never X; once per token, like a new signal.
 *
 * A signal whose builder check is ok but not confirmed by the project is posted
 * capped: "not confirmed by the project yet", never as a plain ok. When a later
 * re-check confirms it, the 'confirmed' post goes out once.
 *
 * Gates, in order: payload check, PAUSED (signal, call, recap), KILL (call: no buy
 * can follow), the stored-row gate for signals (on-chain pass, min score, builder
 * check stored, GitHub link, no red flag), dedupe per (kind, ref, channel, mode),
 * the hourly signal limit.
 * POST_DRY_RUN prints once instead of sending and records dry_run = 1 rows.
 *
 * The 'telegram' row of a public kind is written once the bot can send (token
 * set) and before the broadcast starts; the broadcast is then queued and started.
 * A call counts as published at that point, also with zero subscribers (the
 * public proof is the website, which shows every call with its time). For a
 * call, publish() also waits up to CALL_BROADCAST_WAIT_MS for the broadcast, so
 * subscribers normally see the call before the buy. The row always exists
 * before publish() returns: a 'call' row is what lets sendTx() buy.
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
  buttonsToPlain,
  htmlToPlain,
  type Formatted,
} from './format.js';
import { formatBuildersUpdate, storedRepoLines } from './builders-update.js';
import { validatePayload } from './payloads.js';
import { signalView, type SignalRow } from './signal-view.js';
import { countPostsSince, findPost, recordPost, type Channel } from './store.js';
import { enqueueBroadcast, kickBroadcasts, resetBroadcastStateForTest, waitForBroadcast } from './broadcast.js';
import { activeSubscriberCount } from './subscribers.js';
import { botConfigured, sendMessage, type InlineKeyboard } from './telegram.js';
import { launchAgeSec, storedTokenFacts } from './token-facts.js';
import { hasLink, isAddress } from './text.js';
import type { PayloadByKind, PostKind, PublishResult } from './types.js';
import { postTweet, xCredentials, XError } from './x.js';

export type * from './types.js';

const log = logger('posting');

const X_KINDS: ReadonlySet<PostKind> = new Set<PostKind>(['signal', 'call', 'recap']);
const PAUSABLE: ReadonlySet<PostKind> = new Set<PostKind>(['signal', 'call', 'recap', 'confirmed']);
/** How long publish('call') waits for its broadcast before it returns anyway. */
export const CALL_BROADCAST_WAIT_MS = 10_000;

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
  resetBroadcastStateForTest();
}

/** True while failures on the optional extra chat (TELEGRAM_CHAT_ID) hold back sends there (calls and alerts still try). */
export function telegramBackingOff(): boolean {
  return Date.now() < tgBlockedUntil;
}

/**
 * Posts one item to its channels (bot subscribers and the optional extra chat, X;
 * alerts to the owner chat only),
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

/** The ref of a Hyperliquid signal post: "hl:<chain>:<address or token id>". Never a bare address, so never a Montra ref. */
export const HL_SIGNAL_REF = /^hl:(hyperevm:0x[0-9a-f]{40}|hypercore:0x[0-9a-f]{32})$/;

/**
 * Posts a Hyperliquid signal (src/hl): Telegram only (bot subscribers and the
 * optional extra chat), never X. The caller builds the message from its stored
 * hl_signals row and checks the signal rule itself (pass, GitHub link, no red
 * flag). Same gates as a Montra signal: PAUSED, dedupe per ref, the shared
 * hourly signal limit, POST_DRY_RUN. Signals only: it never writes a 'call'
 * row, so the send function can never buy because of it. Never throws.
 */
export async function publishHlSignal(ref: string, msg: Formatted): Promise<PublishResult> {
  const key = `signal:${ref}`;
  const prev = inFlight.get(key) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then((): Promise<PublishResult> | PublishResult => {
      if (!HL_SIGNAL_REF.test(ref)) return refuse('signal', ref, 'invalid Hyperliquid signal ref', 'warn');
      if (isPaused()) return refuse('signal', ref, 'paused');
      return deliverFormatted('signal', ref, { ...msg, x: null, xReply: null }, config.postDryRun);
    });
  inFlight.set(key, run);
  try {
    return await run;
  } catch (err) {
    log.error('publish failed', { kind: 'signal', ref, error: errMsg(err) });
    return { posted: false, postIds: [], reason: `error: ${errMsg(err)}` };
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

/** The ref of a Hyperliquid perps post: "perps:call:<id>" (a call) or "perps:close:<id>" (a position closed). */
export const PERPS_REF = /^perps:(call|close):[1-9]\d{0,11}$/;

/**
 * Posts a Hyperliquid perps message (src/perps): Telegram only, to every bot
 * subscriber who has not sent /perps off (broadcast.ts skips muted chats for
 * this kind) and the optional extra chat, never X. The caller builds the
 * message from its stored rows. A call is held back while PAUSED; a close
 * message is not (closing stays allowed while paused, and people should see
 * it). Dedupe per ref and POST_DRY_RUN like every other post. The perps caps
 * (cooldown, calls per hour and day) are applied by the caller before the call
 * row exists. Never writes a 'call' row: the Elysium send function never sees
 * it. Never throws.
 */
export async function publishPerps(ref: string, msg: Formatted): Promise<PublishResult> {
  const key = `perps:${ref}`;
  const prev = inFlight.get(key) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then((): Promise<PublishResult> | PublishResult => {
      if (!PERPS_REF.test(ref)) return refuse('perps', ref, 'invalid perps ref', 'warn');
      if (ref.startsWith('perps:call:') && isPaused()) return refuse('perps', ref, 'paused');
      return deliverFormatted('perps', ref, { ...msg, x: null, xReply: null }, config.postDryRun);
    });
  inFlight.set(key, run);
  try {
    return await run;
  } catch (err) {
    log.error('publish failed', { kind: 'perps', ref, error: errMsg(err) });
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
  if (kind === 'signal' || kind === 'call' || kind === 'confirmed') {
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
    case 'signal':
    case 'confirmed': {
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
      const late = row.confirm_state ?? null;
      if (kind === 'signal') {
        // A late confirmation is posted as 'confirmed' (once); one whose fresh on-chain re-check failed is not posted again.
        if (late === 'confirmed') return refuse(kind, ref, 'confirmed by the project later: posted as the confirmation');
        if (late === 'onchain_failed') return refuse(kind, ref, 'confirmed by the project, but the fresh on-chain re-check refused it');
      } else if (late !== 'confirmed' || v.builder.confirmedAt === null || v.builder.confirmation !== 'confirmed') {
        return refuse(kind, ref, 'not a late confirmation with a fresh on-chain pass');
      }
      const facts = storedTokenFacts(ref);
      const t = now();
      msg = formatSignal(v, ctx, {
        xUrl: facts.xUrl,
        launchAgeSec: launchAgeSec(facts.launchedAt, t),
        repoLines: storedRepoLines(ref, t),
        confirmedAfterSec: kind === 'confirmed' ? launchAgeSec(facts.launchedAt, v.builder.confirmedAt ?? t) : undefined,
      });
      if (kind === 'confirmed') msg = { ...msg, x: null, xReply: null };
      break;
    }
    case 'call':
      msg = formatCall(payload as PayloadByKind['call'], ctx);
      break;
    case 'exit':
      msg = formatExit(payload as PayloadByKind['exit'], ctx);
      break;
    case 'buyback':
      msg = formatBuyback(payload as PayloadByKind['buyback'], ctx);
      break;
    case 'settlement': {
      let split = { buybackPct: 60, costsPct: 10, staysPct: 30 };
      try {
        const s = loadRisk().settlement;
        split = { buybackPct: s.buybackPct, costsPct: s.costsPct, staysPct: s.staysPct };
      } catch (err) {
        return refuse(kind, ref, `risk config invalid: ${errMsg(err)}`, 'warn');
      }
      msg = formatSettlement(payload as PayloadByKind['settlement'], split, ctx);
      break;
    }
    case 'recap':
      msg = formatRecap(payload as PayloadByKind['recap'], ctx);
      break;
    case 'alert':
      msg = formatAlert(payload as PayloadByKind['alert']);
      break;
    case 'builders':
      msg = formatBuildersUpdate(payload as PayloadByKind['builders'], ctx);
      break;
    case 'perps':
      return refuse(kind, ref, 'perps posts go through publishPerps()', 'warn');
    default:
      return refuse(kind, ref, `unknown kind ${String(kind)}`, 'warn');
  }
  return deliverFormatted(kind, ref, msg, dryRun);
}

/**
 * The channel part of publish(): dedupe, the hourly signal limit, Telegram
 * (bot subscribers and the optional extra chat) and X. Shared by publish() and
 * publishHlSignal(), so a Hyperliquid signal counts against the same hourly
 * limit and the same one-post-per-ref rule as a Montra signal.
 */
async function deliverFormatted(kind: PostKind, ref: string, msg: Formatted, dryRun: boolean): Promise<PublishResult> {
  if (msg.x && hasLink(msg.x)) return refuse(kind, ref, 'internal: the X main post would contain a link', 'warn');

  const wantX = X_KINDS.has(kind) && config.xEnabled && msg.x !== null;
  const tgDone = !!findPost(kind, ref, 'telegram', dryRun);
  const xDone = !wantX || !!findPost(kind, ref, 'x', dryRun);
  if (tgDone && xDone) return refuse(kind, ref, 'duplicate');

  if ((kind === 'signal' || kind === 'builders' || kind === 'confirmed') && !tgDone) {
    let maxPerHour: number;
    try {
      maxPerHour = loadRisk().posting.maxPostsPerHour;
    } catch (err) {
      return refuse(kind, ref, `risk config invalid: ${errMsg(err)}`, 'warn');
    }
    // Builders List updates have their own hourly budget, the same size as the signals'.
    if (countPostsSince(kind, 'telegram', dryRun, now() - 3600) >= maxPerHour) {
      return refuse(kind, ref, `rate limited: ${maxPerHour} ${kind === 'builders' ? 'Builders List' : kind} posts per hour`);
    }
  }

  const postIds: number[] = [];
  const failures: string[] = [];

  // Telegram first: for a call, its row must exist before the buy can go.
  if (!tgDone) {
    const r =
      kind === 'alert'
        ? await deliverOwner(kind, ref, msg.telegram, dryRun)
        : await deliverPublic(kind, ref, msg.telegram, msg.buttons, dryRun);
    if (r.ok) {
      if (r.id !== null) postIds.push(r.id);
      if (r.note) failures.push(r.note);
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

type Delivery = { ok: true; id: number | null; note?: string } | { ok: false; reason: string };

function printPost(kind: PostKind, ref: string, channel: Channel, to: string, text: string): void {
  const header = `[POST_DRY_RUN] ${channel} ${kind} ${ref} (to ${to})`;
  process.stdout.write(redact(`\n${header}\n${text}\n[end of ${kind}]\n\n`));
}

function markTelegramFailure(): void {
  tgFailures += 1;
  tgBlockedUntil = Date.now() + Math.min(600_000, 15_000 * 2 ** Math.min(tgFailures - 1, 6));
}

/** Alerts: the owner's private chat only. */
async function deliverOwner(kind: PostKind, ref: string, html: string, dryRun: boolean): Promise<Delivery> {
  if (dryRun) {
    printPost(kind, ref, 'telegram', 'owner chat', htmlToPlain(html));
    const id = recordPost(kind, ref, 'telegram', true, null, html);
    return id === null ? { ok: false, reason: 'duplicate' } : { ok: true, id };
  }
  const target = config.telegram.ownerId;
  if (!target || !botConfigured()) return { ok: false, reason: 'telegram owner chat not configured' };
  try {
    const { messageId } = await sendMessage(target, html);
    tgFailures = 0;
    tgBlockedUntil = 0;
    const id = recordPost(kind, ref, 'telegram', false, messageId, html);
    log.info('posted', { kind, ref, channel: 'telegram', to: 'owner chat', messageId });
    return { ok: true, id };
  } catch (err) {
    markTelegramFailure();
    log.error('telegram send failed', { kind, ref, to: 'owner chat', error: errMsg(err), failures: tgFailures });
    return { ok: false, reason: `telegram: ${errMsg(err)}` };
  }
}

/**
 * Everything public: the optional extra chat first (best effort), then the row
 * (with its URL buttons in post_markup), then the subscriber broadcast in the
 * background, which sends the same buttons to every chat. The extra chat never
 * decides whether the post counts.
 */
async function deliverPublic(kind: PostKind, ref: string, html: string, buttons: InlineKeyboard | null, dryRun: boolean): Promise<Delivery> {
  const chat = config.telegram.chatId?.trim() || null;
  if (dryRun) {
    // Printed once for the whole audience, never once per subscriber.
    let audience = 'bot subscribers';
    try {
      audience = `${activeSubscriberCount()} bot subscribers`;
    } catch {
      // the count is only for the print
    }
    const plain = [htmlToPlain(html), buttonsToPlain(buttons)].filter(Boolean).join('\n\n');
    printPost(kind, ref, 'telegram', chat ? `${audience} and the chat ${chat}` : audience, plain);
    const id = recordPost(kind, ref, 'telegram', true, null, html, buttons);
    return id === null ? { ok: false, reason: 'duplicate' } : { ok: true, id };
  }
  if (!botConfigured()) return { ok: false, reason: 'telegram bot not configured' };

  let messageId: string | null = null;
  let note: string | undefined;
  if (chat) {
    if (kind !== 'call' && telegramBackingOff()) {
      note = 'telegram chat: backing off after errors, skipped';
    } else {
      try {
        messageId = (await sendMessage(chat, html, { replyMarkup: buttons })).messageId;
        tgFailures = 0;
        tgBlockedUntil = 0;
      } catch (err) {
        markTelegramFailure();
        log.error('telegram chat send failed', { kind, ref, error: errMsg(err), failures: tgFailures });
        note = `telegram chat: ${errMsg(err)}`;
      }
    }
  }

  const id = recordPost(kind, ref, 'telegram', false, messageId, html, buttons);
  if (id === null) return { ok: false, reason: 'duplicate' };
  enqueueBroadcast(id);
  log.info('posted', { kind, ref, channel: 'telegram', messageId, broadcast: 'queued' });
  if (kind === 'call') {
    const st = await waitForBroadcast(id, CALL_BROADCAST_WAIT_MS);
    if (st === 'pending') log.warn('call broadcast still running: the call is recorded, the buy may follow', { ref, postId: id });
  } else {
    void kickBroadcasts();
  }
  return { ok: true, id, note };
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
