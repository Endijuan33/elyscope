/**
 * The sending path of publish(), with fetch mocked and fake credentials.
 * Nothing leaves the machine: Telegram and X are answered by the mock.
 * The config module is mocked for this file only (posting "live", X on);
 * no .env or environment variable is changed.
 */
import { rmSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const tag = `${process.pid}-${Date.now()}`;
  process.env.DB_PATH = `/tmp/elyscope-live-test-${tag}.sqlite`;
  process.env.KILL_FILE = `/tmp/elyscope-live-test-KILL-${tag}`;
  return {
    db: process.env.DB_PATH,
    kill: process.env.KILL_FILE,
    tg: '123456789:FAKE_bot_token_for_tests_only_xyz',
    xKey: 'FAKE_X_API_KEY_0001',
    xSecret: 'FAKE_X_API_SECRET_0002',
    xToken: 'FAKE_X_ACCESS_TOKEN_0003',
    xTokenSecret: 'FAKE_X_ACCESS_SECRET_0004',
  };
});

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, postDryRun: false, xEnabled: true, telegram: { chatId: '@elyscope_test', ownerId: '424242' } },
    secrets: {
      ...actual.secrets,
      telegramBotToken: fake.tg,
      x: { apiKey: fake.xKey, apiSecret: fake.xSecret, accessToken: fake.xToken, accessSecret: fake.xTokenSecret },
    },
  };
});

import { config } from '../../src/config.js';
import { db } from '../../src/db.js';
import { publish, resetPostingStateForTest } from '../../src/posting/index.js';
import type { CallPayload } from '../../src/posting/types.js';
import { insertAll, POOL, T } from './fixtures.js';

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
let calls: Call[] = [];
let tgFail: null | { code: number; description: string; retry_after?: number } = null;
let xStatus = 201;
let nextMessageId = 100;
let nextTweetId = 1_800_000_000_000_000_000n;

const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  calls.push({ url, headers, body });
  const json = (status: number, j: unknown, h: Record<string, string> = {}) =>
    new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json', ...h } });
  if (url.startsWith('https://api.telegram.org/')) {
    if (tgFail) {
      const f = tgFail;
      return json(f.code, { ok: false, error_code: f.code, description: f.description, parameters: f.retry_after !== undefined ? { retry_after: f.retry_after } : undefined });
    }
    nextMessageId += 1;
    return json(200, { ok: true, result: { message_id: nextMessageId } });
  }
  if (url === 'https://api.x.com/2/tweets') {
    if (xStatus !== 201) return json(xStatus, { title: 'Too Many Requests', detail: 'Too Many Requests' }, { 'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 900) });
    nextTweetId += 1n;
    return json(201, { data: { id: nextTweetId.toString(), text: body.text } });
  }
  throw new Error(`unexpected request to ${url}`);
});
vi.stubGlobal('fetch', fetchMock);

