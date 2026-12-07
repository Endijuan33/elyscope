/**
 * Live market caps for the public site: a read-only, in-memory cache in the
 * web process, refreshed in the background (about once a minute).
 *
 * - One refresh reads Montra's newest token cards (`sort=new`, 100 a page, up
 *   to `maxListPages` pages, a further page only while feed tokens are still
 *   missing), then reads single tokens (`getToken`, at most `concurrency` at a
 *   time) only for tokens in the feed: first the priority tokens (the ones the
 *   agent holds, bought or called) the list did not cover and whose value is
 *   older than half the stale limit, up to `priorityBudget` per refresh, held
 *   ones first; then, up to `detailBudget`, the other feed tokens the list did
 *   not cover, then, once per token, those whose project links (the X profile)
 *   are not stored yet.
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
import { safeXUrl } from '../posting/text.js';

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
  /**
   * 2: the agent holds it; 1: the agent bought or called it; 0 or absent: the launch feed.
   * Priority tokens are read first, with their own budget, so they never show unknown
   * because new launches used up the reads.
   */
  priority?: number;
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
  /** getToken calls per refresh at most for launch feed tokens. Default 20. */
  detailBudget?: number;
  /** getToken calls per refresh at most for priority tokens (held, bought or called), on top of detailBudget. Default 40. */
  priorityBudget?: number;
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
/** A project's X profile link, normalized to https://x.com/name (pure, in src/posting/text.ts). */
export { safeXUrl };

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
  private readonly priorityBudget: number;
  private readonly maxListPages: number;
  private readonly forgetAfterSec: number;

  constructor(private readonly opts: LiveMarketOptions) {
    this.clock = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.intervalMs = opts.intervalMs ?? 60_000;
    this.staleAfterSec = opts.staleAfterSec ?? 300;
    this.concurrency = Math.max(1, opts.concurrency ?? 4);
    this.detailBudget = Math.max(0, opts.detailBudget ?? 20);
    this.priorityBudget = Math.max(0, opts.priorityBudget ?? 40);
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
      const priority = typeof f?.priority === 'number' && Number.isFinite(f.priority) ? f.priority : 0;
      const cur = wanted.get(t);
      if (ADDRESS_RE.test(t) && (!cur || (cur.priority ?? 0) < priority)) wanted.set(t, { token: t, linksKnown: f.linksKnown === true, priority });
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

    // 2. Single reads. First the priority tokens the list missed whose value is getting old
    //    (held before bought or called, least recently read first), with their own budget;
    //    then the other feed tokens the list missed, then links once per token.
    const since = (t: string): number => this.entries.get(t)?.at ?? -1;
    const prio = (t: string): number => wanted.get(t)?.priority ?? 0;
    const due = this.clock() - Math.floor(this.staleAfterSec / 2);
    const priorityQueue = [...wanted.keys()]
      .filter((t) => prio(t) > 0 && !covered.has(t) && since(t) <= due)
      .sort((a, b) => prio(b) - prio(a) || since(a) - since(b))
      .slice(0, this.priorityBudget);
    const notCovered = [...wanted.keys()].filter((t) => prio(t) <= 0 && !covered.has(t)).sort((a, b) => since(a) - since(b));
    const needLinks = [...wanted.values()]
      .filter((f) => covered.has(f.token) && !f.linksKnown && (this.entries.get(f.token)?.detailAt ?? null) === null)
      .map((f) => f.token);
    const queue = [...priorityQueue, ...[...notCovered, ...needLinks].slice(0, this.detailBudget)];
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
