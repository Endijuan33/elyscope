/**
 * A polite JSON client for the free public APIs the Hyperliquid watcher reads
 * (GeckoTerminal, DexScreener, the Hyperliquid info API). Per host:
 * - a minimum gap between two requests (the free limits, with room to spare);
 * - after a 429 (or a 5xx) the host is left alone for Retry-After, or for a
 *   growing back-off (15 s doubling up to 10 min);
 * - a timeout on every request.
 * Never throws: every call comes back as { ok, status, body } or { ok: false, reason }.
 * Read-only: GET requests and the info API's POST (a read query, no keys, no signing).
 */
import { errMsg, logger } from '../log.js';

const log = logger('hl-http');

export interface HostRule {
  /** Minimum milliseconds between two requests to this host. */
  minGapMs: number;
  /** Back off after a 5xx too (default). The info API answers 500 for a token still being deployed: not a reason to stop. */
  backOff5xx?: boolean;
}

/**
 * GeckoTerminal's free API allows about 30 calls a minute, but it answers 429
 * well before that under bursts (seen 2026-12-07), so one call per 6.5 s.
 * DexScreener allows 60 (profiles) to 300 (pairs) a minute. The Hyperliquid
 * info API allows 1200 weight a minute per IP (most info calls weigh 2 to 20).
 */
export const HOSTS: Record<string, HostRule> = {
  'api.geckoterminal.com': { minGapMs: 6_500 },
  'api.dexscreener.com': { minGapMs: 1_200 },
  'api.hyperliquid.xyz': { minGapMs: 500, backOff5xx: false },
  // The public HyperEVM RPC: small eth_getLogs ranges only, rate limited under bursts.
  'rpc.hyperliquid.xyz': { minGapMs: 1_200 },
};
const DEFAULT_RULE: HostRule = { minGapMs: 2_000 };
export const TIMEOUT_MS = 15_000;
const BACKOFF_FIRST_MS = 15_000;
const BACKOFF_MAX_MS = 600_000;
const MAX_BODY_BYTES = 4_000_000;

export type HttpResult<T = unknown> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number | null; reason: string; rateLimited: boolean };

interface HostState {
  nextAt: number;
  blockedUntil: number;
  failures: number;
}

const state = new Map<string, HostState>();
let sleeper: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
let clock: () => number = Date.now;

/** Tests only: no real waiting, a fake clock, a clean slate. */
export function setHttpTestHooks(h: { sleep?: (ms: number) => Promise<void>; now?: () => number } | null): void {
  state.clear();
  sleeper = h?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))));
  clock = h?.now ?? Date.now;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function st(host: string): HostState {
  let s = state.get(host);
  if (!s) {
    s = { nextAt: 0, blockedUntil: 0, failures: 0 };
    state.set(host, s);
  }
  return s;
}

/** True while a host is backing off after a 429 or server errors (callers skip optional calls). */
export function hostBlocked(url: string): boolean {
  return clock() < st(hostOf(url)).blockedUntil;
}

function retryAfterMs(h: Headers): number | null {
  const v = h.get('retry-after');
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.min(BACKOFF_MAX_MS, n * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.min(BACKOFF_MAX_MS, Math.max(0, at - clock())) : null;
}

function backOff(s: HostState, ms: number | null): number {
  s.failures += 1;
  const wait = ms ?? Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.min(s.failures - 1, 6));
  s.blockedUntil = clock() + wait;
  return wait;
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  /** JSON body for POST. */
  json?: unknown;
}

/** One JSON request, paced per host. Never throws. */
export async function getJson<T = unknown>(url: string, opts: RequestOptions = {}): Promise<HttpResult<T>> {
  const host = hostOf(url);
  if (!host) return { ok: false, status: null, reason: 'bad url', rateLimited: false };
  const rule = HOSTS[host] ?? DEFAULT_RULE;
  const s = st(host);
  if (clock() < s.blockedUntil) {
    return { ok: false, status: null, reason: `${host} backing off for ${Math.ceil((s.blockedUntil - clock()) / 1000)} s`, rateLimited: true };
  }
  const wait = s.nextAt - clock();
  s.nextAt = Math.max(clock(), s.nextAt) + rule.minGapMs;
  if (wait > 0) await sleeper(wait);

  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'elyscope-signals/0.1',
        ...(opts.json !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const ms = backOff(s, null);
    log.warn('request failed', { host, error: errMsg(e), backOffMs: ms });
    return { ok: false, status: null, reason: `network: ${errMsg(e)}`, rateLimited: false };
  }
  if (res.status === 429) {
    const ms = backOff(s, retryAfterMs(res.headers));
    log.warn('rate limited', { host, backOffMs: ms });
    return { ok: false, status: 429, reason: 'rate limited (429)', rateLimited: true };
  }
  if (res.status >= 500 && rule.backOff5xx === false) return { ok: false, status: res.status, reason: `HTTP ${res.status}`, rateLimited: false };
  if (res.status >= 500) {
    const ms = backOff(s, retryAfterMs(res.headers));
    log.warn('server error', { host, status: res.status, backOffMs: ms });
    return { ok: false, status: res.status, reason: `HTTP ${res.status}`, rateLimited: false };
  }
  if (!res.ok) return { ok: false, status: res.status, reason: `HTTP ${res.status}`, rateLimited: false };
  try {
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) return { ok: false, status: res.status, reason: 'response too large', rateLimited: false };
    s.failures = 0;
    return { ok: true, status: res.status, body: JSON.parse(text) as T };
  } catch (e) {
    return { ok: false, status: res.status, reason: `bad JSON: ${errMsg(e)}`, rateLimited: false };
  }
}