beforeEach(() => {
  db().exec('delete from signals; delete from posts; delete from kv; delete from broadcasts; delete from subscribers;');
  resetPostingStateForTest();
  calls = [];
  tgFail = null;
  xStatus = 201;
  (config as { xEnabled: boolean }).xEnabled = true;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterAll(() => {
  vi.restoreAllMocks();
  for (const p of [fake.db, `${fake.db}-wal`, `${fake.db}-shm`, fake.kill]) rmSync(p, { force: true });
});

const secretsList = [fake.tg, fake.xSecret, fake.xTokenSecret];
const rows = (kind: string, ref: string) =>
  db().prepare('select channel, dry_run, message_id from posts where kind = ? and ref = ? order by id').all(kind, ref) as Array<{
    channel: string;
    dry_run: number;
    message_id: string | null;
  }>;

describe('publish, sending', () => {
  it('a passing signal goes to the Telegram channel once and to X with the link in a reply', async () => {
    insertAll();
    const r = await publish('signal', T.good, { token: T.good });
    expect(r.posted).toBe(true);
    expect(r.postIds).toHaveLength(3);

    const [tg, xMain, xReply] = calls;
    expect(tg!.url).toBe(`https://api.telegram.org/bot${fake.tg}/sendMessage`);
    expect(tg!.body).toMatchObject({ chat_id: '@elyscope_test', parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    expect(String(tg!.body.text)).toContain('Public testing. Not financial advice.');
    expect(tg!.body.reply_markup).toMatchObject({
      inline_keyboard: [[{ url: `https://dexscreener.com/elysium/${POOL.good}` }, { url: `https://montramarkets.xyz/token/${T.good}` }], [{}], [{}]],
    });

    expect(xMain!.body.reply).toBeUndefined();
    expect(String(xMain!.body.text)).not.toMatch(/https?:\/\//);
    expect(String(xMain!.body.text).toLowerCase()).not.toContain('dexscreener');
    expect(xMain!.headers.authorization).toMatch(/^OAuth /);
    expect(xMain!.headers.authorization).toContain(`oauth_consumer_key="${fake.xKey}"`);
    expect(xMain!.headers.authorization).toContain('oauth_signature_method="HMAC-SHA1"');
    expect(xReply!.body.reply).toEqual({ in_reply_to_tweet_id: (nextTweetId - 1n).toString() });
    expect(String(xReply!.body.text)).toContain(`https://montramarkets.xyz/token/${T.good}`);
    expect(String(xReply!.body.text)).toContain(`DexScreener: https://dexscreener.com/elysium/${POOL.good}`);

    // Secrets: the bot token only in the Telegram URL path; the X secrets never on the wire.
    for (const c of calls) {
      const wire = JSON.stringify(c.body) + JSON.stringify(c.headers);
      for (const s of secretsList) expect(wire).not.toContain(s);
    }

    expect(rows('signal', T.good)).toEqual([
      { channel: 'telegram', dry_run: 0, message_id: String(nextMessageId) },
      { channel: 'x', dry_run: 0, message_id: (nextTweetId - 1n).toString() },
      { channel: 'x_reply', dry_run: 0, message_id: nextTweetId.toString() },
    ]);

    // Again, and again after a restart: nothing is sent.
    calls = [];
    expect(await publish('signal', T.good, { token: T.good })).toMatchObject({ posted: false, reason: 'duplicate' });
    vi.resetModules();
    const fresh = await import('../../src/posting/index.js');
    expect(await fresh.publish('signal', T.good, { token: T.good })).toMatchObject({ posted: false, reason: 'duplicate' });
    expect(calls).toHaveLength(0);
  });

  it('a call whose optional extra chat fails is still recorded, so the call gate holds without that chat', async () => {
    (config as { xEnabled: boolean }).xEnabled = false;
    tgFail = { code: 400, description: 'Bad Request: chat not found' };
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
    const r = await publish('call', T.good, call);
    expect(r.posted).toBe(true);
    expect(r.reason).toContain('chat not found');
    expect(r.reason).not.toContain(fake.tg);
    expect(rows('call', T.good)).toEqual([{ channel: 'telegram', dry_run: 0, message_id: null }]);

    tgFail = null;
    expect(await publish('call', T.good, call)).toMatchObject({ posted: false, reason: 'duplicate' });
  });

  it('alerts go to the owner chat, never the channel, and never to X', async () => {
    const r = await publish('alert', 'kill-1', { level: 'error', message: 'KILL tripped by the drawdown stop' });
    expect(r.posted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.chat_id).toBe('424242');
  });

  it('an X rate limit does not stop Telegram, and X waits for the reset', async () => {
    insertAll();
    xStatus = 429;
    const r = await publish('signal', T.good, { token: T.good });
    expect(r.posted).toBe(true);
    expect(r.reason).toContain('partly posted');
    const xCalls = calls.filter((c) => c.url.includes('api.x.com')).length;
    expect(xCalls).toBe(1);
    calls = [];
    const r2 = await publish('signal', T.unknown, { token: T.unknown });
    expect(r2.posted).toBe(true);
    expect(calls.filter((c) => c.url.includes('api.x.com'))).toHaveLength(0);
  });

  it('retries once after a short Telegram 429', async () => {
    let first = true;
    fetchMock.mockImplementationOnce(async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: {}, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      first = false;
      return new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 0', parameters: { retry_after: 0 } }), { status: 429 });
    });
    const r = await publish('alert', 'a-429', { level: 'info', message: 'hello' });
    expect(first).toBe(false);
    expect(r.posted).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
