/**
 * Read-only data for the public terminal: every JSON endpoint is built here
 * from the database, the chain and the Montra API, nothing else.
 *
 * NEVER import `secrets`, the sender, or anything that reads .env. Every
 * number must be re-derivable (chain, Montra API or the journal); anything
 * that is not known is the string "unknown", never 0.
 */
import { formatUnits } from 'viem';
import { addressUrl, montraTokenUrl, txUrl } from '../chain.js';
import { config, type Address } from '../config.js';
import { db, now } from '../db.js';
import { capitalInWei, heldPositions, paperBalanceWei, sellValueWei, takenOutWei, walletBalanceWei } from '../ledger.js';
import { dexscreenerPoolUrl } from '../montra/dexscreener.js';
import { asVerdict, extractNumbers, parseReasons, scanPoolId, signalView, verdictLabel, type SignalRow } from '../posting/signal-view.js';
import { cleanText, defang, isAddress, isTxHash, num, safeGithubUrl, safeName, UNKNOWN } from '../posting/text.js';
import { hypeUsd } from '../price.js';
import { loadRisk } from '../risk.js';
import { isKilled, isPaused } from '../state.js';
import { liveMarket, marketMultiple, safeXUrl } from './live-market.js';
import { collapseJournal, EXIT_RULES_SINCE, plainNote, plainReason, type JournalEntry, type JournalRow } from './plain.js';
import { publicText } from './sanitize.js';

export { plainReason };

export type Unknown = typeof UNKNOWN;
export type Mode = 'live' | 'dry_run';
export type ModeFilter = Mode | 'all';

/** The trading mode the terminal shows: DRY_RUN as this web process read it at start. */
export const currentMode = (): Mode => (config.dryRun ? 'dry_run' : 'live');
const modeOf = (dryRun: number | boolean): Mode => (dryRun ? 'dry_run' : 'live');

const SCANNER_LIVE_SEC = 10 * 60;
const CHAIN_TIMEOUT_MS = 6_000;

// ---------------------------------------------------------------------------
// small helpers

const big = (v: unknown): bigint | null => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  return null;
};
/** Base units (18 decimals) to an exact decimal string, "unknown" when not known. */
const dec = (v: unknown): string | Unknown => {
  const b = big(v);
  return b === null ? UNKNOWN : formatUnits(b, 18);
};
const decOrNull = (v: unknown): string | null => {
  const b = big(v);
  return b === null ? null : formatUnits(b, 18);
};
const numOr = (v: unknown): number | Unknown => num(v) ?? UNKNOWN;

function sumUnits(values: unknown[]): bigint {
  let s = 0n;
  for (const v of values) s += big(v) ?? 0n;
  return s;
}

async function withTimeout<T>(p: Promise<T>, ms = CHAIN_TIMEOUT_MS): Promise<T | null> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<null>((r) => (t = setTimeout(() => r(null), ms)))]);
  } catch {
    return null;
  } finally {
    if (t) clearTimeout(t);
  }
}

function modeClause(mode: ModeFilter, column = 'dry_run'): { sql: string; params: number[] } {
  if (mode === 'all') return { sql: '1 = 1', params: [] };
  return { sql: `${column} = ?`, params: [mode === 'dry_run' ? 1 : 0] };
}

/** Telegram post link: only for a public channel set as @username. */
function telegramLink(messageId: string | null): string | null {
  const chat = config.telegram.chatId?.trim();
  if (!messageId || !/^\d+$/.test(messageId) || !chat || !/^@[A-Za-z0-9_]{4,32}$/.test(chat)) return null;
  return `https://t.me/${chat.slice(1)}/${messageId}`;
}
const xLink = (id: string | null): string | null => (id && /^\d+$/.test(id) ? `https://x.com/i/web/status/${id}` : null);

interface PostLinkRow {
  ref: string;
  channel: string;
  dry_run: number;
  message_id: string | null;
  created_at: number;
}

export interface PostLinks {
  at: number;
  mode: Mode;
  telegramUrl: string | null;
  xUrl: string | null;
}

