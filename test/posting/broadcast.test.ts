/**
 * The public signal bot: /start /stop /help for anyone, subscriber broadcasts
 * with Telegram's limits, owner-only alerts and commands, and the call gate.
 * Fetch is mocked and the credentials are fake: nothing leaves the machine.
 * Posting is "live" for this file only (config mocked, no .env touched).
 */
import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const tag = `${process.pid}-${Date.now()}`;
  process.env.KILL_FILE = `/tmp/elyscope-broadcast-test-KILL-${tag}`;
  return { kill: process.env.KILL_FILE, tg: '555444333:FAKE_broadcast_bot_token_for_tests' };
});

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, postDryRun: false, xEnabled: false, telegram: { chatId: undefined, ownerId: '424242' } },
    secrets: { ...actual.secrets, telegramBotToken: fake.tg },
  };
});

import { config, secrets } from '../../src/config.js';
import { db, kvGet, kvSet, now, useTestDb } from '../../src/db.js';
import {
  broadcastIdle,
  drainBroadcasts,
  enqueueBroadcast,
  LEASE_KEY,
  MAX_PER_SEC,
  PER_CHAT_GAP_MS,
} from '../../src/posting/broadcast.js';
import { ALREADY_SUBSCRIBED, handleUpdate, NOT_SUBSCRIBED, PUBLIC_HELP, STOPPED, WELCOME } from '../../src/posting/commands.js';
import { publish, resetPostingStateForTest } from '../../src/posting/index.js';
import { BUTTON } from '../../src/posting/format.js';
import { postMarkup, recordPost } from '../../src/posting/store.js';
import { activeSubscriberCount, subscribe } from '../../src/posting/subscribers.js';
import type { TgUpdate } from '../../src/posting/telegram.js';
import type { CallPayload } from '../../src/posting/types.js';
import { isKilled, isPaused } from '../../src/state.js';
import { DASHES, insertAll, T } from './fixtures.js';

const OWNER = 424242;
const STRANGER = 777;

interface Sent {
  chatId: string;
  text: string;
  /** reply_markup as Telegram got it (undefined: none was sent). */
  markup?: unknown;
  /** Link previews off on every message. */
  preview?: unknown;
}
let sent: Sent[] = [];
/** chat id -> queued failures for that chat (first in, first out). */
let failFor: Map<string, Array<{ code: number; description: string; retry_after?: number }>> = new Map();
let nextMessageId = 100;
let wire = '';

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  wire += url;
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  const json = (status: number, j: unknown) => new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } });
  if (!url.startsWith('https://api.telegram.org/') || !url.endsWith('/sendMessage')) throw new Error(`unexpected request to ${url}`);
  const chatId = String(body.chat_id);
  sent.push({ chatId, text: String(body.text), markup: body.reply_markup, preview: body.link_preview_options });
  const f = failFor.get(chatId)?.shift();
  if (f) {
    return json(f.code, { ok: false, error_code: f.code, description: f.description, parameters: f.retry_after !== undefined ? { retry_after: f.retry_after } : undefined });
  }
  nextMessageId += 1;
  return json(200, { ok: true, result: { message_id: nextMessageId } });
});
vi.stubGlobal('fetch', fetchMock);

let logs = '';
let updateId = 5000;

function msg(text: string, fromId: number, opts: { chatId?: number; type?: string; age?: number } = {}): TgUpdate {
  updateId += 1;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: now() - (opts.age ?? 0),
      text,
      from: { id: fromId, is_bot: false },
      chat: { id: opts.chatId ?? fromId, type: opts.type ?? 'private' },
    },
  };
}

let ownerReplies: string[] = [];
let publicReplies: Array<{ chatId: string; html: string }> = [];
const deps = () => ({
  reply: async (html: string) => void ownerReplies.push(html),
  replyTo: async (chatId: string, html: string) => void publicReplies.push({ chatId, html }),
  botUsername: 'ElyscopeBot',
});

