/**
 * sendMessage with URL buttons: reply_markup goes on the wire next to the
 * HTML, previews stay off, and only safe https buttons are ever sent.
 * Fetch is mocked and the bot token is fake: nothing leaves the machine.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ tg: '999888777:FAKE_telegram_markup_test_token' }));

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { ...actual, secrets: { ...actual.secrets, telegramBotToken: fake.tg } };
});

import { cleanKeyboard, sendMessage, type InlineKeyboard } from '../../src/posting/telegram.js';

let bodies: Array<Record<string, unknown>> = [];
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  if (!String(input).startsWith(`https://api.telegram.org/bot${fake.tg}/sendMessage`)) throw new Error('unexpected request');
  bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
  return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200, headers: { 'content-type': 'application/json' } });
});
vi.stubGlobal('fetch', fetchMock);

afterAll(() => vi.unstubAllGlobals());

const keyboard: InlineKeyboard = {
  inline_keyboard: [
    [
      { text: 'DexScreener', url: `https://dexscreener.com/elysium/0x${'ab'.repeat(32)}` },
      { text: 'Montra', url: 'https://montramarkets.xyz/token/0xc06a7fab96d47e607d161fad0ceea685d23dba75' },
    ],
    [{ text: 'Elyscope live terminal', url: 'https://elyscope.fun/terminal' }],
  ],
};

describe('sendMessage', () => {
  beforeEach(() => {
    bodies = [];
  });

  it('sends reply_markup with the HTML, link previews off', async () => {
    const r = await sendMessage('123', '<b>Call</b>', { replyMarkup: keyboard });
    expect(r).toEqual({ messageId: '42' });
    expect(bodies).toEqual([
      { chat_id: '123', text: '<b>Call</b>', parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: keyboard },
    ]);
  });

  it('no buttons: no reply_markup key at all', async () => {
    await sendMessage('123', 'plain');
    await sendMessage('123', 'plain', { replyMarkup: null });
    await sendMessage('123', 'plain', { replyMarkup: { inline_keyboard: [[], []] } });
    for (const b of bodies) {
      expect(b).not.toHaveProperty('reply_markup');
      expect(b.link_preview_options).toEqual({ is_disabled: true });
    }
  });

  it('drops unsafe buttons before sending', async () => {
    const unsafe = {
      inline_keyboard: [
        [
          { text: 'ok', url: 'https://elyscope.fun/terminal' },
          { text: 'js', url: 'javascript:alert(1)' },
          { text: 'http', url: 'http://example.com' },
          { text: '', url: 'https://example.com' },
          { text: 'quote', url: 'https://example.com/"><b>' },
        ],
        'not a row',
        [{ text: 'x'.repeat(65), url: 'https://example.com' }],
      ],
    } as unknown as InlineKeyboard;
    await sendMessage('123', 'm', { replyMarkup: unsafe });
    expect(bodies[0]!.reply_markup).toEqual({ inline_keyboard: [[{ text: 'ok', url: 'https://elyscope.fun/terminal' }]] });
    expect(cleanKeyboard(null)).toBeNull();
    expect(cleanKeyboard({ inline_keyboard: 'x' })).toBeNull();
  });
});
