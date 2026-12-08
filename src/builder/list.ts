/**
 * The Elysium Builders List: a persistent list (builders_list, src/db.ts) of
 * every token that passed the on-chain checks and got builder verdict ok with
 * a GitHub link. Each entry keeps what it was listed with (project, token CA,
 * GitHub and X links, on-chain and builder score, date checked, the main
 * evidence) and a status:
 *   active   passed when listed, and the last re-check found nothing wrong
 *   flagged  a re-check found a warning sign (src/builder/recheck.ts); it goes
 *            back to active when the reasons clear
 *   removed  rug, dump or code pulled: final unless a human resets it
 *            (scripts/builders-reset.ts)
 * Every status change is kept in builders_status, journaled in the decisions
 * table (stage 'builders', shown in the terminal's Decisions feed) and posted
 * to the Telegram bot subscribers as a short "Builders List update".
 */
import { config } from '../config.js';
import { db, now, toJson } from '../db.js';
import { logger } from '../log.js';
import { extractNumbers } from '../posting/signal-view.js';
import { storedTokenFacts } from '../posting/token-facts.js';
import { safeGithubUrl } from '../posting/text.js';
import { publicText } from '../web/sanitize.js';
import { BUILDER_RULES } from './checks.js';
import { isBotLogin } from './collect.js';

const log = logger('builders');

export const BUILDER_STATUSES = ['active', 'flagged', 'removed'] as const;
export type BuilderStatus = (typeof BUILDER_STATUSES)[number];

export const isBuilderStatus = (v: unknown): v is BuilderStatus => typeof v === 'string' && (BUILDER_STATUSES as readonly string[]).includes(v);

export interface BuilderListRow {
  token: string;
  name: string | null;
  symbol: string | null;
  github_url: string;
  x_url: string | null;
  onchain_score: number | null;
  builder_score: number | null;
  evidence: string | null;
  checked_at: number | null;
  listed_at: number;
  status: BuilderStatus;
  status_reason: string | null;
  status_at: number;
  rechecked_at: number | null;
  next_check_at: number;
  recheck_error: string | null;
  current_score: number | null;
  base_head_sha: string | null;
  base_contributors: number | null;
  base_mcap_usd: number | null;
  base_liq_hype: number | null;
  creator: string | null;
  creator_peak: string | null;
  repo_missing_since: number | null;
  last_json: string | null;
  snapshot_json: string | null;
  updated_at: number;
}

export interface StatusChangeRow {
  id: number;
  token: string;
  at: number;
  from_status: string | null;
  to_status: BuilderStatus;
  reason: string;
  posted_at: number | null;
  post_note: string | null;
}

interface SignalForList {
  token: string;
  name: string | null;
  symbol: string | null;
  onchain_status: string;
  onchain_score: number | null;
  builder_score: number | null;
  builder_verdict: string | null;
  builder_reasons: string | null;
  builder_facts: string | null;
  builder_checked_at: number | null;
  github_url: string | null;
  checks_json: string | null;
  raw_json: string | null;
  scanned_at: number;
}