/** A fake clock for drainBroadcasts: sleeping moves time, nothing waits. */
function fakeClock() {
  let t = Date.now();
  const slept: number[] = [];
  const times: number[] = [];
  return {
    slept,
    times,
    deps: {
      nowMs: () => t,
      sleep: async (ms: number) => {
        slept.push(ms);
        t += ms;
      },
    },
    mark: () => times.push(t),
  };
}

const call: CallPayload = {
  token: T.good,
  symbol: 'ZELYSIUM',
  name: 'Zelysium',
  sizeHype: '0.16',
  sizeUsd: null,
  onchainScore: 84,
  builderScore: 72,
  builderVerdict: 'ok',
  githubUrl: null,
  dryRun: false,
};

function addSubscribers(ids: number[]): void {
  for (const id of ids) subscribe(id);
}

/** A recorded 'telegram' post with its queued broadcast, as publish() leaves it. */
function queued(ref: string, html = '<b>Exit</b> test'): number {
  const id = recordPost('exit', ref, 'telegram', false, null, html)!;
  enqueueBroadcast(id);
  return id;
}

const broadcastRow = (postId: number) =>
  db().prepare('select status, sent, failed, blocked, cursor from broadcasts where post_id = ?').get(postId) as {
    status: string;
    sent: number;
    failed: number;
    blocked: number;
    cursor: number | null;
  };

beforeEach(() => {
  useTestDb();
  resetPostingStateForTest();
  sent = [];
  failFor = new Map();
  ownerReplies = [];
  publicReplies = [];
  logs = '';
  wire = '';
  (config.telegram as { chatId: string | undefined }).chatId = undefined;
  const capture = (chunk: string | Uint8Array) => {
    logs += String(chunk);
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture);
});

afterEach(async () => {
  await broadcastIdle();
  vi.restoreAllMocks();
  rmSync(fake.kill, { force: true });
});

afterAll(() => rmSync(fake.kill, { force: true }));

describe('subscribing', () => {
  it('/start subscribes with a welcome, again is idempotent, /stop unsubscribes, /help lists the commands', async () => {
    expect(await handleUpdate(msg('/start', STRANGER), deps())).toEqual({ handled: true, command: 'start', ok: true });
    expect(publicReplies.at(-1)).toEqual({ chatId: String(STRANGER), html: WELCOME });
    expect(WELCOME).toContain('You will get every signal and call here. /stop to unsubscribe.');
    expect(WELCOME).toContain('Public testing. Not financial advice.');
    expect(WELCOME).not.toMatch(DASHES);

    await handleUpdate(msg('/start@ElyscopeBot', STRANGER), deps());
    expect(publicReplies.at(-1)!.html).toBe(ALREADY_SUBSCRIBED);
    const rows = () => db().prepare('select * from subscribers').all() as Array<Record<string, unknown>>;
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ chat_id: STRANGER, active: 1, stopped_at: null, blocked_at: null });

    await handleUpdate(msg('/stop', STRANGER), deps());
    expect(publicReplies.at(-1)!.html).toBe(STOPPED);
    expect(rows()[0]).toMatchObject({ active: 0 });
    expect(rows()[0]!.stopped_at).toEqual(expect.any(Number));
    await handleUpdate(msg('/stop', STRANGER), deps());
    expect(publicReplies.at(-1)!.html).toBe(NOT_SUBSCRIBED);

    await handleUpdate(msg('/start', STRANGER), deps());
    expect(publicReplies.at(-1)!.html).toBe(WELCOME);
    expect(rows()[0]).toMatchObject({ active: 1, stopped_at: null });

    await handleUpdate(msg('/help', STRANGER), deps());
    expect(publicReplies.at(-1)!.html).toBe(PUBLIC_HELP);
    expect(PUBLIC_HELP).toContain('/start');
    expect(PUBLIC_HELP).toContain('/stop');
    expect(PUBLIC_HELP).not.toContain('/kill');
    expect(ownerReplies).toHaveLength(0);
  });

  it('stores the chat id, dates and the perps mute only, nothing else about a user', () => {
    const cols = (db().prepare('pragma table_info(subscribers)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(['chat_id', 'subscribed_at', 'active', 'stopped_at', 'blocked_at', 'perps_muted']);
  });

  it('works in private chats only: a group /start subscribes nobody', async () => {
    const r = await handleUpdate(msg('/start', STRANGER, { chatId: -100123, type: 'supergroup' }), deps());
    expect(r.handled).toBe(false);
    expect(activeSubscriberCount()).toBe(0);
    expect(publicReplies).toHaveLength(0);
  });
});

