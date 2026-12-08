/**
 * GitHub REST client for the builder check (read-only, public repos).
 *
 * - The token is secrets.githubToken (GITHUB_TOKEN in .env). It is sent only
 *   in the Authorization header to api.github.com and never logged.
 * - Every answer is cached in github_cache (keyed by path). Within the fresh
 *   window a cached answer is reused with no request at all; after it, the
 *   request carries If-None-Match and a 304 reuses the cached body (304s do
 *   not count against the rate limit).
 * - X-RateLimit-Remaining below 50 pauses every further request until the
 *   reset time; callers get a retryable 'rate_limited' error meanwhile.
 * - No token: nothing is requested ('no_token').
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { secrets } from '../config.js';
import { db, now } from '../db.js';
import { errMsg } from '../log.js';

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_LIMITS = { freshSec: 6 * 3600, minRemaining: 50, timeoutMs: 15_000 } as const;

export type GithubErrorKind = 'no_token' | 'rate_limited' | 'http' | 'network';

export class GithubError extends Error {
  constructor(
    message: string,
    readonly kind: GithubErrorKind,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GithubError';
  }
}

export interface GhResult<T> {
  status: number;
  /** Parsed (and trimmed) JSON body; null for an empty or non-JSON answer. */
  body: T | null;
  cache: 'fresh' | 'revalidated' | 'miss';
}

/** Statuses that describe the resource and are worth caching (404 missing, 409 empty repo, 204 no content). */
const CACHEABLE = new Set([200, 204, 404, 409, 410, 451]);

let tokenOverride: string | null | undefined;
let pausedUntilMs = 0;
let lastRemaining: number | null = null;
let requestCount = 0;

export function githubToken(): string | null {
  if (tokenOverride !== undefined) return tokenOverride;
  return secrets.githubToken ?? null;
}

/** Tests only: pin the token (null = none, undefined = back to secrets). */
export function setGithubTokenForTest(t: string | null | undefined): void {
  tokenOverride = t;
}

/** Tests only: forget the rate-limit pause and the request counter. */
export function resetGithubStateForTest(): void {
  pausedUntilMs = 0;
  lastRemaining = null;
  requestCount = 0;
}

export function githubState(): { pausedUntilMs: number; lastRemaining: number | null; requests: number } {
  return { pausedUntilMs, lastRemaining, requests: requestCount };
}

interface CacheRow {
  etag: string | null;
  status: number;
  body: string | null;
  fetched_at: number;
}

function readCache(path: string): CacheRow | undefined {
  return db().prepare('select etag, status, body, fetched_at from github_cache where url = ?').get(path) as CacheRow | undefined;
}

function writeCache(path: string, etag: string | null, status: number, body: string | null): void {
  db()
    .prepare(
      `insert into github_cache (url, etag, status, body, fetched_at) values (?, ?, ?, ?, ?)
       on conflict(url) do update set etag = excluded.etag, status = excluded.status, body = excluded.body, fetched_at = excluded.fetched_at`,
    )
    .run(path, etag, status, body, now());
}

function parse<T>(body: string | null): T | null {
  if (body === null || body === '') return null;
  try {
    return JSON.parse(body) as T;
  } catch {
    return null;
  }
}

function noteRateLimit(res: Response): void {
  const remaining = Number(res.headers.get('x-ratelimit-remaining'));
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (!Number.isFinite(remaining) || res.headers.get('x-ratelimit-remaining') === null) return;
  lastRemaining = remaining;
  if (remaining < GITHUB_LIMITS.minRemaining) {
    pausedUntilMs = Number.isFinite(reset) && reset > 0 ? reset * 1000 : Date.now() + 15 * 60_000;
  }
}

/** A shorter fresh window for every ghGet inside withGithubFreshness (seconds). */
const freshScope = new AsyncLocalStorage<number>();

/**
 * Runs fn with cached answers older than freshSec revalidated instead of reused.
 * The late-confirmation re-checks (src/builder/confirm.ts) use it: a README that
 * now names the token must be seen within minutes, not after the 6 h cache. A
 * revalidation sends If-None-Match, and a 304 does not count against the rate limit.
 */
export function withGithubFreshness<T>(freshSec: number, fn: () => Promise<T>): Promise<T> {
  return freshScope.run(Math.max(0, freshSec), fn);
}

/**
 * GET a GitHub API path (e.g. "/repos/o/r"). `trim` keeps only what the check
 * uses before the body is cached (it gets the response headers too, for Link).
 */
export async function ghGet<T>(
  path: string,
  opts: { trim?: (body: unknown, headers: Headers) => unknown; freshSec?: number } = {},
): Promise<GhResult<T>> {
  const cached = readCache(path);
  const scoped = freshScope.getStore();
  const freshSec = Math.min(opts.freshSec ?? GITHUB_LIMITS.freshSec, scoped ?? Number.POSITIVE_INFINITY);
  if (cached && now() - cached.fetched_at < freshSec) {
    return { status: cached.status, body: parse<T>(cached.body), cache: 'fresh' };
  }
  const token = githubToken();
  if (!token) throw new GithubError('github skipped: no token', 'no_token', false);
  if (Date.now() < pausedUntilMs) {
    throw new GithubError(
      `github rate limit low (${lastRemaining ?? '?'} left), paused until ${new Date(pausedUntilMs).toISOString()}`,
      'rate_limited',
      true,
    );
  }

  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'elyscope-builder-check',
    authorization: `Bearer ${token}`,
  };
  if (cached?.etag) headers['if-none-match'] = cached.etag;

  let res: Response;
  try {
    requestCount += 1;
    res = await fetch(`${GITHUB_API}${path}`, { headers, signal: AbortSignal.timeout(GITHUB_LIMITS.timeoutMs) });
  } catch (e) {
    throw new GithubError(`github request failed: ${errMsg(e)}`, 'network', true);
  }
  noteRateLimit(res);

  if (res.status === 304 && cached) {
    db().prepare('update github_cache set fetched_at = ? where url = ?').run(now(), path);
    return { status: cached.status, body: parse<T>(cached.body), cache: 'revalidated' };
  }
  if (res.status === 403 || res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after'));
    if (lastRemaining === 0 || res.status === 429 || Number.isFinite(retryAfter)) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      pausedUntilMs = Math.max(
        pausedUntilMs,
        Number.isFinite(retryAfter) && retryAfter > 0 ? Date.now() + retryAfter * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : Date.now() + 60_000,
      );
      throw new GithubError(`github rate limited (HTTP ${res.status})`, 'rate_limited', true, res.status);
    }
    throw new GithubError(`github refused (HTTP ${res.status})`, 'http', false, res.status);
  }
  if (!CACHEABLE.has(res.status)) {
    throw new GithubError(`github answered HTTP ${res.status}`, 'http', res.status >= 500, res.status);
  }

  const text = res.status === 204 ? '' : await res.text();
  let stored: string | null = text === '' ? null : text;
  if (stored !== null && res.status === 200 && opts.trim) {
    const json = parse<unknown>(stored);
    stored = json === null ? null : JSON.stringify(opts.trim(json, res.headers));
  }
  writeCache(path, res.headers.get('etag'), res.status, stored);
  return { status: res.status, body: parse<T>(stored), cache: 'miss' };
}
