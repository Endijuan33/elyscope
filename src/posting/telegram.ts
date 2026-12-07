/**
 * Telegram Bot API over fetch. The bot token is a secret: it only ever
 * appears inside the request URL built here, never in a log line or an error
 * message (errors carry Telegram's own description, passed through redact()).
 */
import { config, secrets } from '../config.js';
import { redact } from '../log.js';

const API = 'https://api.telegram.org';

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAfterSec: number | null = null,
  ) {
    super(redact(message));
    this.name = 'TelegramError';
  }
}

export interface TgUser {
  id: number;
  is_bot?: boolean;
  username?: string;
}

export interface TgChat {
  id: number;
  type: string;
}

export interface TgMessage {
  message_id: number;
  date: number;
  text?: string;
  from?: TgUser;
  chat: TgChat;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  [other: string]: unknown;
}

export function botConfigured(): boolean {
  return typeof secrets.telegramBotToken === 'string' && secrets.telegramBotToken.length > 0;
}

/** Bot configured AND the optional extra channel (TELEGRAM_CHAT_ID) to post to. */
export function channelConfigured(): boolean {
  return botConfigured() && !!config.telegram.chatId;
}

async function call<T>(method: string, body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  const token = secrets.telegramBotToken;
  if (!token) throw new TelegramError('telegram bot token is not set', null);
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
  } catch (err) {
    // Network errors from fetch never include the URL, but redact anyway.
    const msg = err instanceof Error ? err.message : String(err);
    throw new TelegramError(`telegram ${method} request failed: ${msg}`, null);
  }
  type Reply = { ok?: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } };
  let j: Reply | null;
  try {
    j = (await res.json()) as Reply;
  } catch {
    j = null;
  }
  if (!res.ok || !j?.ok) {
    const desc = typeof j?.description === 'string' ? j.description.slice(0, 300) : `http ${res.status}`;
    const retry = typeof j?.parameters?.retry_after === 'number' ? j.parameters.retry_after : null;
    throw new TelegramError(`telegram ${method} failed: ${desc}`, j?.error_code ?? res.status, retry);
  }
  return j.result as T;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One inline keyboard URL button. */
export interface InlineButton {
  text: string;
  url: string;
}

/** Telegram reply_markup with URL buttons only: rows of buttons, top to bottom. */
export interface InlineKeyboard {
  inline_keyboard: InlineButton[][];
}

/**
 * A reply_markup that is safe to send: https URL buttons with a short label,
 * empty rows dropped. Null when nothing is left (the message goes without buttons).
 */
export function cleanKeyboard(m: unknown): InlineKeyboard | null {
  const rows = m && typeof m === 'object' ? (m as { inline_keyboard?: unknown }).inline_keyboard : null;
  if (!Array.isArray(rows)) return null;
  const out: InlineButton[][] = [];
  for (const row of rows.slice(0, 8)) {
    if (!Array.isArray(row)) continue;
    const r = row
      .filter(
        (b): b is InlineButton =>
          !!b &&
          typeof b === 'object' &&
          typeof (b as InlineButton).text === 'string' &&
          (b as InlineButton).text.trim().length > 0 &&
          (b as InlineButton).text.length <= 64 &&
          typeof (b as InlineButton).url === 'string' &&
          /^https:\/\/[^\s"<>]+$/.test((b as InlineButton).url) &&
          (b as InlineButton).url.length <= 512,
      )
      .slice(0, 4)
      .map((b) => ({ text: b.text, url: b.url }));
    if (r.length) out.push(r);
  }
  return out.length ? { inline_keyboard: out } : null;
}

/**
 * Sends one HTML message, with link previews off and, when given, URL buttons
 * under it (reply_markup). Retries once after a short 429 wait, unless
 * `retry429` is false (the broadcaster honours retry_after itself). Returns the message id.
 */
export async function sendMessage(
  chatId: string,
  html: string,
  opts: { retry429?: boolean; replyMarkup?: InlineKeyboard | null } = {},
): Promise<{ messageId: string }> {
  const retry429 = opts.retry429 ?? true;
  const markup = cleanKeyboard(opts.replyMarkup);
  const body: Record<string, unknown> = {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  };
  if (markup) body.reply_markup = markup;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await call<{ message_id: number }>('sendMessage', body, 15_000);
      return { messageId: String(r.message_id) };
    } catch (err) {
      if (retry429 && err instanceof TelegramError && err.status === 429 && attempt === 0 && (err.retryAfterSec ?? 99) <= 10) {
        await sleep(((err.retryAfterSec ?? 1) + 0.5) * 1000);
        continue;
      }
      throw err;
    }
  }
}

/** Long polling. `timeoutSec` is Telegram's wait; the HTTP timeout is a bit longer. */
export async function getUpdates(offset: number | null, timeoutSec: number, signal?: AbortSignal): Promise<TgUpdate[]> {
  const body: Record<string, unknown> = { timeout: timeoutSec, allowed_updates: ['message'] };
  if (offset !== null) body.offset = offset;
  return call<TgUpdate[]>('getUpdates', body, (timeoutSec + 15) * 1000, signal);
}

export async function getMe(): Promise<{ id: number; username?: string }> {
  return call<{ id: number; username?: string }>('getMe', {}, 15_000);
}