describe('owner only', () => {
  it('a non-owner cannot run /kill, /pause, /approve or /status: never executed, only the public help back', async () => {
    for (const c of ['/kill', '/pause', '/approve 1', '/status', '/resume']) {
      expect(await handleUpdate(msg(c, STRANGER), deps())).toEqual({ handled: false, reason: 'not the owner' });
    }
    expect(isKilled()).toBe(false);
    expect(isPaused()).toBe(false);
    expect(ownerReplies).toHaveLength(0);
    expect(publicReplies.map((r) => r.html)).toEqual(Array(5).fill(PUBLIC_HELP));
    expect(publicReplies.every((r) => r.chatId === String(STRANGER))).toBe(true);
  });

  it('the owner commands keep working for the owner, who can also subscribe', async () => {
    await handleUpdate(msg('/pause', OWNER), deps());
    expect(isPaused()).toBe(true);
    expect(ownerReplies[0]).toContain('Paused.');
    await handleUpdate(msg('/resume', OWNER), deps());
    expect(isPaused()).toBe(false);
    await handleUpdate(msg('/start', OWNER), deps());
    expect(activeSubscriberCount()).toBe(1);
    await handleUpdate(msg('/help', OWNER), deps());
    expect(publicReplies.at(-1)!.html).toContain('/kill');
  });

  it('alerts go to the owner only, never to a subscriber, and queue no broadcast', async () => {
    addSubscribers([1001, 1002, 1003]);
    const r = await publish('alert', 'a1', { level: 'warn', message: 'balance below the gas reserve' });
    expect(r.posted).toBe(true);
    await broadcastIdle();
    expect(sent.map((s) => s.chatId)).toEqual(['424242']);
    expect((db().prepare('select count(*) n from broadcasts').get() as { n: number }).n).toBe(0);
  });
});