/** First post of `kind` per ref (live preferred over dry-run prints). */
function postLinks(kind: 'signal' | 'call', refs: string[]): Map<string, PostLinks> {
  const out = new Map<string, PostLinks>();
  const unique = [...new Set(refs.map((r) => r.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare(
      `select ref, channel, dry_run, message_id, created_at from posts
       where kind = ? and channel in ('telegram', 'x') and ref in (select value from json_each(?))
       order by dry_run asc, created_at asc`,
    )
    .all(kind, JSON.stringify(unique)) as PostLinkRow[];
  for (const r of rows) {
    const cur = out.get(r.ref) ?? { at: r.created_at, mode: modeOf(r.dry_run), telegramUrl: null, xUrl: null };
    if (modeOf(r.dry_run) !== cur.mode) continue;
    if (r.channel === 'telegram' && !cur.telegramUrl && !r.dry_run) cur.telegramUrl = telegramLink(r.message_id);
    if (r.channel === 'x' && !cur.xUrl && !r.dry_run) cur.xUrl = xLink(r.message_id);
    cur.at = Math.min(cur.at, r.created_at);
    out.set(r.ref, cur);
  }
  return out;
}

/** DexScreener links per token, from the pool id each token's stored scan read on chain. No pool id, no link. */
function dexscreenerLinks(tokens: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare('select token, raw_json from signals where token in (select value from json_each(?))')
    .all(JSON.stringify(unique)) as Array<{ token: string; raw_json: string }>;
  for (const r of rows) {
    const url = dexscreenerPoolUrl(scanPoolId(r.raw_json));
    if (url) out.set(r.token.toLowerCase(), url);
  }
  return out;
}

/**
 * When each token launched, in unix seconds: the launch time Montra reported, else when the
 * watcher first saw it (the same reference time the scanner uses). Tokens with no launch row are left out.
 */
function launchTimes(tokens: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare('select token, coalesce(launched_at, first_seen_at) t from launches where token in (select value from json_each(?))')
    .all(JSON.stringify(unique)) as Array<{ token: string; t: number | null }>;
  for (const r of rows) if (typeof r.t === 'number' && r.t > 0) out.set(r.token.toLowerCase(), r.t);
  return out;
}

/**
 * The project's X profile per token from the Montra card the scanner stored
 * (launches.api_json links.twitter), only a valid x.com or twitter.com profile link.
 */
function storedXLinks(tokens: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare(
      `select token, case when json_valid(api_json) then json_extract(api_json, '$.links.twitter') end x
       from launches where token in (select value from json_each(?))`,
    )
    .all(JSON.stringify(unique)) as Array<{ token: string; x: unknown }>;
  for (const r of rows) {
    const url = safeXUrl(r.x);
    if (url) out.set(r.token.toLowerCase(), url);
  }
  return out;
}

/** The project's X profile: the live Montra card first, else the stored one. */
function xUrlOf(token: string, stored: Map<string, string>): string | null {
  return liveMarket()?.xUrl(token) ?? stored.get(token.toLowerCase()) ?? null;
}

/**
 * The tokens the launch feed shows (the latest 100 scans, newest first), for the
 * live market cache: each with whether the stored Montra card already has the
 * project links (a detail card, read with its metadata), so they are read once at most.
 */
export function liveFeedTokens(limit = 100) {
  const rows = db()
    .prepare(
      `select s.token token,
              case when json_valid(l.api_json)
                then json_type(l.api_json, '$.raw.metadataUri') is not null or json_extract(l.api_json, '$.links.twitter') is not null
                else 0 end known
       from (
         -- Open positions first, then every on-chain pass of the last 24 h, then the
         -- latest scans: the tokens whose current market cap matters most come first.
         select p.token token, 3000000000 + max(p.opened_at) scanned_at from positions p where p.status in ('open','parked') group by p.token
         union all
         select token, 2000000000 + scanned_at from signals where onchain_status = 'pass' and scanned_at >= strftime('%s', 'now') - 86400
         union all
         select token, scanned_at from (select token, scanned_at from signals order by scanned_at desc, token asc limit ?)
       ) s
       left join launches l on l.token = s.token
       order by s.scanned_at desc, s.token asc`,
    )
    .all(limit) as Array<{ token: string; known: number | null }>;
  const seen = new Set<string>();
  const out: Array<{ token: string; linksKnown: boolean }> = [];
  for (const r of rows) {
    const token = r.token.toLowerCase();
    if (seen.has(token)) continue;
    seen.add(token);
    out.push({ token, linksKnown: r.known === 1 });
  }
  return out.slice(0, limit);
}

/**
 * The lowest market cap in USD at the agent's calls, per token, in the mode the site shows.
 * A call carries no market cap, so it is worked out from the buy that followed the call
 * (the call always goes out first): the fill price, HYPE in over tokens out at the
 * stored HYPE/USD rate, times the token's supply less burned from the stored Montra
 * card (`marketCap` is "price times supply less burned" in the Montra API). A buy
 * without a fill, a USD rate or a stored supply gives no value: never guessed.
 */
export function callMarketCaps(tokens: string[], mode: Mode = currentMode()): Map<string, number> {
  const out = new Map<string, number>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const dryRun = mode === 'dry_run' ? 1 : 0;
  // The market cap everyone saw when the call went out: the spot entry market cap
  // the agent stored with the call (pool price x circulating supply). Calls made
  // before that was stored have no value here, so the caller falls back to the
  // scan's market cap. Never the agent's own fill price: that includes the pool
  // fee and price impact and is the trade's result, not the call.
  const rows = db()
    .prepare(
      `select lower(d.token) token, json_extract(d.data_json, '$.entryMcapUsd') mcap
       from decisions d
       where d.stage = 'post' and d.action = 'buy' and d.dry_run = ? and json_valid(d.data_json)
         and lower(d.token) in (select value from json_each(?))`,
    )
    .all(dryRun, JSON.stringify(unique)) as Array<{ token: string; mcap: unknown }>;
  for (const r of rows) {
    const mcap = num(r.mcap);
    if (mcap === null || !Number.isFinite(mcap) || mcap <= 0) continue;
    const cur = out.get(r.token);
    out.set(r.token, cur === undefined ? mcap : Math.min(cur, mcap));
  }
  return out;
}

export interface MarketNow {
  /** Market cap in USD now, from the live cache, or "unknown" when no fresh value is known. */
  marketCapNowUsd: number | Unknown;
  /** The lowest market cap at the agent's calls for this token, or "unknown" (no call, or not derivable). */
  callMarketCapUsd: number | Unknown;
  /** What the multiple is measured from: the lowest call, else the scan; "unknown" when neither is known. */
  multipleBase: 'call' | 'scan' | Unknown;
  /** Market cap now over the base (lowest call, else the scan), or "unknown". */
  multiple: number | Unknown;
  /** Unix seconds when the market cap now was read, or "unknown". */
  mcapNowAt: number | Unknown;
  /** The highest market cap the cache saw since the web process started, over the same base, or "unknown". */
  peakMultiple: number | Unknown;
}

/**
 * The current market cap and the multiple from the lowest call (from the scan when the
 * agent never called the token), from the live cache only: never blocks, never guesses.
 */
export function marketNow(token: string, atScanUsd: unknown, callUsd: number | null = null): MarketNow {
  const live = liveMarket();
  const q = live?.quote(token) ?? null;
  const peak = live?.peak(token) ?? null;
  const scan = num(atScanUsd);
  const base = callUsd !== null && callUsd > 0 ? callUsd : scan !== null && scan > 0 ? scan : null;
  return {
    marketCapNowUsd: q ? q.marketCapUsd : UNKNOWN,
    callMarketCapUsd: callUsd !== null && callUsd > 0 ? callUsd : UNKNOWN,
    multipleBase: base === null ? UNKNOWN : base === callUsd ? 'call' : 'scan',
    multiple: (q ? marketMultiple(q.marketCapUsd, base) : null) ?? UNKNOWN,
    mcapNowAt: q ? q.at : UNKNOWN,
    peakMultiple: marketMultiple(peak, base) ?? UNKNOWN,
  };
}

/** About the live market cache, for the pages: when it started and last refreshed. "unknown" in a process without one. */
function liveMarketInfo() {
  const live = liveMarket();
  if (!live) return UNKNOWN;
  return {
    since: live.startedAt,
    refreshedAt: live.refreshedAt ?? UNKNOWN,
    refreshSec: Math.round(live.intervalMs / 1000),
    staleAfterSec: live.staleAfterSec,
  };
}

export interface BuilderJson {
  verdict: string | null;
  label: string;
  score: number | Unknown;
  reasons: string[];
  githubUrl: string | null;
}

function builderJson(verdict: unknown, score: unknown, reasons: unknown, githubUrl: unknown): BuilderJson {
  const v = asVerdict(verdict);
  return {
    verdict: v,
    label: verdictLabel(v),
    score: numOr(score),
    reasons: parseReasons(reasons, 3, 140),
    githubUrl: safeGithubUrl(githubUrl),
  };
}

// ---------------------------------------------------------------------------
// scanner heartbeat (shared with the /status command)

/** Unix seconds of the latest scanner activity found in the database, or null. */
export function lastScanAt(): number | null {
  const d = db();
  const a = (d.prepare('select max(at) v from scan_runs').get() as { v: number | null }).v;
  const b = (d.prepare('select max(scanned_at) v from signals').get() as { v: number | null }).v;
  const c = (
    d
      .prepare(
        `select max(updated_at) v from kv where k like 'scan%' or k like 'watch%' or k like 'launch%' or k like '%last_block%' or k like '%cursor%'`,
      )
      .get() as { v: number | null }
  ).v;
  const all = [a, b, c].filter((x): x is number => typeof x === 'number' && x > 0);
  return all.length ? Math.max(...all) : null;
}

// ---------------------------------------------------------------------------
// /signals.json

/**
 * status 'signal': the owner rule for what the site shows as a signal (no GitHub link,
 * no signal): an on-chain pass whose builder check is stored, with a GitHub link and
 * no builder red flag. 'pass': every on-chain pass. 'all': every scanned launch.
 */
export type SignalsStatus = 'signal' | 'pass' | 'all';

export interface SignalsQuery {
  status: SignalsStatus;
  limit: number;
}

type SignalFacts = Pick<SignalRow, 'onchain_status' | 'builder_verdict' | 'github_url'>;

/** True when a stored scan counts as a signal on the site: pass, builder checked, GitHub link, no red flag. */
export function isSiteSignal(row: SignalFacts): boolean {
  const verdict = asVerdict(row.builder_verdict);
  return row.onchain_status === 'pass' && verdict !== null && verdict !== 'red_flag' && safeGithubUrl(row.github_url) !== null;
}

export interface SignalCounts {
  /** Every launch the scanner stored. */
  scanned: number;
  /** On-chain passes. */
  passed: number;
  /** Passes that are signals (see isSiteSignal). */
  signals: number;
  /** Passes whose builder check found no usable GitHub link. */
  noGithub: number;
  /** Passes with a builder red flag. */
  redFlag: number;
  /** Passes whose builder check is not stored yet. */
  pending: number;
  /** Refused on chain. */
  refused: number;
  /** Skipped on chain (too early, too few holders, not in the Montra API yet). */
  skipped: number;
}

/** How every stored scan splits up, so the site can show one count line instead of mixing them into the list. */
export function signalCounts(): SignalCounts {
  const d = db();
  const by = d.prepare('select onchain_status s, count(*) n from signals group by onchain_status').all() as Array<{ s: string; n: number }>;
  const scanned = by.reduce((a, r) => a + r.n, 0);
  const passed = by.find((r) => r.s === 'pass')?.n ?? 0;
  const refused = by.find((r) => r.s === 'refused')?.n ?? 0;
  const passes = d
    .prepare(`select onchain_status, builder_verdict, github_url from signals where onchain_status = 'pass'`)
    .all() as SignalFacts[];
  let signals = 0;
  let noGithub = 0;
  let redFlag = 0;
  let pending = 0;
  for (const r of passes) {
    const v = asVerdict(r.builder_verdict);
    if (v === 'red_flag') redFlag += 1;
    else if (v === null) pending += 1;
    else if (isSiteSignal(r)) signals += 1;
    else noGithub += 1;
  }
  return { scanned, passed, signals, noGithub, redFlag, pending, refused, skipped: scanned - passed - refused };
}

const STATUS_WHERE: Record<SignalsStatus, string> = {
  all: '',
  pass: "where s.onchain_status = 'pass'",
  signal: `where s.onchain_status = 'pass' and s.builder_verdict is not null and s.builder_verdict <> 'red_flag'
             and coalesce(s.github_url, '') <> ''`,
};

/**
 * The on-chain score a visitor may see: "unknown" when the checks did not run yet
 * (a skip with nothing verified, for example a launch Montra has not listed yet),
 * never a 0 that reads like a failed score.
 */
export function shownOnchainScore(status: string, score: number | null, firstReason: string | undefined): number | Unknown {
  if (score === null) return UNKNOWN;
  if (status === 'skip' && (score === 0 || /not in the montra api yet/i.test(firstReason ?? ''))) return UNKNOWN;
  return score;
}

export function signalsJson(q: SignalsQuery) {
  // Newest launch first: the launch time Montra reported, else when the watcher first saw
  // it, else the scan. Never the time of the latest re-scan, which moves old launches up.
  const rows = (
    db()
      .prepare(
        `select s.* from signals s left join launches l on l.token = s.token ${STATUS_WHERE[q.status]}
         order by coalesce(l.launched_at, l.first_seen_at, s.scanned_at) desc, s.token asc limit ?`,
      )
      .all(q.limit) as SignalRow[]
  ).filter((r) => q.status !== 'signal' || isSiteSignal(r));
  const posts = postLinks(
    'signal',
    rows.map((r) => r.token),
  );
  const launched = launchTimes(rows.map((r) => r.token));
  const xLinks = storedXLinks(rows.map((r) => r.token));
  const calls = callMarketCaps(rows.map((r) => r.token));
  const signals = rows.map((row) => {
    const v = signalView(row);
    const n = v.numbers;
    const isSignal = isSiteSignal(row);
    const m = marketNow(v.token, n.marketCapUsd, calls.get(v.token) ?? null);
    return {
      token: v.token,
      name: v.name,
      symbol: v.symbol,
      scannedAt: v.scannedAt,
      launchedAt: launched.get(v.token) ?? UNKNOWN,
      isSignal,
      /** The first failed check in plain words, empty for a signal or a pass with nothing against it. */
      why: isSignal || v.onchain.status === 'pass' ? '' : plainReason(v.onchain.reasons[0]),
      onchain: { status: v.onchain.status, score: shownOnchainScore(v.onchain.status, v.onchain.score, v.onchain.reasons[0]), reasons: v.onchain.reasons.slice(0, 5) },
      numbers: {
        holders: n.holders ?? UNKNOWN,
        top10Pct: n.top10Pct ?? UNKNOWN,
        creatorPct: n.creatorPct ?? UNKNOWN,
        liquidityUsd: n.liquidityUsd ?? UNKNOWN,
        liquidityHype: n.liquidityHype ?? UNKNOWN,
        marketCapUsd: n.marketCapUsd ?? UNKNOWN,
        marketCapNowUsd: m.marketCapNowUsd,
        callMarketCapUsd: m.callMarketCapUsd,
        multipleBase: m.multipleBase,
        multiple: m.multiple,
        mcapNowAt: m.mcapNowAt,
        peakMultiple: m.peakMultiple,
      },
      builder: {
        checked: v.builder.checked,
        verdict: v.builder.verdict,
        label: verdictLabel(v.builder.verdict),
        score: v.builder.score ?? UNKNOWN,
        reasons: v.builder.reasons.slice(0, 3),
        githubUrl: v.builder.githubUrl,
        checkedAt: v.builder.checkedAt ?? UNKNOWN,
      },
      montraUrl: montraTokenUrl(v.token),
      dexscreenerUrl: dexscreenerPoolUrl(v.poolId),
      /** The project's X profile (from its Montra card), not an Elyscope post. */
      xUrl: xUrlOf(v.token, xLinks),
      post: posts.get(v.token) ?? null,
    };
  });
  return { generatedAt: now(), status: q.status, count: signals.length, counts: signalCounts(), liveMarket: liveMarketInfo(), signals };
}

/** A cheap fingerprint of the signals table, to know when data/signals.json must be rewritten. */
export function signalsVersion(): string {
  const r = db().prepare('select count(*) n, max(updated_at) u, max(scanned_at) s from signals').get() as {
    n: number;
    u: number | null;
    s: number | null;
  };
  const p = db().prepare(`select count(*) n from posts where kind = 'signal'`).get() as { n: number };
  return `${r.n}:${r.u ?? 0}:${r.s ?? 0}:${p.n}`;
}

// ---------------------------------------------------------------------------
// /builders.json: the Builders List, a read-only view derived from stored scans

/** True when a stored scan is on the Builders List: an on-chain pass with builder verdict 'ok' and a GitHub link. */
export function isVerifiedBuilder(row: SignalFacts): boolean {
  return row.onchain_status === 'pass' && asVerdict(row.builder_verdict) === 'ok' && safeGithubUrl(row.github_url) !== null;
}

/** The project's X profile, when the builder check stored a handle for it (builder_facts.context.handle). */
function xProfileUrl(facts: unknown): string | null {
  let v: unknown = null;
  try {
    v = typeof facts === 'string' ? JSON.parse(facts) : null;
  } catch {
    v = null;
  }
  const ctx = v && typeof v === 'object' ? (v as { context?: unknown }).context : null;
  const handle = ctx && typeof ctx === 'object' ? (ctx as { handle?: unknown }).handle : null;
  return typeof handle === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(handle) ? `https://x.com/${handle}` : null;
}

export interface Counters {
  /** Every launch the scanner stored. */
  scanned: number;
  /** On-chain passes (with or without GitHub: the agent may buy a fresh pass without GitHub at a smaller size). */
  passed: number;
  /** Launches that did not pass on chain: refused, or skipped (too early, too few holders, not listed yet). */
  didNotPass: number;
  /** Entries on the Builders List. */
  buildersVerified: number;
  /** Launches the site shows as signals (see isSiteSignal). */
  signals: number;
}

/** The builder check steps in the order they run (mirrors BUILDER_ORDER in src/builder/checks.ts, without popularity). */
const BUILDER_STEPS = ['exists', 'matches', 'fork', 'age', 'commits', 'contributors', 'activity', 'readme', 'ci', 'license'] as const;

/** The first builder check that failed, from the stored builder facts (builder_facts.checks), or null. */
function firstFailedCheck(facts: unknown): string | null {
  let v: unknown = null;
  try {
    v = typeof facts === 'string' ? JSON.parse(facts) : null;
  } catch {
    v = null;
  }
  const checks = v && typeof v === 'object' ? (v as { checks?: unknown }).checks : null;
  if (!checks || typeof checks !== 'object') return null;
  for (const name of BUILDER_STEPS) {
    const c = (checks as Record<string, unknown>)[name];
    if (c && typeof c === 'object' && (c as { pass?: unknown }).pass === false) {
      const reason = publicText(defang(cleanText((c as { reason?: unknown }).reason, 160)), 160);
      if (reason) return reason;
    }
  }
  return null;
}

export interface NotListedRow {
  token: string;
  name: string | null;
  symbol: string | null;
  checkedAt: number | Unknown;
  /** The builder verdict as stored ('ok' only when the GitHub link was not usable). */
  verdict: string;
  /** Why it is not on the list, in plain words. */
  why: string;
  builderScore: number | Unknown;
  onchainScore: number | Unknown;
  githubUrl: string | null;
  montraUrl: string;
  dexscreenerUrl: string | null;
}

/** Why a checked on-chain pass is not on the Builders List, in plain words for a visitor. */
export function notListedReason(row: Pick<SignalRow, 'builder_verdict' | 'builder_reasons' | 'builder_facts' | 'github_url'>): string {
  const v = asVerdict(row.builder_verdict);
  if (v === 'none') return 'no GitHub link found';
  if (v === 'unknown') return 'GitHub could not be read, so the builder is not verified';
  if (v === 'red_flag') return publicText(parseReasons(row.builder_reasons, 1, 160)[0], 160) ?? 'builder red flag';
  if (v === 'weak') return firstFailedCheck(row.builder_facts) ?? 'too little builder evidence on GitHub';
  if (v === 'ok' && safeGithubUrl(row.github_url) === null) return 'no usable GitHub link';
  return UNKNOWN;
}

/**
 * The latest on-chain passes that reached the builder check but are not on the list, newest
 * check first, so a visitor sees the list is alive while it is empty.
 */
function recentlyNotListed(limit: number): NotListedRow[] {
  if (limit <= 0) return [];
  const rows = (
    db()
      .prepare(
        `select * from signals where onchain_status = 'pass' and builder_verdict is not null
         order by coalesce(builder_checked_at, scanned_at) desc, token asc limit ?`,
      )
      .all(limit * 4) as SignalRow[]
  )
    .filter((r) => asVerdict(r.builder_verdict) !== null && !isVerifiedBuilder(r))
    .slice(0, limit);
  const pools = dexscreenerLinks(rows.map((r) => r.token));
  return rows.map((row) => {
    const v = signalView(row);
    return {
      token: v.token,
      name: v.name,
      symbol: v.symbol,
      checkedAt: v.builder.checkedAt ?? UNKNOWN,
      verdict: v.builder.verdict ?? UNKNOWN,
      why: notListedReason(row),
      builderScore: v.builder.score ?? UNKNOWN,
      onchainScore: v.onchain.score ?? UNKNOWN,
      githubUrl: v.builder.githubUrl,
      montraUrl: montraTokenUrl(v.token),
      dexscreenerUrl: pools.get(v.token) ?? null,
    };
  });
}

export function buildersJson(limit = 100, notListedLimit = 6) {
  const rows = (
    db()
      .prepare(
        `select * from signals where onchain_status = 'pass' and builder_verdict = 'ok' and coalesce(github_url, '') <> ''
         order by coalesce(builder_checked_at, scanned_at) desc, token asc`,
      )
      .all() as SignalRow[]
  ).filter(isVerifiedBuilder);
  const c = signalCounts();
  const counters: Counters = {
    scanned: c.scanned,
    passed: c.passed,
    didNotPass: c.refused + c.skipped,
    buildersVerified: rows.length,
    signals: c.signals,
  };
  const pools = dexscreenerLinks(rows.slice(0, limit).map((r) => r.token));
  const xLinks = storedXLinks(rows.slice(0, limit).map((r) => r.token));
  const calls = callMarketCaps(rows.slice(0, limit).map((r) => r.token));
  const builders = rows.slice(0, limit).map((row) => {
    const v = signalView(row);
    const m = marketNow(v.token, v.numbers.marketCapUsd, calls.get(v.token) ?? null);
    return {
      token: v.token,
      name: v.name,
      symbol: v.symbol,
      githubUrl: v.builder.githubUrl,
      xUrl: xProfileUrl(row.builder_facts) ?? xUrlOf(v.token, xLinks),
      marketCapUsd: v.numbers.marketCapUsd ?? UNKNOWN,
      marketCapNowUsd: m.marketCapNowUsd,
      callMarketCapUsd: m.callMarketCapUsd,
      multipleBase: m.multipleBase,
      multiple: m.multiple,
      mcapNowAt: m.mcapNowAt,
      peakMultiple: m.peakMultiple,
      onchainScore: v.onchain.score ?? UNKNOWN,
      builderScore: v.builder.score ?? UNKNOWN,
      checkedAt: v.builder.checkedAt ?? UNKNOWN,
      evidence: publicText(v.builder.reasons[0], 160) ?? UNKNOWN,
      status: 'active' as const,
      montraUrl: montraTokenUrl(v.token),
      dexscreenerUrl: pools.get(v.token) ?? null,
    };
  });
  return {
    generatedAt: now(),
    count: builders.length,
    counters,
    liveMarket: liveMarketInfo(),
    builders,
    notListed: recentlyNotListed(notListedLimit),
  };
}

// ---------------------------------------------------------------------------
// /activity.json: the agent's latest actions in plain words, plus one summary line for the scanner

export type ActivityKind = JournalEntry['kind'];

interface JournalDbRow extends JournalRow {
  onchain_score: number | null;
  builder_score: number | null;
  builder_verdict: string | null;
  github_url: string | null;
  name: string | null;
  symbol: string | null;
  builder_reasons: string | null;
  s_github: string | null;
}

/**
 * One page of the agent journal, collapsed to one line per buy attempt (and one per exit
 * step), newest first. `before` is a journal id: only lines older than it. A line is never
 * cut in half: when the fetched rows may end inside one, that line is left for the next page.
 */
function journalPage(mode: ModeFilter, limit: number, before: number | null): Array<{ entry: JournalEntry; row: JournalDbRow }> {
  const m = modeClause(mode, 'd.dry_run');
  const fetch = Math.min(6000, limit * 12 + 12);
  const rows = db()
    .prepare(
      `select d.id, d.at, d.token, d.action, d.stage, d.reason, d.dry_run, d.size_wei, d.size_usd, d.data_json,
              d.onchain_score, d.builder_score, d.builder_verdict, d.github_url,
              s.name, s.symbol, s.builder_reasons, s.github_url s_github
       from decisions d left join signals s on s.token = lower(d.token)
       where ${m.sql} and (? is null or d.id < ?)
       order by d.id desc limit ?`,
    )
    .all(...m.params, before, before, fetch) as JournalDbRow[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  let entries = collapseJournal(rows.map((r) => ({ ...r, token: isAddress(r.token) ? r.token.toLowerCase() : null })));
  if (rows.length === fetch && entries.length > 1) entries = entries.slice(0, -1);
  return entries.slice(0, limit).map((entry) => ({ entry, row: byId.get(entry.id)! }));
}

export interface ActivityRow {
  at: number;
  token: string;
  name: string | null;
  symbol: string | null;
  kind: ActivityKind;
  /** "Bought", "Planned, not bought", "Sold", "Holding", ... */
  label: string;
  /** The reason or the result in plain words. */
  text: string;
  sizeHype: string | null;
  txUrl: string | null;
  /** An exit made under the older exit rules (before EXIT_RULES_SINCE). */
  oldRules: boolean;
  montraUrl: string;
  dexscreenerUrl: string | null;
}

export interface ScannerSummary {
  /** The window, in seconds, the counts cover (the last hour). */
  windowSec: number;
  scanned: number;
  passed: number;
  refused: number;
  skipped: number;
  /** The most common reasons a launch did not pass, in plain words. */
  topReasons: Array<{ why: string; count: number }>;
}

/** What the scanner decided in the last hour, as counts: the launches it skipped are one line, not a list. */
export function scannerSummary(at = now(), windowSec = 3600): ScannerSummary {
  const rows = db()
    .prepare('select onchain_status, onchain_reasons from signals where scanned_at > ?')
    .all(at - windowSec) as Array<{ onchain_status: string; onchain_reasons: string }>;
  const tally = new Map<string, number>();
  let passed = 0;
  let refused = 0;
  let skipped = 0;
  for (const r of rows) {
    if (r.onchain_status === 'pass') {
      passed += 1;
      continue;
    }
    if (r.onchain_status === 'refused') refused += 1;
    else skipped += 1;
    const why = plainReason(parseReasons(r.onchain_reasons, 1)[0]);
    if (why !== UNKNOWN) tally.set(why, (tally.get(why) ?? 0) + 1);
  }
  const topReasons = [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([why, count]) => ({ why, count }));
  return { windowSec, scanned: rows.length, passed, refused, skipped, topReasons };
}

export function activityJson(limit = 10) {
  const page = journalPage(currentMode(), limit, null).filter((x) => x.entry.token !== null);
  const pools = dexscreenerLinks(page.map((x) => x.entry.token!));
  const activity: ActivityRow[] = page.map(({ entry: e, row }) => ({
    at: e.at,
    token: e.token!,
    name: safeName(row.name, 60),
    symbol: safeName(row.symbol?.replace(/^\$+/, ''), 20),
    kind: e.kind,
    label: e.label,
    text: e.text,
    sizeHype: e.kind === 'bought' || e.kind === 'buy_sent' ? decOrNull(e.sizeWei) : null,
    txUrl: e.txHash ? txUrl(e.txHash) : null,
    oldRules: e.oldRules,
    montraUrl: montraTokenUrl(e.token!),
    dexscreenerUrl: pools.get(e.token!) ?? null,
  }));
  return { generatedAt: now(), count: activity.length, activity, scanner: scannerSummary() };
}

// ---------------------------------------------------------------------------
// /pulse.json: how busy Montra is, from the launches the watcher stored

export interface PulseHour {
  /** Unix seconds where this hour starts. */
  start: number;
  /** New launches in this hour, or "unknown" for an hour that ended before the watcher started. */
  launches: number | Unknown;
}

/**
 * New launches in the last hour and the last 24 hours, one bar per hour (oldest first,
 * the last bar is the current hour so far), plus how many tokens passed the on-chain
 * checks in that window. A launch counts at its launch time, else when it was first seen.
 * Hours that ended before the watcher stored its first launch are "unknown", never 0, and
 * `windowSec` / `since` say how much of the 24 hours is really covered.
 */
export function pulseJson(at = now()) {
  const d = db();
  const hourStart = at - (at % 3600);
  const from = hourStart - 23 * 3600;
  const firstSeen = (d.prepare('select min(first_seen_at) t from launches').get() as { t: number | null }).t;
  const times = (
    d.prepare('select coalesce(launched_at, first_seen_at) t from launches where coalesce(launched_at, first_seen_at) >= ?').all(Math.min(from, at - 86_400)) as Array<{
      t: number;
    }>
  ).map((r) => r.t);
  const known = (start: number): boolean => firstSeen !== null && start + 3600 > firstSeen;
  const hourly: PulseHour[] = Array.from({ length: 24 }, (_, i) => {
    const start = from + i * 3600;
    return { start, launches: known(start) ? 0 : UNKNOWN };
  });
  for (const t of times) {
    if (t < from || t > at) continue;
    const h = hourly[Math.min(23, Math.floor((t - from) / 3600))]!;
    if (typeof h.launches === 'number') h.launches += 1;
  }
  // The window the numbers really cover: 24 hours, or since the watcher's first stored launch.
  const since = firstSeen !== null && firstSeen > at - 86_400 ? firstSeen : at - 86_400;
  const launches1h = times.filter((t) => t > at - 3600 && t <= at).length;
  const launches24h = times.filter((t) => t > since && t <= at).length;
  const passed24h = (
    d.prepare(`select count(distinct token) n from scan_runs where status = 'pass' and at > ?`).get(since) as { n: number }
  ).n;
  const last = (d.prepare('select max(coalesce(launched_at, first_seen_at)) t from launches').get() as { t: number | null }).t;
  return {
    generatedAt: at,
    launches1h,
    launches24h,
    passed24h,
    /** Seconds the 24 hour numbers really cover (less than a day while the watcher is younger than that). */
    windowSec: firstSeen === null ? 0 : at - since,
    /** When the watcher stored its first launch, or "unknown". */
    watchingSince: firstSeen ?? UNKNOWN,
    lastLaunchAt: last ?? UNKNOWN,
    hourly,
  };
}

// ---------------------------------------------------------------------------
// /trades.json

export interface PageQuery {
  mode: ModeFilter;
  limit: number;
  before: number | null;
}

interface TradeRow {
  id: number;
  position_id: number | null;
  token: string;
  side: string;
  at: number;
  dry_run: number;
  amount_in: string;
  amount_out: string | null;
  usd_per_hype: number | null;
  usd_source: string | null;
  tx_hash: string | null;
  status: string;
  reason: string | null;
  name: string | null;
  symbol: string | null;
  onchain_score: number | null;
  builder_score: number | null;
  s_verdict: string | null;
  p_verdict: string | null;
  builder_reasons: string | null;
  github_url: string | null;
}

/** HYPE per whole token for a trade, exact to 18 decimals, or "unknown". */
function tradePrice(side: string, amountIn: string, amountOut: string | null): string | Unknown {
  const i = big(amountIn);
  const o = big(amountOut);
  if (i === null || o === null || i <= 0n || o <= 0n) return UNKNOWN;
  const [hypeWei, tokenUnits] = side === 'buy' ? [i, o] : [o, i];
  return formatUnits((hypeWei * 10n ** 18n) / tokenUnits, 18);
}

export function tradesJson(q: PageQuery) {
  const m = modeClause(q.mode, 't.dry_run');
  const rows = db()
    .prepare(
      `select t.id, t.position_id, t.token, t.side, t.at, t.dry_run, t.amount_in, t.amount_out, t.usd_per_hype, t.usd_source,
              t.tx_hash, t.status, t.reason, s.name, s.symbol, s.onchain_score, s.builder_score,
              s.builder_verdict s_verdict, p.builder_verdict p_verdict, s.builder_reasons, s.github_url
       from trades t
       left join positions p on p.id = t.position_id
       left join signals s on s.token = lower(t.token)
       where ${m.sql} and (? is null or t.id < ?)
       order by t.id desc limit ?`,
    )
    .all(...m.params, q.before, q.before, q.limit) as TradeRow[];
  const calls = postLinks(
    'call',
    rows.map((r) => r.token),
  );
  const pools = dexscreenerLinks(rows.map((r) => r.token));
  const trades = rows.map((r) => {
    const token = r.token.toLowerCase();
    const isBuy = r.side === 'buy';
    const hypeSide = isBuy ? r.amount_in : r.amount_out;
    const tokenSide = isBuy ? r.amount_out : r.amount_in;
    const call = isBuy ? (calls.get(token) ?? null) : null;
    const sentAt = sendTime(r);
    return {
      id: r.id,
      /** When the agent's loop decided the trade (the journal's tick time). */
      at: r.at,
      /** When the send function recorded the transaction (the sends table), or "unknown". Show this one. */
      sentAt: sentAt ?? UNKNOWN,
      /** When the call for this buy was posted, or "unknown" (no call stored, or a sell). */
      callAt: call ? call.at : UNKNOWN,
      mode: modeOf(r.dry_run),
      status: r.status,
      positionId: r.position_id,
      token,
      name: safeName(r.name, 60),
      symbol: safeName(r.symbol?.replace(/^\$+/, ''), 20),
      side: isBuy ? 'buy' : 'sell',
      hype: dec(hypeSide),
      tokens: dec(tokenSide),
      priceHype: tradePrice(r.side, r.amount_in, r.amount_out),
      usdPerHype: numOr(r.usd_per_hype),
      usdSource: publicText(r.usd_source, 80) ?? UNKNOWN,
      txHash: isTxHash(r.tx_hash) ? r.tx_hash : null,
      txUrl: isTxHash(r.tx_hash) ? txUrl(r.tx_hash) : null,
      call,
      onchainScore: numOr(r.onchain_score),
      builder: builderJson(r.p_verdict ?? r.s_verdict, r.builder_score, r.builder_reasons, r.github_url),
      reason: plainNote(r.reason),
      montraUrl: montraTokenUrl(token),
      dexscreenerUrl: pools.get(token) ?? null,
    };
  });
  return { generatedAt: now(), mode: q.mode, count: trades.length, trades };
}

const SENT_OK = "('simulated', 'sent', 'confirmed')";

/**
 * When the send function recorded a trade's transaction (read-only, the sends table):
 * by its tx hash, else (a simulated trade has none) the first matching send of the same
 * token, side and mode at or after the trade's tick. Null when no send is found.
 */
function sendTime(t: { token: string; side: string; at: number; dry_run: number; tx_hash: string | null }): number | null {
  const d = db();
  if (isTxHash(t.tx_hash)) {
    const r = d.prepare(`select min(at) at from sends where lower(tx_hash) = ? and status in ${SENT_OK}`).get(t.tx_hash.toLowerCase()) as { at: number | null };
    if (typeof r.at === 'number') return r.at;
  }
  const r = d
    .prepare(
      `select min(at) at from sends where ref = ? and purpose = ? and dry_run = ? and status in ${SENT_OK} and at >= ? and at <= ?`,
    )
    .get(t.token.toLowerCase(), t.side === 'buy' ? 'trade_buy' : 'trade_sell', t.dry_run, t.at, t.at + 600) as { at: number | null };
  return typeof r.at === 'number' ? r.at : null;
}

// ---------------------------------------------------------------------------
// /decisions.json

/**
 * The agent journal, one line per buy attempt: the steps of one evaluation collapse
 * into one line, only a confirmed (or, in test mode, simulated) send reads "Bought",
 * every other attempt "Planned, not bought" or "Not bought" with the reason in plain
 * words. Exits are one line each, flagged when they ran under the older exit rules.
 * Transaction hashes are served as explorer links only.
 */
export function decisionsJson(q: PageQuery) {
  const page = journalPage(q.mode, q.limit, q.before);
  const decisions = page.map(({ entry: e, row: r }) => ({
    id: e.id,
    at: e.at,
    mode: modeOf(e.dryRun),
    token: e.token,
    name: safeName(r.name, 60),
    symbol: safeName(r.symbol?.replace(/^\$+/, ''), 20),
    kind: e.kind,
    label: e.label,
    text: e.text,
    oldRules: e.oldRules,
    txUrl: e.txHash ? txUrl(e.txHash) : null,
    onchainScore: numOr(r.onchain_score),
    builder: builderJson(r.builder_verdict, r.builder_score, r.builder_reasons, r.github_url ?? r.s_github),
    sizeHype: e.kind === 'bought' || e.kind === 'buy_sent' || e.kind === 'planned' ? decOrNull(e.sizeWei) : null,
    sizeUsd: e.kind === 'bought' || e.kind === 'buy_sent' || e.kind === 'planned' ? e.sizeUsd : null,
  }));
  const last = page[page.length - 1];
  return {
    generatedAt: now(),
    mode: q.mode,
    count: decisions.length,
    /** Pass as `before` for the next (older) page. */
    nextBefore: last ? last.entry.minId : null,
    exitRulesSince: EXIT_RULES_SINCE,
    decisions,
  };
}

// ---------------------------------------------------------------------------
// /burns.json

interface BurnRow {
  id: number;
  at: number;
  source: string;
  hype_in_wei: string;
  tokens_bought: string | null;
  tokens_burned: string | null;
  swap_tx: string | null;
  burn_tx: string | null;
  supply_before: string | null;
  supply_after: string | null;
  dry_run: number;
  status: string;
  note: string | null;
}

const BURN_OK = ['done', 'simulated'];

export function burnsJson(q: PageQuery) {
  const m = modeClause(q.mode);
  const rows = db()
    .prepare(`select * from burns where ${m.sql} and (? is null or id < ?) order by id desc limit ?`)
    .all(...m.params, q.before, q.before, q.limit) as BurnRow[];
  const totals = db()
    .prepare(`select tokens_burned, hype_in_wei from burns where ${m.sql} and status in ('done', 'simulated')`)
    .all(...m.params) as Array<{ tokens_burned: string | null; hype_in_wei: string }>;
  return {
    generatedAt: now(),
    mode: q.mode,
    token: config.token ?? UNKNOWN,
    totalBurned: formatUnits(sumUnits(totals.map((t) => t.tokens_burned)), 18),
    totalHypeIn: formatUnits(sumUnits(totals.map((t) => t.hype_in_wei)), 18),
    count: rows.length,
    burns: rows.map((r) => ({
      id: r.id,
      at: r.at,
      mode: modeOf(r.dry_run),
      source: r.source === 'settlement' ? 'settlement' : 'buyback',
      status: publicText(r.status, 20) ?? UNKNOWN,
      counted: BURN_OK.includes(r.status),
      hypeIn: dec(r.hype_in_wei),
      tokensBought: dec(r.tokens_bought),
      tokensBurned: dec(r.tokens_burned),
      swapTx: isTxHash(r.swap_tx) ? r.swap_tx : null,
      swapTxUrl: isTxHash(r.swap_tx) ? txUrl(r.swap_tx) : null,
      burnTx: isTxHash(r.burn_tx) ? r.burn_tx : null,
      burnTxUrl: isTxHash(r.burn_tx) ? txUrl(r.burn_tx) : null,
      supplyBefore: dec(r.supply_before),
      supplyAfter: dec(r.supply_after),
      note: publicText(r.note, 200),
    })),
  };
}

// ---------------------------------------------------------------------------
// /settlements.json

interface SettlementRow {
  id: number;
  week: string;
  at: number;
  dry_run: number;
  status: string;
  wallet_value_wei: string | null;
  capital_in_wei: string | null;
  taken_out_wei: string | null;
  hwm_before_wei: string | null;
  profit_wei: string | null;
  buyback_wei: string | null;
  costs_wei: string | null;
  stays_wei: string | null;
  hwm_after_wei: string | null;
  wallet_after_wei: string | null;
  usd_per_hype: number | null;
  reason: string | null;
  txs_json: string | null;
}

const TX_LABELS: Record<string, string> = {
  costs: 'running costs transfer',
  buyback: 'transfer to the buyback wallet',
  swaps: 'buyback swap',
  burns: 'burn',
};

/**
 * Settlement transactions. The settlement job stores { costs, buyback, swaps[], burns[] };
 * a plain array of hashes is read too. Only well-formed tx hashes are served.
 */
function txList(json: string | null): Array<{ hash: string; url: string; label: string }> {
  let v: unknown = null;
  try {
    v = json ? JSON.parse(json) : null;
  } catch {
    v = null;
  }
  const out: Array<{ hash: string; url: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (x: unknown, label: string): void => {
    const h = typeof x === 'string' ? x : x && typeof x === 'object' && 'hash' in x ? (x as { hash: unknown }).hash : null;
    if (!isTxHash(h) || seen.has(h.toLowerCase())) return;
    seen.add(h.toLowerCase());
    out.push({ hash: h, url: txUrl(h), label });
  };
  if (Array.isArray(v)) for (const x of v) push(x, 'transaction');
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const label = TX_LABELS[k] ?? 'transaction';
      if (Array.isArray(x)) for (const y of x) push(y, label);
      else push(x, label);
    }
  }
  return out.slice(0, 20);
}

export function settlementsJson(q: PageQuery) {
  const m = modeClause(q.mode);
  const rows = db()
    .prepare(
      `select id, week, at, dry_run, status, wallet_value_wei, capital_in_wei, taken_out_wei, hwm_before_wei, profit_wei,
              buyback_wei, costs_wei, stays_wei, hwm_after_wei, wallet_after_wei, usd_per_hype, reason, txs_json
       from settlements where ${m.sql} and (? is null or id < ?) order by id desc limit ?`,
    )
    .all(...m.params, q.before, q.before, q.limit) as SettlementRow[];
  return {
    generatedAt: now(),
    mode: q.mode,
    count: rows.length,
    settlements: rows.map((r) => ({
      id: r.id,
      week: publicText(r.week, 40) ?? UNKNOWN,
      at: r.at,
      mode: modeOf(r.dry_run),
      status: publicText(r.status, 24) ?? UNKNOWN,
      walletValueHype: dec(r.wallet_value_wei),
      capitalInHype: dec(r.capital_in_wei),
      takenOutHype: dec(r.taken_out_wei),
      hwmBeforeHype: dec(r.hwm_before_wei),
      profitHype: dec(r.profit_wei),
      buybackHype: dec(r.buyback_wei),
      costsHype: dec(r.costs_wei),
      staysHype: dec(r.stays_wei),
      hwmAfterHype: dec(r.hwm_after_wei),
      walletAfterHype: dec(r.wallet_after_wei),
      usdPerHype: numOr(r.usd_per_hype),
      reason: publicText(r.reason, 300),
      txs: txList(r.txs_json),
    })),
  };
}

// ---------------------------------------------------------------------------
// /state.json

function limitsJson() {
  try {
    const r = loadRisk();
    return {
      maxTradeUsd: r.maxTradeUsd,
      maxOpenPositions: r.maxOpenPositions,
      maxTradesPerDay: r.maxTradesPerDay,
      dailyLossStopUsd: r.dailyLossStopUsd,
      totalDrawdownStopPct: r.totalDrawdownStopPct,
      gasReserveHype: r.gasReserveHype,
      slippageBps: r.slippageBps,
      minOnchainScore: r.minOnchainScore,
      buyWithoutGithub: r.buyWithoutGithub,
      noGithubSizePct: r.noGithubSizePct,
      weakBuilderSizePct: r.weakBuilderSizePct,
      maxSellImpactPct: r.maxSellImpactPct,
      buyMaxSignalAgeSec: r.buyMaxSignalAgeSec,
      exits: r.exits,
      /** Exits before this time (unix seconds) followed the older rules: stop loss -35%, trailing stop, liquidity break. */
      exitRulesSince: EXIT_RULES_SINCE,
      posting: r.posting,
      startingUsd: r.capital.startingUsd,
      buyback: { schedule: r.buyback.schedule, maxClipHype: r.buyback.maxClipHype, maxClipImpactPct: r.buyback.maxClipImpactPct },
      settlement: {
        schedule: r.settlement.schedule,
        minProfitUsd: r.settlement.minProfitUsd,
        buybackPct: r.settlement.buybackPct,
        costsPct: r.settlement.costsPct,
        staysPct: r.settlement.staysPct,
      },
      timezone: r.timezone,
    };
  } catch {
    return UNKNOWN;
  }
}

interface PositionRow {
  id: number;
  token: string;
  status: string;
  parked_at: number | null;
  opened_at: number;
  cost_wei: string;
  tokens_bought: string;
  tokens_left: string;
  proceeds_wei: string;
  builder_verdict: string | null;
  name: string | null;
  symbol: string | null;
  s_verdict: string | null;
  builder_score: number | null;
  builder_reasons: string | null;
  github_url: string | null;
  onchain_score: number | null;
  raw_json: string | null;
}

/** A position's result in HYPE and percent of its cost, or null when its value or cost is not known. */
export function positionPnl(valueWei: bigint | null, proceedsWei: unknown, costWei: unknown): { wei: bigint; pct: number } | null {
  const cost = big(costWei);
  const proceeds = big(proceedsWei) ?? 0n;
  if (valueWei === null || cost === null || cost <= 0n) return null;
  const wei = valueWei + proceeds - cost;
  return { wei, pct: Number((wei * 1_000_000n) / cost) / 10_000 };
}

export async function stateJson() {
  const mode = currentMode();
  const dryRun = mode === 'dry_run';
  const d = db();
  const agent = config.wallets.AGENT;
  let risk: ReturnType<typeof loadRisk> | null = null;
  try {
    risk = loadRisk();
  } catch {
    risk = null;
  }

  // Chain and price reads, each bounded in time; failures are "unknown".
  const [chainBal, price] = await Promise.all([
    agent ? withTimeout(walletBalanceWei('AGENT', false)) : Promise.resolve(null),
    withTimeout(hypeUsd()),
  ]);
  const paper = dryRun ? paperBalanceWei('AGENT') : null;

  // Open and parked positions: both still hold their tokens and wait for the take-profit.
  const open = heldPositions(dryRun);
  const posRows = open.length
    ? (d
        .prepare(
          `select p.id, p.token, p.status, p.parked_at, p.opened_at, p.cost_wei, p.tokens_bought, p.tokens_left, p.proceeds_wei, p.builder_verdict,
                  s.name, s.symbol, s.builder_verdict s_verdict, s.builder_score, s.builder_reasons, s.github_url, s.onchain_score, s.raw_json
           from positions p left join signals s on s.token = lower(p.token)
           where p.id in (select value from json_each(?)) order by p.opened_at asc`,
        )
        .all(JSON.stringify(open.map((p) => p.id))) as PositionRow[])
    : [];
  const values = await Promise.all(
    posRows.map((p) => withTimeout(sellValueWei(p.token as Address, big(p.tokens_left) ?? 0n))),
  );
  const pools = dexscreenerLinks(posRows.map((p) => p.token));
  const posCalls = callMarketCaps(posRows.map((p) => p.token), mode);
  const positions = posRows.map((p, i) => {
    const value = values[i] ?? null;
    const atScan = extractNumbers(null, p.raw_json).marketCapUsd;
    const m = marketNow(p.token, atScan, posCalls.get(p.token.toLowerCase()) ?? null);
    const pnl = positionPnl(value, p.proceeds_wei, p.cost_wei);
    const parked = p.status === 'parked';
    return {
      id: p.id,
      token: p.token.toLowerCase(),
      name: safeName(p.name, 60),
      symbol: safeName(p.symbol?.replace(/^\$+/, ''), 20),
      /**
       * 'open' takes a slot of maxOpenPositions; 'parked' was open longer than
       * exits.parkAfterHours without its take-profit: no slot, still waits for the
       * take-profit, never sold at a loss.
       */
      status: parked ? ('parked' as const) : ('open' as const),
      parkedAt: parked ? (p.parked_at ?? UNKNOWN) : null,
      openedAt: p.opened_at,
      /** Seconds since the buy. */
      ageSec: Math.max(0, now() - p.opened_at),
      costHype: dec(p.cost_wei),
      tokensLeft: dec(p.tokens_left),
      proceedsHype: dec(p.proceeds_wei),
      valueHype: value === null ? UNKNOWN : formatUnits(value, 18),
      valueSource: value === null ? UNKNOWN : 'LaunchRouter.quoteExactIn (sell side)',
      /** The position's own result: value now plus what was already sold, less the cost. */
      pnlHype: pnl === null ? UNKNOWN : formatUnits(pnl.wei, 18),
      pnlPct: pnl === null ? UNKNOWN : pnl.pct,
      onchainScore: numOr(p.onchain_score),
      builder: builderJson(p.builder_verdict ?? p.s_verdict, p.builder_score, p.builder_reasons, p.github_url),
      /** Market cap at scan, the base of the multiple when there was no call. */
      marketCapUsd: atScan ?? UNKNOWN,
      marketCapNowUsd: m.marketCapNowUsd,
      callMarketCapUsd: m.callMarketCapUsd,
      multipleBase: m.multipleBase,
      /** Market cap now over the base (the call, else the scan): the token's move, not the position's result. */
      multiple: m.multiple,
      peakMultiple: m.peakMultiple,
      montraUrl: montraTokenUrl(p.token),
      dexscreenerUrl: pools.get(p.token.toLowerCase()) ?? null,
    };
  });

  const flag = dryRun ? 1 : 0;
  const capitalIn = capitalInWei(dryRun);
  const capitalEvents = (d.prepare('select count(*) n from capital_events where dry_run = ?').get(flag) as { n: number }).n;
  const feeRows = d.prepare(`select amount_wei from capital_events where dry_run = ? and type = 'fee_in'`).all(flag) as Array<{
    amount_wei: string;
  }>;
  const feesIn = sumUnits(feeRows.map((r) => r.amount_wei));
  const takenOut = takenOutWei(dryRun);

  const closed = d
    .prepare(
      `select id, closed_at, cost_wei, proceeds_wei from positions where status = 'closed' and dry_run = ? and closed_at is not null
       order by closed_at asc, id asc`,
    )
    .all(flag) as Array<{ id: number; closed_at: number; cost_wei: string; proceeds_wei: string }>;
  let cum = 0n;
  let wins = 0;
  const series = closed.map((p) => {
    const pnl = (big(p.proceeds_wei) ?? 0n) - (big(p.cost_wei) ?? 0n);
    if (pnl > 0n) wins += 1;
    cum += pnl;
    return { t: p.closed_at, positionId: p.id, pnlHype: formatUnits(pnl, 18), cumHype: formatUnits(cum, 18) };
  });

  const hwmRow = d
    .prepare(
      `select week, at, hwm_after_wei from settlements where dry_run = ? and status = 'done' and hwm_after_wei is not null
       order by at desc, id desc limit 1`,
    )
    .get(flag) as { week: string; at: number; hwm_after_wei: string } | undefined;

  const burnRows = d
    .prepare(`select tokens_burned from burns where dry_run = ? and status in ('done', 'simulated')`)
    .all(flag) as Array<{ tokens_burned: string | null }>;

  // Balance shown on the page: the chain in live mode; the paper journal in dry-run (chain shown too).
  const shownBal = dryRun ? paper : chainBal;
  const allValuesKnown = values.every((v) => v !== null);
  const equity =
    shownBal !== null && allValuesKnown ? shownBal + values.reduce<bigint>((a, v) => a + (v ?? 0n), 0n) : null;
  const usd = (wei: bigint | null): string | Unknown =>
    wei === null || !price ? UNKNOWN : (Number(formatUnits(wei, 18)) * price.usd).toFixed(2);

  const scanAt = lastScanAt();
  return {
    generatedAt: now(),
    mode,
    status: {
      dryRun,
      postDryRun: config.postDryRun,
      xEnabled: config.xEnabled,
      kill: isKilled(),
      paused: isPaused(),
      buyWithoutGithub: risk ? risk.buyWithoutGithub : UNKNOWN,
      scanner: { lastScanAt: scanAt ?? UNKNOWN, live: scanAt !== null && now() - scanAt <= SCANNER_LIVE_SEC },
    },
    agent: {
      address: agent ?? UNKNOWN,
      explorerUrl: agent ? addressUrl(agent) : null,
      verifyTradesUrl: agent ? `${config.montraApi}/api/wallets/${agent.toLowerCase()}/trades` : null,
      balance: {
        hype: chainBal === null ? UNKNOWN : formatUnits(chainBal, 18),
        usd: usd(chainBal),
        source: 'chain: eth_getBalance',
      },
      paperBalance: dryRun
        ? { hype: paper === null ? UNKNOWN : formatUnits(paper, 18), usd: usd(paper), source: 'dry run journal' }
        : null,
      walletValue: {
        hype: equity === null ? UNKNOWN : formatUnits(equity, 18),
        usd: usd(equity),
        source: dryRun
          ? 'paper balance plus open and parked positions at their sell quote'
          : 'balance plus open and parked positions at their sell quote',
      },
    },
    price: price ? { hypeUsd: price.usd, source: price.source, at: Math.floor(price.at / 1000) } : { hypeUsd: UNKNOWN, source: UNKNOWN, at: UNKNOWN },
    positions: {
      /** Every position still held: open and parked. */
      count: positions.length,
      /** Positions taking a slot of maxOpenPositions. */
      openCount: positions.filter((p) => p.status === 'open').length,
      /** Parked positions: no slot, still wait for the take-profit, never sold at a loss. */
      parkedCount: positions.filter((p) => p.status === 'parked').length,
      /** Open and parked positions (see each one's status), oldest first. */
      open: positions,
    },
    liveMarket: liveMarketInfo(),
    capital: {
      inHype: formatUnits(capitalIn, 18),
      events: capitalEvents,
      feesInHype: formatUnits(feesIn, 18),
      feeDeposits: feeRows.length,
      takenOutHype: formatUnits(takenOut, 18),
      startingUsd: risk ? risk.capital.startingUsd : UNKNOWN,
    },
    profit: {
      realizedHype: formatUnits(cum, 18),
      realizedUsdNow: usd(cum),
      closed: closed.length,
      wins,
      series,
    },
    hwm: hwmRow
      ? { hype: dec(hwmRow.hwm_after_wei), week: publicText(hwmRow.week, 40), at: hwmRow.at }
      : { hype: null, week: null, at: null },
    burned: { tokens: formatUnits(sumUnits(burnRows.map((b) => b.tokens_burned)), 18), count: burnRows.length },
    limits: limitsJson(),
    addresses: {
      agent: agent ?? UNKNOWN,
      buyback: config.wallets.BUYBACK ?? UNKNOWN,
      costs: config.costsAddress ?? UNKNOWN,
      token: config.token ?? UNKNOWN,
      splitter: config.splitter ?? UNKNOWN,
    },
    links: {
      explorer: 'https://elysium.kinetiq.xyz/explorer',
      montraApi: config.montraApi,
      tokenUrl: config.token ? montraTokenUrl(config.token) : null,
    },
  };
}
