/**
 * X (Twitter) API v2 POST /2/tweets with OAuth 1.0a user context, signed with
 * HMAC-SHA1 from node:crypto. The four X secrets stay in this file: they are
 * used to sign and never logged (errors go through redact()).
 *
 * The JSON body is not part of the OAuth signature base string (only form
 * bodies are), so the signature covers the oauth_* parameters alone.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { secrets } from '../config.js';
import { redact } from '../log.js';

export const X_TWEETS_URL = 'https://api.x.com/2/tweets';

export interface XCredentials {
  apiKey: string;
  apiSecret: string;
  accessToken: string;
  accessSecret: string;
}

export class XError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** Unix seconds when the rate limit resets, from x-rate-limit-reset. */
    readonly resetAt: number | null = null,
  ) {
    super(redact(message));
    this.name = 'XError';
  }
}

/** RFC 3986 percent-encoding, as OAuth 1.0a requires. */
export function percentEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** OAuth 1.0a HMAC-SHA1 signature over method, base URL and every parameter. */
export function oauthSignature(
  method: string,
  baseUrl: string,
  params: Record<string, string>,
  consumerSecret: string,
  tokenSecret: string,
): string {
  const pairs = Object.entries(params)
    .map(([k, v]) => [percentEncode(k), percentEncode(v)] as const)
    .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const base = `${method.toUpperCase()}&${percentEncode(baseUrl)}&${percentEncode(pairs)}`;
  const key = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  return createHmac('sha1', key).update(base).digest('base64');
}

/** The Authorization header value for one request. `params` = query or form parameters, if any. */
export function oauthHeader(
  method: string,
  baseUrl: string,
  creds: XCredentials,
  opts: { nonce?: string; timestamp?: number; params?: Record<string, string> } = {},
): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: opts.nonce ?? randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(opts.timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: '1.0',
  };
  const signature = oauthSignature(method, baseUrl, { ...(opts.params ?? {}), ...oauth }, creds.apiSecret, creds.accessSecret);
  const all: Record<string, string> = { ...oauth, oauth_signature: signature };
  return `OAuth ${Object.keys(all)
    .sort()
    .map((k) => `${percentEncode(k)}="${percentEncode(all[k]!)}"`)
    .join(', ')}`;
}

export function xCredentials(): XCredentials | null {
  const { apiKey, apiSecret, accessToken, accessSecret } = secrets.x;
  if (!apiKey || !apiSecret || !accessToken || !accessSecret) return null;
  return { apiKey, apiSecret, accessToken, accessSecret };
}

/** Posts one tweet (a reply when replyToId is set). Returns its id. */
export async function postTweet(text: string, replyToId?: string): Promise<{ id: string }> {
  const creds = xCredentials();
  if (!creds) throw new XError('x credentials are not set', null);
  const body = replyToId ? { text, reply: { in_reply_to_tweet_id: replyToId } } : { text };
  let res: Response;
  try {
    res = await fetch(X_TWEETS_URL, {
      method: 'POST',
      headers: {
        authorization: oauthHeader('POST', X_TWEETS_URL, creds),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new XError(`x request failed: ${err instanceof Error ? err.message : String(err)}`, null);
  }
  type Reply = { data?: { id?: string }; title?: string; detail?: string; errors?: Array<{ message?: string }> };
  let j: Reply | null;
  try {
    j = (await res.json()) as Reply;
  } catch {
    j = null;
  }
  const id = j?.data?.id;
  if (!res.ok || typeof id !== 'string' || !/^\d+$/.test(id)) {
    const detail = (j?.detail ?? j?.title ?? j?.errors?.[0]?.message ?? `http ${res.status}`).toString().slice(0, 300);
    const reset = Number(res.headers.get('x-rate-limit-reset'));
    throw new XError(`x post failed (${res.status}): ${detail}`, res.status, Number.isFinite(reset) && reset > 0 ? reset : null);
  }
  return { id };
}

export const tweetUrl = (id: string): string => `https://x.com/i/web/status/${id}`;