describe('broadcasts', () => {
  it('a signal reaches every active subscriber once, and the optional chat too', async () => {
    (config.telegram as { chatId: string | undefined }).chatId = '@extra_chat';
    insertAll();
    addSubscribers([1001, 1002, 1003]);
    subscribe(1004);
    db().prepare('update subscribers set active = 0 where chat_id = 1004').run();

    const r = await publish('signal', T.good, { token: T.good });
    expect(r.posted).toBe(true);
    await broadcastIdle();
    expect(sent.map((s) => s.chatId).sort()).toEqual(['1001', '1002', '1003', '@extra_chat']);
    expect(new Set(sent.map((s) => s.text)).size).toBe(1);
    const post = db().prepare(`select id, message_id from posts where kind = 'signal' and channel = 'telegram'`).get() as { id: number; message_id: string };
    expect(post.message_id).not.toBeNull();
    expect(broadcastRow(post.id)).toMatchObject({ status: 'done', sent: 3, failed: 0, blocked: 0 });

    // Duplicate: nothing more is sent.
    sent = [];
    expect(await publish('signal', T.good, { token: T.good })).toMatchObject({ posted: false, reason: 'duplicate' });
    await broadcastIdle();
    expect(sent).toHaveLength(0);
  });

  it('sends to N subscribers within the overall and per-chat limits', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => 2000 + i);
    addSubscribers(ids);
    const postA = queued('1:1');
    const postB = queued('1:2');
    const clock = fakeClock();
    const times: Array<{ chatId: string; t: number }> = [];
    const r = await drainBroadcasts({
      ...clock.deps,
      send: async (chatId) => void times.push({ chatId, t: clock.deps.nowMs() }),
    });
    expect(r).toMatchObject({ broadcasts: 2, sent: 120, failed: 0, blocked: 0, busy: false });
    expect(times).toHaveLength(120);
    for (let i = 1; i < times.length; i++) expect(times[i]!.t - times[i - 1]!.t).toBeGreaterThanOrEqual(1000 / MAX_PER_SEC - 1e-9);
    const last = new Map<string, number>();
    for (const { chatId, t } of times) {
      if (last.has(chatId)) expect(t - last.get(chatId)!).toBeGreaterThanOrEqual(PER_CHAT_GAP_MS);
      last.set(chatId, t);
    }
    expect(broadcastRow(postA)).toMatchObject({ status: 'done', sent: 60 });
    expect(broadcastRow(postB)).toMatchObject({ status: 'done', sent: 60 });
  });

  it('403 marks the subscriber blocked and the broadcast goes on', async () => {
    addSubscribers([3001, 3002, 3003]);
    failFor.set('3002', [{ code: 403, description: 'Forbidden: bot was blocked by the user' }]);
    const post = queued('2:1');
    const clock = fakeClock();
    const r = await drainBroadcasts(clock.deps);
    expect(r).toMatchObject({ sent: 2, blocked: 1, failed: 0 });
    expect(broadcastRow(post)).toMatchObject({ status: 'done', sent: 2, blocked: 1 });
    const s = db().prepare('select active, blocked_at from subscribers where chat_id = 3002').get() as { active: number; blocked_at: number | null };
    expect(s.active).toBe(0);
    expect(s.blocked_at).toEqual(expect.any(Number));
    expect(activeSubscriberCount()).toBe(2);

    // The next broadcast skips the blocked chat.
    sent = [];
    queued('2:2');
    await drainBroadcasts(fakeClock().deps);
    expect(sent.map((x) => x.chatId)).toEqual(['3001', '3003']);
  });

  it('429 waits for retry_after and retries the same chat', async () => {
    addSubscribers([4001, 4002]);
    failFor.set('4001', [{ code: 429, description: 'Too Many Requests: retry after 3', retry_after: 3 }]);
    const post = queued('3:1');
    const clock = fakeClock();
    const r = await drainBroadcasts(clock.deps);
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    expect(clock.slept.some((ms) => ms >= 3000)).toBe(true);
    expect(sent.map((x) => x.chatId)).toEqual(['4001', '4001', '4002']);
    expect(broadcastRow(post)).toMatchObject({ status: 'done', sent: 2 });
  });

  it('any other error is logged, that chat is skipped, the rest still get it; no token in the logs', async () => {
    addSubscribers([5001, 5002, 5003]);
    failFor.set('5001', [{ code: 400, description: 'Bad Request: chat not found' }]);
    const post = queued('4:1');
    const r = await drainBroadcasts(fakeClock().deps);
    expect(r).toMatchObject({ sent: 2, failed: 1, blocked: 0 });
    expect(broadcastRow(post)).toMatchObject({ status: 'done', sent: 2, failed: 1 });
    expect(activeSubscriberCount()).toBe(3);
    expect(logs).toContain('chat not found');
    expect(wire).toContain(fake.tg); // the token is in the request URL only...
    expect(logs).not.toContain(fake.tg); // ...never in a log line
  });

  it('only one process sends at a time (the lease)', async () => {
    addSubscribers([6001]);
    const post = queued('5:1');
    kvSet(LEASE_KEY, `other-process ${Date.now() + 30_000}`);
    const r = await drainBroadcasts(fakeClock().deps);
    expect(r.busy).toBe(true);
    expect(sent).toHaveLength(0);
    expect(broadcastRow(post).status).toBe('pending');
    kvSet(LEASE_KEY, `other-process ${Date.now() - 1}`); // expired: the holder died
    expect((await drainBroadcasts(fakeClock().deps)).sent).toBe(1);
    expect(broadcastRow(post).status).toBe('done');
  });

  it('keeps its lease through a batch of slow sends, so no second process sends the same broadcast', async () => {
    addSubscribers([7001, 7002, 7003, 7004, 7005]);
    const post = queued('6:1');
    let t = Date.now();
    const leaseValidAtSend: boolean[] = [];
    const r = await drainBroadcasts({
      nowMs: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      send: async () => {
        // What another process sees when it looks for the lease right now.
        const until = Number((kvGet(LEASE_KEY) ?? '').split(' ')[1]);
        leaseValidAtSend.push(until > t);
        t += 12_000; // Telegram answers slowly, under its 15 s request timeout
      },
    });
    expect(r).toMatchObject({ sent: 5, busy: false });
    expect(leaseValidAtSend).toEqual([true, true, true, true, true]);
    expect(broadcastRow(post)).toMatchObject({ status: 'done', sent: 5 });
  });

  it('stops at once when another process holds the lease mid-batch', async () => {
    addSubscribers([8001, 8002, 8003]);
    const post = queued('7:1');
    const got: string[] = [];
    const clock = fakeClock();
    const r = await drainBroadcasts({
      ...clock.deps,
      send: async (chatId) => {
        got.push(chatId);
        if (chatId === '8001') kvSet(LEASE_KEY, `other-process ${clock.deps.nowMs() + 30_000}`);
      },
    });
    expect(got).toEqual(['8001']); // 8002 and 8003 are the other process's to send
    expect(r.busy).toBe(true);
    expect(broadcastRow(post)).toMatchObject({ status: 'pending', sent: 1, cursor: 8001 });
  });
});

