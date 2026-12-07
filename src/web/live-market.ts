/**
 * Live market caps for the public site: a read-only, in-memory cache in the
 * web process, refreshed in the background (about once a minute).
 *
 * - One refresh reads Montra's newest token cards (`sort=new`, 100 a page, up
 *   to `maxListPages` pages, a further page only while feed tokens are still
 *   missing), then reads single tokens (`getToken`, at most `concurrency` at a
 *   time and `detailBudget` per refresh) only for tokens in the launch feed:
 *   first those the list did not cover, then, once per token, those whose
 *   project links (the X profile) are not stored yet.
 * - A request never waits on the API: readers only look at the cache. A value
 *   older than `staleAfterSec` is not served (the site shows "unknown").
 * - Errors and timeouts are logged and skipped; nothing here throws into the
 *   server, and nothing is written to the database.
 * - The peak is the highest market cap this cache saw since the process
 *   started: it is not a history and resets on a restart.
 *
 * Pure apart from the injected API and feed: no config, no secrets.
 */
import { errMsg, logger } from '../log.js';
import type { ApiToken } from '../montra/api.js';

const log = logger('live-market');

type Address = `0x${string}`;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

export interface LiveMarketApi {
  listTokens(opts: { sort: 'new'; limit: number; page: number }): Promise<ApiToken[] | null>;
  getToken(token: Address): Promise<ApiToken | null>;
}

/** One token of the launch feed, and whether its project links (X) are already stored. */
export interface FeedToken {
  token: string;
  linksKnown: boolean;
}

export interface LiveMarketOptions {
  api: LiveMarketApi;
  /** The tokens the launch feed shows (the latest 100 scanned launches). */
  feed: () => FeedToken[];
  /** Time between refreshes. Default 60 s. */
  intervalMs?: number;
  /** A value older than this is not served. Default 300 s. */
  staleAfterSec?: number;
  /** getToken calls at the same time. Default 4. */
  concurrency?: number;
  /** getToken calls per refresh at most. Default 20. */
  detailBudget?: number;
  /** List pages per refresh at most. Default 3. */
  maxListPages?: number;
  /** Entries not updated for this long, and not in the feed, are dropped. Default 3600 s. */
  forgetAfterSec?: number;
  /** Clock in unix seconds (tests). */
  nowSec?: () => number;
}

export interface LiveQuote {
  /** Market cap in USD as Montra reported it. */
  marketCapUsd: number;
  /** Unix seconds when the cache read it. */
  at: number;
}

export interface RefreshStats {
  listCalls: number;
  detailCalls: number;
  updated: number;
  failed: number;
}

interface Entry {
  usd: number | null;
  at: number | null;
  peakUsd: number | null;
  xUrl: string | null;
  /** When a detail read (with the project links) last succeeded, or null. */
  detailAt: number | null;
  touchedAt: number;
}

const LIST_LIMIT = 100;
const MAX_ENTRIES = 5_000;
const X_RESERVED = new Set([
  'i', 'intent', 'home', 'search', 'hashtag', 'share', 'explore', 'settings', 'messages', 'notifications', 'compose', 'login', 'signup', 'tos', 'privacy',
]);
const X_HOSTS = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);

/**
 * A project's X profile link: only a well-formed https link to x.com or
 * twitter.com naming one profile ("https://x.com/name", a query or a trailing
 * slash is fine), normalized to https://x.com/name. Anything else is null.
 */
export function safeXUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 200 || !/^https:\/\//i.test(s)) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (!X_HOSTS.has(u.hostname.toLowerCase())) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length !== 1) return null;
  const handle = parts[0]!;
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle) || X_RESERVED.has(handle.toLowerCase())) return null;
  return `https://x.com/${handle}`;
}

/**
 * Current market cap over the market cap at scan time, to 4 significant
 * digits. Null when either is not a positive finite number.
 */
export function marketMultiple(nowUsd: unknown, atScanUsd: unknown): number | null {
  if (typeof nowUsd !== 'number' || typeof atScanUsd !== 'number') return null;
  if (!Number.isFinite(nowUsd) || !Number.isFinite(atScanUsd) || nowUsd <= 0 || atScanUsd <= 0) return null;
  const m = nowUsd / atScanUsd;
  return Number.isFinite(m) ? Number(m.toPrecision(4)) : null;
}

const usdOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export class LiveMarket {
  private readonly entries = new Map<string, Entry>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<RefreshStats> | null = null;
  private readonly clock: () => number;
  readonly startedAt: number;
  /** When the last refresh finished, or null before the first. */
  refreshedAt: number | null = null;
  readonly intervalMs: number;
  readonly staleAfterSec: number;
  private readonly concurrency: number;
  private readonly detailBudget: number;
  private readonly maxListPages: number;
  private readonly forgetAfterSec: number;

  constructor(private readonly opts: LiveMarketOptions) {
    this.clock = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.intervalMs = opts.intervalMs ?? 60_000;
    this.staleAfterSec = opts.staleAfterSec ?? 300;
    this.concurrency = Math.max(1, opts.concurrency ?? 4);
    this.detailBudget = Math.max(0, opts.detailBudget ?? 20);
    this.maxListPages = Math.max(1, opts.maxListPages ?? 3);
    this.forgetAfterSec = opts.forgetAfterSec ?? 3600;
    this.startedAt = this.clock();
  }

  /** The current market cap when a fresh one is known, else null. */
  quote(token: string): LiveQuote | null {
    const e = this.entries.get(token.toLowerCase());
    if (!e || e.usd === null || e.at === null) return null;
    if (this.clock() - e.at > this.staleAfterSec) return null;
    return { marketCapUsd: e.usd, at: e.at };
  }

  /** The highest market cap seen since the process started, or null. */
  peak(token: string): number | null {
    return this.entries.get(token.toLowerCase())?.peakUsd ?? null;
  }

  /** The project's X profile from the Montra card, or null. */
  xUrl(token: string): string | null {
    return this.entries.get(token.toLowerCase())?.xUrl ?? null;
  }

  get size(): number {
    return this.entries.size;
  }

  start(): void {
    if (this.timer) return;
    const tick = (): void => {
      void this.refresh().catch((err) => log.warn('live market refresh failed', { error: errMsg(err) }));
    };
    tick();
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One refresh. A call while one is running joins it. Never throws. */
  refresh(): Promise<RefreshStats> {
    if (this.running) return this.running;
    const p = this.refreshOnce().finally(() => {
      this.running = null;
    });
    this.running = p;
    return p;
  }

  private record(card: ApiToken, at: number, detail: boolean): boolean {
    const token = String(card.address).toLowerCase();
    if (!ADDRESS_RE.test(token)) return false;
    const e = this.entries.get(token) ?? { usd: null, at: null, peakUsd: null, xUrl: null, detailAt: null, touchedAt: at };
    const usd = usdOf(card.marketCapUsd);
    if (usd !== null) {
      e.usd = usd;
      e.at = at;
      e.peakUsd = e.peakUsd === null ? usd : Math.max(e.peakUsd, usd);
    }
    if (detail) {
      e.detailAt = at;
      e.xUrl = safeXUrl(card.links?.twitter);
    } else if (!e.xUrl) {
      e.xUrl = safeXUrl(card.links?.twitter);
    }
    e.touchedAt = at;
    this.entries.set(token, e);
    return usd !== null;
  }

  private async refreshOnce(): Promise<RefreshStats> {
    const stats: RefreshStats = { listCalls: 0, detailCalls: 0, updated: 0, failed: 0 };
    let feed: FeedToken[];
    try {
      feed = this.opts.feed();
    } catch (err) {
      log.warn('live market: the feed could not be read', { error: errMsg(err) });
      return stats;
    }
    const wanted = new Map<string, FeedToken>();
    for (const f of feed) {
      const t = typeof f?.token === 'string' ? f.token.toLowerCase() : '';
      if (ADDRESS_RE.test(t) && !wanted.has(t)) wanted.set(t, { token: t, linksKnown: f.linksKnown === true });
    }

    // 1. Newest cards, a further page only while feed tokens are still missing.
    const covered = new Set<string>();
    for (let page = 1; page <= this.maxListPages; page++) {
      let cards: ApiToken[] | null = null;
      stats.listCalls += 1;
      try {
        cards = await this.opts.api.listTokens({ sort: 'new', limit: LIST_LIMIT, page });
      } catch (err) {
        log.debug('live market: list failed', { page, error: errMsg(err) });
        cards = null;
      }
      if (!cards) {
        stats.failed += 1;
        break;
      }
      const at = this.clock();
      let hits = 0;
      for (const c of cards) {
        if (this.record(c, at, false)) stats.updated += 1;
        const t = String(c.address).toLowerCase();
        if (wanted.has(t) && !covered.has(t)) {
          covered.add(t);
          hits += 1;
        }
      }
      const missing = [...wanted.keys()].some((t) => !covered.has(t));
      if (!missing || cards.length < LIST_LIMIT || (page > 1 && hits === 0)) break;
    }

    // 2. Single reads: feed tokens the list missed (least recently read first), then links once per token.
    const since = (t: string): number => this.entries.get(t)?.at ?? -1;
    const notCovered = [...wanted.keys()].filter((t) => !covered.has(t)).sort((a, b) => since(a) - since(b));
    const needLinks = [...wanted.values()]
      .filter((f) => covered.has(f.token) && !f.linksKnown && (this.entries.get(f.token)?.detailAt ?? null) === null)
      .map((f) => f.token);
    const queue = [...notCovered, ...needLinks].slice(0, this.detailBudget);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        const token = queue[next++]!;
        stats.detailCalls += 1;
        let card: ApiToken | null = null;
        try {
          card = await this.opts.api.getToken(token as Address);
        } catch (err) {
          log.debug('live market: token read failed', { token, error: errMsg(err) });
          card = null;
        }
        if (!card || String(card.address).toLowerCase() !== token) {
          stats.failed += 1;
          continue;
        }
        if (this.record(card, this.clock(), true)) stats.updated += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, () => worker()));

    this.prune(wanted);
    this.refreshedAt = this.clock();
    if (stats.failed) log.debug('live market refreshed with failures', { ...stats });
    return stats;
  }

  private prune(keep: Map<string, FeedToken>): void {
    const t = this.clock();
    for (const [k, e] of this.entries) {
      if (!keep.has(k) && t - e.touchedAt > this.forgetAfterSec) this.entries.delete(k);
    }
    if (this.entries.size > MAX_ENTRIES) {
      const old = [...this.entries].filter(([k]) => !keep.has(k)).sort((a, b) => a[1].touchedAt - b[1].touchedAt);
      for (const [k] of old.slice(0, this.entries.size - MAX_ENTRIES)) this.entries.delete(k);
    }
  }
}

// ---------------------------------------------------------------------------
// the one cache of the web process (null in every other process and in tests)

let current: LiveMarket | null = null;

export function setLiveMarket(m: LiveMarket | null): void {
  current = m;
}

export function liveMarket(): LiveMarket | null {
  return current;
}