function parseObj(s: string | null | undefined): Record<string, unknown> | null {
  if (!s) return null;
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function firstReason(json: string | null): string | null {
  try {
    const v: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(v) && typeof v[0] === 'string' ? publicText(v[0], 160) : null;
  } catch {
    return null;
  }
}

/** Human contributors in stored builder facts (facts.contributors, bots left out), or null. */
export function storedHumanContributors(factsJson: string | null): number | null {
  const f = parseObj(factsJson);
  const list = f && f.facts && typeof f.facts === 'object' ? (f.facts as { contributors?: unknown }).contributors : null;
  if (!Array.isArray(list)) return null;
  return list.filter((c) => {
    const o = c as { login?: unknown; type?: unknown };
    return !isBotLogin(typeof o.login === 'string' ? o.login : '', typeof o.type === 'string' ? o.type : null);
  }).length;
}

/** The newest commit at the builder check (builder_facts.facts.commits.headSha), or null. */
function storedHeadSha(factsJson: string | null): string | null {
  const f = parseObj(factsJson);
  const c = f && f.facts && typeof f.facts === 'object' ? (f.facts as { commits?: { headSha?: unknown } }).commits : null;
  const sha = c && typeof c.headSha === 'string' ? c.headSha : null;
  return sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha.toLowerCase() : null;
}

/** The stored repo snapshot of a builder check (builder_facts.snapshot), as JSON, or null. */
function storedSnapshot(factsJson: string | null): string | null {
  const f = parseObj(factsJson);
  return f && f.snapshot && typeof f.snapshot === 'object' ? JSON.stringify(f.snapshot) : null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** The baselines a listing is measured against later, from the stored scan and launch. */
export function listingBaselines(token: string, sig: Pick<SignalForList, 'checks_json' | 'raw_json' | 'builder_facts'>): {
  headSha: string | null;
  contributors: number | null;
  mcapUsd: number | null;
  liqHype: number | null;
  creator: string | null;
  creatorPeak: string | null;
} {
  const n = extractNumbers(sig.checks_json, sig.raw_json);
  const launch = db().prepare('select creator, first_buy_out from launches where token = ?').get(token) as
    | { creator: string | null; first_buy_out: string | null }
    | undefined;
  const firstBuy = launch?.first_buy_out && /^\d+$/.test(launch.first_buy_out) ? launch.first_buy_out : null;
  const mcap = num(n.marketCapUsd);
  const liq = num(n.liquidityHype);
  return {
    headSha: storedHeadSha(sig.builder_facts),
    contributors: storedHumanContributors(sig.builder_facts),
    mcapUsd: mcap !== null && mcap > 0 ? mcap : null,
    liqHype: liq !== null && liq > 0 ? liq : null,
    creator: launch?.creator && /^0x[0-9a-f]{40}$/.test(launch.creator) ? launch.creator : null,
    creatorPeak: firstBuy,
  };
}

/**
 * True when the stored check found only the token's own claim that the repo is
 * its project (or a contradiction): the repo's team has not confirmed the
 * token. Checks stored before the acknowledgement existed are not judged.
 */
function tokenUnconfirmed(factsJson: string | null): boolean {
  try {
    const ev = (JSON.parse(factsJson ?? '{}') as { evidence?: { tokenLink?: unknown } }).evidence;
    return !!ev && (ev.tokenLink === 'claimed' || ev.tokenLink === 'conflict');
  } catch {
    return false;
  }
}

/**
 * Puts a verified builder on the list (once; an entry is never replaced or
 * deleted). Refuses anything that is not an on-chain pass with builder verdict
 * ok and a GitHub link, and any repo that has not confirmed the token (a
 * copycat can point at a real team's repo). Returns true when it was added now.
 */
export function listBuilder(tokenIn: string, at: number = now()): boolean {
  const token = tokenIn.toLowerCase();
  const sig = db().prepare('select * from signals where token = ?').get(token) as SignalForList | undefined;
  if (!sig || sig.onchain_status !== 'pass' || sig.builder_verdict !== 'ok') return false;
  const github = safeGithubUrl(sig.github_url);
  if (!github) return false;
  // The list names a team next to a token: only when that team's repo or website confirms the token.
  if (BUILDER_RULES.requireTokenAck && tokenUnconfirmed(sig.builder_facts)) return false;
  const base = listingBaselines(token, sig);
  const listedAt = sig.builder_checked_at ?? at;
  const r = db()
    .prepare(
      `insert or ignore into builders_list (token, name, symbol, github_url, x_url, onchain_score, builder_score, evidence, checked_at,
         listed_at, status, status_at, next_check_at, current_score, base_head_sha, base_contributors, base_mcap_usd, base_liq_hype,
         creator, creator_peak, snapshot_json, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      token,
      sig.name,
      sig.symbol,
      github,
      storedTokenFacts(token).xUrl,
      sig.onchain_score,
      sig.builder_score,
      firstReason(sig.builder_reasons),
      sig.builder_checked_at,
      listedAt,
      listedAt,
      listedAt,
      sig.builder_score,
      base.headSha,
      base.contributors,
      base.mcapUsd,
      base.liqHype,
      base.creator,
      base.creatorPeak,
      storedSnapshot(sig.builder_facts),
      at,
    );
  if (r.changes > 0) log.info('listed', { token, github });
  return r.changes > 0;
}

export function getListed(token: string): BuilderListRow | undefined {
  return db().prepare('select * from builders_list where token = ?').get(token.toLowerCase()) as BuilderListRow | undefined;
}

/** The list status of a token, or null when it is not listed. */
export function listStatus(token: string): { status: BuilderStatus; reason: string | null } | null {
  const r = db().prepare('select status, status_reason from builders_list where token = ?').get(token.toLowerCase()) as
    | { status: string; status_reason: string | null }
    | undefined;
  if (!r || !isBuilderStatus(r.status)) return null;
  return { status: r.status, reason: r.status_reason };
}

/** Listed builders due for a re-check (never 'removed'), the longest-waiting first. */
export function dueBuilders(nowSec: number, limit: number): BuilderListRow[] {
  return db()
    .prepare(`select * from builders_list where status <> 'removed' and next_check_at <= ? order by next_check_at, token limit ?`)
    .all(nowSec, limit) as BuilderListRow[];
}

export interface RecheckWrite {
  token: string;
  at: number;
  nextCheckAt: number;
  error: string | null;
  /** Only for a completed re-check: */
  currentScore?: number | null;
  snapshotJson?: string | null;
  lastJson?: string;
  baseHeadSha?: string | null;
  baseContributors?: number | null;
  baseMcapUsd?: number | null;
  baseLiqHype?: number | null;
  creatorPeak?: string | null;
  repoMissingSince?: number | null;
}

/** Stores the outcome of one re-check (no status change: see setStatus). */
export function saveRecheck(w: RecheckWrite): void {
  if (w.lastJson === undefined) {
    db()
      .prepare('update builders_list set next_check_at = ?, recheck_error = ?, updated_at = ? where token = ?')
      .run(w.nextCheckAt, w.error, w.at, w.token);
    return;
  }
  db()
    .prepare(
      `update builders_list set rechecked_at = @at, next_check_at = @next, recheck_error = @error,
         current_score = coalesce(@score, current_score), snapshot_json = coalesce(@snapshot, snapshot_json), last_json = @last,
         base_head_sha = coalesce(base_head_sha, @sha), base_contributors = coalesce(base_contributors, @contributors),
         base_mcap_usd = coalesce(base_mcap_usd, @mcap), base_liq_hype = coalesce(base_liq_hype, @liq),
         creator_peak = coalesce(@peak, creator_peak), repo_missing_since = @missing, updated_at = @at
       where token = @token`,
    )
    .run({
      token: w.token,
      at: w.at,
      next: w.nextCheckAt,
      error: w.error,
      score: w.currentScore ?? null,
      snapshot: w.snapshotJson ?? null,
      last: w.lastJson,
      sha: w.baseHeadSha ?? null,
      contributors: w.baseContributors ?? null,
      mcap: w.baseMcapUsd ?? null,
      liq: w.baseLiqHype ?? null,
      peak: w.creatorPeak ?? null,
      missing: w.repoMissingSince ?? null,
    });
}

/** "Builders List: $SYM now flagged: repo went quiet ..." as stored in the journal. */
export function journalReason(to: BuilderStatus, reason: string): string {
  return `Builders List: now ${to}${reason ? `: ${reason}` : ''}`;
}

/**
 * Changes a builder's status, atomically: the list row, the status history and
 * the journal line (decisions, stage 'builders'). Returns the history id, or
 * null when nothing changed. The status reason is updated in place when only
 * the wording changes (e.g. "no commit for 15 days" -> "16 days").
 */
export function setStatus(tokenIn: string, to: BuilderStatus, reason: string | null, at: number = now()): number | null {
  const token = tokenIn.toLowerCase();
  const row = getListed(token);
  if (!row) return null;
  const text = reason ? publicText(reason, 300) : null;
  if (row.status === to) {
    if ((row.status_reason ?? null) !== text) {
      db().prepare('update builders_list set status_reason = ?, updated_at = ? where token = ?').run(text, at, token);
    }
    return null;
  }
  let id = 0;
  db()
    .transaction(() => {
      db().prepare('update builders_list set status = ?, status_reason = ?, status_at = ?, updated_at = ? where token = ?').run(to, text, at, at, token);
      id = Number(
        db()
          .prepare('insert into builders_status (token, at, from_status, to_status, reason) values (?, ?, ?, ?, ?)')
          .run(token, at, row.status, to, text ?? (to === 'active' ? 'the earlier reasons cleared' : 'unknown')).lastInsertRowid,
      );
      db()
        .prepare(
          `insert into decisions (at, token, action, stage, reason, onchain_score, builder_score, builder_verdict, github_url, data_json, dry_run)
           values (?, ?, 'hold', 'builders', ?, ?, ?, 'ok', ?, ?, ?)`,
        )
        .run(
          at,
          token,
          journalReason(to, text ?? (to === 'active' ? 'the earlier reasons cleared' : '')),
          row.onchain_score,
          row.current_score ?? row.builder_score,
          row.github_url,
          toJson({ from: row.status, to, statusChangeId: id }),
          config.dryRun ? 1 : 0,
        );
    })
    .immediate();
  log.info('status change', { token, from: row.status, to, reason: text });
  return id;
}

/**
 * A human reset of a builder's status (removed is otherwise final): back to
 * active, re-checked at the next pass. Journaled like any status change.
 */
export function resetBuilder(tokenIn: string, note: string, at: number = now()): number | null {
  const token = tokenIn.toLowerCase();
  const row = getListed(token);
  if (!row) return null;
  const id = setStatus(token, 'active', `reset by a human: ${note || 'no note'}`, at);
  db().prepare('update builders_list set next_check_at = ?, repo_missing_since = null, last_json = null where token = ?').run(at, token);
  return id;
}

/** Status history, newest first, for the given tokens (all when null). */
export function statusHistory(tokens: string[] | null, perToken = 10): Map<string, StatusChangeRow[]> {
  const rows = (
    tokens === null
      ? db().prepare('select * from builders_status order by id desc').all()
      : db()
          .prepare('select * from builders_status where token in (select value from json_each(?)) order by id desc')
          .all(JSON.stringify(tokens.map((t) => t.toLowerCase())))
  ) as StatusChangeRow[];
  const out = new Map<string, StatusChangeRow[]>();
  for (const r of rows) {
    const list = out.get(r.token) ?? [];
    if (list.length < perToken) list.push(r);
    out.set(r.token, list);
  }
  return out;
}

/** Status changes not posted yet, oldest first, at most `limit`, newer than `sinceSec`. */
export function unpostedChanges(sinceSec: number, limit: number): StatusChangeRow[] {
  return db()
    .prepare('select * from builders_status where posted_at is null and at >= ? order by id limit ?')
    .all(sinceSec, limit) as StatusChangeRow[];
}

export function markPosted(id: number, at: number, note: string | null): void {
  db().prepare('update builders_status set posted_at = ?, post_note = ? where id = ?').run(at, note, id);
}

/** Changes that waited longer than `beforeSec` without a post: closed out, never posted late. */
export function expireUnposted(beforeSec: number, at: number): number {
  return db().prepare(`update builders_status set posted_at = ?, post_note = 'expired: not posted within 24 h' where posted_at is null and at < ?`).run(at, beforeSec)
    .changes;
}

/** Builders List status per token (lowercase), only for listed tokens. */
export function builderListStatuses(tokens: string[]): Map<string, { status: BuilderStatus; reason: string | null }> {
  const out = new Map<string, { status: BuilderStatus; reason: string | null }>();
  if (!tokens.length) return out;
  const rows = db()
    .prepare('select token, status, status_reason from builders_list where token in (select value from json_each(?))')
    .all(JSON.stringify([...new Set(tokens.map((t) => t.toLowerCase()))])) as Array<{ token: string; status: string; status_reason: string | null }>;
  for (const r of rows) if (isBuilderStatus(r.status)) out.set(r.token, { status: r.status, reason: r.status_reason });
  return out;
}

/**
 * Lists every stored verified builder that is not on the list yet (on-chain pass,
 * verdict ok, a GitHub link), with its baselines. The builder check lists a
 * builder the moment it passes; this catches anything that slipped (a failed
 * insert, an older database). Returns how many were added.
 */
export function syncBuildersList(at: number = now()): number {
  const missing = db()
    .prepare(
      `select s.token from signals s
       where s.onchain_status = 'pass' and s.builder_verdict = 'ok' and coalesce(s.github_url, '') <> ''
         and not exists (select 1 from builders_list b where b.token = s.token)`,
    )
    .all() as Array<{ token: string }>;
  let added = 0;
  for (const r of missing) if (listBuilder(r.token, at)) added += 1;
  // Rows the database migration listed have no baselines yet: take them from the stored scan
  // (the listing), before a first re-check would take today's numbers instead.
  const bare = db()
    .prepare(
      `select b.token, s.checks_json, s.raw_json, s.builder_facts from builders_list b join signals s on s.token = b.token
       where b.rechecked_at is null and (b.creator is null or b.base_mcap_usd is null or b.base_contributors is null or b.snapshot_json is null)`,
    )
    .all() as Array<{ token: string; checks_json: string | null; raw_json: string | null; builder_facts: string | null }>;
  for (const r of bare) {
    const base = listingBaselines(r.token, r);
    db()
      .prepare(
        `update builders_list set base_head_sha = coalesce(base_head_sha, ?), base_contributors = coalesce(base_contributors, ?),
           base_mcap_usd = coalesce(base_mcap_usd, ?), base_liq_hype = coalesce(base_liq_hype, ?), creator = coalesce(creator, ?),
           creator_peak = coalesce(creator_peak, ?), snapshot_json = coalesce(snapshot_json, ?),
           x_url = coalesce(x_url, ?) where token = ?`,
      )
      .run(base.headSha, base.contributors, base.mcapUsd, base.liqHype, base.creator, base.creatorPeak, storedSnapshot(r.builder_facts), storedTokenFacts(r.token).xUrl, r.token);
  }
  return added;
}