describe('URL buttons', () => {
  const POOL_ID = `0x${'cd'.repeat(32)}`;
  const withLinks: CallPayload = {
    ...call,
    githubUrl: 'https://github.com/zelysium-labs/zelysium-protocol',
    poolId: POOL_ID,
    xUrl: 'https://twitter.com/zelysium',
  };
  const expected = {
    inline_keyboard: [
      [
        { text: BUTTON.dexscreener, url: `https://dexscreener.com/elysium/${POOL_ID}` },
        { text: BUTTON.montra, url: `https://montramarkets.xyz/token/${T.good}` },
      ],
      [
        { text: BUTTON.github, url: 'https://github.com/zelysium-labs/zelysium-protocol' },
        { text: BUTTON.x, url: 'https://x.com/zelysium' },
      ],
      [{ text: BUTTON.terminal, url: `${config.siteUrl}/terminal` }],
    ],
  };

  it('a call goes to every subscriber and the optional chat with the same buttons, previews off', async () => {
    (config.telegram as { chatId: string | undefined }).chatId = '@extra_chat';
    addSubscribers([8001, 8002, 8003]);
    const r = await publish('call', T.good, withLinks);
    expect(r.posted).toBe(true);
    await broadcastIdle();
    expect(sent.map((s) => s.chatId).sort()).toEqual(['8001', '8002', '8003', '@extra_chat']);
    for (const s of sent) {
      expect(s.markup, s.chatId).toEqual(expected);
      expect(s.preview).toEqual({ is_disabled: true });
      expect(s.text).not.toContain('<a href'); // the links are buttons, not text
    }
    // Stored with the post, so a broadcast resumed by another process sends them too.
    expect(postMarkup(r.postIds[0]!)).toEqual(expected);
  });

  it('a broadcast picked up later (restart) still sends the stored buttons', async () => {
    addSubscribers([8101, 8102]);
    const markup = { inline_keyboard: [[{ text: 'Montra', url: `https://montramarkets.xyz/token/${T.good}` }]] };
    const id = recordPost('exit', '9:9', 'telegram', false, null, '<b>Exit</b> test', markup)!;
    enqueueBroadcast(id);
    const got: unknown[] = [];
    await drainBroadcasts({ ...fakeClock().deps, send: async (_chatId, _html, m) => void got.push(m) });
    expect(got).toEqual([markup, markup]);
  });

  it('posts without buttons (and alerts) send no reply_markup', async () => {
    addSubscribers([8201]);
    queued('9:10');
    await drainBroadcasts(fakeClock().deps);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.markup).toBeUndefined();
    sent = [];
    await publish('alert', 'a1', { level: 'warn', message: 'test' });
    expect(sent.map((s) => s.chatId)).toEqual(['424242']);
    expect(sent[0]!.markup).toBeUndefined();
  });

  it('exits carry the token buttons too', async () => {
    addSubscribers([8301]);
    const r = await publish('exit', '3:4', {
      positionId: 3,
      token: T.good,
      symbol: 'ZELYSIUM',
      reason: 'take profit 3x (the initial + 10%)',
      soldTokens: '100',
      proceedsHype: '0.25',
      pnlHype: null,
      pnlPct: null,
      txHash: null,
      dryRun: false,
      exitKind: 'take_profit',
      poolId: POOL_ID,
    });
    expect(r.posted).toBe(true);
    await broadcastIdle();
    const rows = (sent[0]!.markup as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard;
    expect(rows.map((row) => row.map((b) => b.text))).toEqual([[BUTTON.dexscreener, BUTTON.montra], [BUTTON.terminal]]);
  });
});

describe('the call gate', () => {
  /** The send function's check (src/sender.ts), live mode. */
  const sendersCallCheck = (token: string) =>
    db().prepare(`select id from posts where kind = 'call' and ref = ? and created_at >= ? and dry_run = 0 limit 1`).get(token, now() - 600);

  it('a call counts as published with zero subscribers: recorded, broadcast attempted', async () => {
    expect(activeSubscriberCount()).toBe(0);
    const r = await publish('call', T.good, call);
    expect(r).toMatchObject({ posted: true });
    expect(sendersCallCheck(T.good)).toBeDefined();
    expect(broadcastRow(r.postIds[0]!)).toMatchObject({ status: 'done', sent: 0 });
    expect(sent).toHaveLength(0);
  });

  it('subscribers get the call before publish() returns', async () => {
    addSubscribers([7001, 7002]);
    const r = await publish('call', T.good, call);
    expect(r.posted).toBe(true);
    expect(sent.map((s) => s.chatId)).toEqual(['7001', '7002']);
    expect(broadcastRow(r.postIds[0]!)).toMatchObject({ status: 'done', sent: 2 });
  });

  it('the optional chat failing does not stop the call', async () => {
    (config.telegram as { chatId: string | undefined }).chatId = '@gone_chat';
    failFor.set('@gone_chat', [{ code: 400, description: 'Bad Request: chat not found' }]);
    const r = await publish('call', T.good, call);
    expect(r.posted).toBe(true);
    expect(r.reason).toContain('telegram chat');
    expect(r.reason).not.toContain(fake.tg);
    expect(sendersCallCheck(T.good)).toBeDefined();
  });

  it('without a bot token nothing can be sent, so no call row and no buy', async () => {
    const s = secrets as { telegramBotToken: string | undefined };
    s.telegramBotToken = undefined;
    try {
      const r = await publish('call', T.good, call);
      expect(r).toMatchObject({ posted: false, reason: 'telegram bot not configured' });
      expect(sendersCallCheck(T.good)).toBeUndefined();
    } finally {
      s.telegramBotToken = fake.tg;
    }
  });

  it('PAUSED and KILL still block calls', async () => {
    const { setPaused, tripKill } = await import('../../src/state.js');
    setPaused(true, 'test');
    expect(await publish('call', T.good, call)).toMatchObject({ posted: false, reason: 'paused' });
    setPaused(false, 'test');
    tripKill('test', 'test');
    expect((await publish('call', T.good, call)).posted).toBe(false);
    expect(sendersCallCheck(T.good)).toBeUndefined();
  });
});
