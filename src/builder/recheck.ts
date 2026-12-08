/**
 * Scheduled re-checks of the Elysium Builders List (run by the jobs service,
 * src/jobs/service.ts, every tick with a small budget). Each listed builder is
 * re-checked every risk.builders.recheckHours: the builder check runs again on
 * its stored repo (no discovery, nothing fetched from the project's site), the
 * repo snapshot is refreshed, and the on-chain facts are read again (market
 * cap, HYPE in the pool, the dev wallet's balance). Read-only: no key, no
 * transaction, nothing from the repo is ever run.
 *
 *   flagged  repo went quiet (no commit for quietDays after the listing),
 *            contributors dropped, repo made private or deleted, the builder
 *            score fell under the ok threshold, the dev wallet sold more than
 *            devSellFlagPct of its tokens, or the market cap fell more than
 *            mcapDropFlagPct from the listing
 *   removed  repo deleted (missing for 7 days) or history rewritten to hide
 *            code, the dev wallet sold more than devSellRemovePct, liquidity
 *            pulled, or the market cap fell more than mcapDropRemovePct
 *   active   again once every reason has cleared ('removed' never comes back
 *            on its own: only a human reset, scripts/builders-reset.ts)
 *
 * A fact that cannot be read is unknown, never zero: its rules keep what the
 * last re-check found, and a GitHub failure retries in 30 minutes. Calls per
 * re-check: see the README (Builders List). Status changes go to the journal
 * and to the Telegram bot subscribers as a "Builders List update".
 */
import type { Address } from '../config.js';
import { db, now, toJson } from '../db.js';
import { errMsg, logger } from '../log.js';
import * as api from '../montra/api.js';
import { tokenBalance } from '../montra/pool.js';
import { publish } from '../posting/index.js';
import { loadRisk, buildersConfig, type BuildersConfig } from '../risk.js';
import { evaluateBuilder, type BuilderContext } from './checks.js';
import { collectFacts, isBotLogin, type BuilderFacts } from './collect.js';
import { ghGet, GithubError, githubState, githubToken } from './github.js';
import {
  dueBuilders,
  expireUnposted,
  syncBuildersList,
  getListed,
  markPosted,
  saveRecheck,
  setStatus,
  statusHistory,
  storedHumanContributors,
  unpostedChanges,
  type BuilderListRow,
  type BuilderStatus,
} from './list.js';
import { BUILDER_SCORE, scoreBuilder } from './score.js';
import { buildSnapshot } from './snapshot.js';

const log = logger('builders.recheck');

const DAY = 86_400;

export const RECHECK_RULES = {
  /** A repo missing this long after the first re-check that missed it counts as deleted (removed). */
  repoGoneRemoveSec: 7 * DAY,
  /** Liquidity counts as pulled when the HYPE in the pool is under this share of the listing (rug). */
  liquidityPulledShare: 0.02,
  /** A GitHub or API failure retries this soon instead of a full interval later. */
  retrySec: 30 * 60,
  /** Re-checks per jobs tick (every 30 s): at most 240 an hour. */
  perTick: 2,
  /** No re-check while the GitHub token has fewer requests left this hour: the scanner's new checks come first. */
  minGithubRemaining: 1000,
  /** Status changes older than this are not posted any more. */
  postMaxAgeSec: DAY,
  /** Posts per jobs tick. */
  postsPerTick: 3,
} as const;

export type ReasonGroup = 'github' | 'market' | 'dev';

export interface RecheckReason {
  group: ReasonGroup;
  level: 'flag' | 'remove';
  key: string;
  text: string;
}

/** What one re-check read. A group that could not be read is null (unknown). */
export interface RecheckFacts {
  github: {
    missing: boolean;
    private: boolean;
    /** Unix seconds of the newest commit, null when unknown. */
    lastCommitAt: number | null;
    contributors: number | null;
    verdict: 'ok' | 'weak' | 'red_flag';
    score: number;
    reasons: string[];
    /** True when the commit the builder was listed with is no longer in the history. */
    historyRewritten: boolean | null;
    headSha: string | null;
  } | null;
  market: { mcapUsd: number | null; liqHype: number | null } | null;
  dev: { balance: bigint | null } | null;
}

export interface RecheckInput {
  cfg: BuildersConfig;
  nowSec: number;
  listedAt: number;
  facts: RecheckFacts;
  repoMissingSince: number | null;
  baseContributors: number | null;
  baseMcapUsd: number | null;
  baseLiqHype: number | null;
  baseHeadSha: string | null;
  creatorPeak: bigint | null;
  /** What the last re-check found, kept for the groups this one could not read. */
  previous: RecheckReason[];
}

export interface RecheckVerdict {
  status: BuilderStatus;
  reasons: RecheckReason[];
  /** The plain status reason: the reasons of the deciding level, joined. Null while active. */
  reasonText: string | null;
}


/** Pure: the reasons and the status a re-check's facts lead to (before the "removed is final" rule). */
export function evaluateRecheck(i: RecheckInput): RecheckVerdict {
  const out: RecheckReason[] = [];
  const keep = (g: ReasonGroup): void => {
    for (const r of i.previous) if (r.group === g) out.push(r);
  };

  const gh = i.facts.github;
  if (!gh) keep('github');
  else if (gh.missing) {
    const since = i.repoMissingSince ?? i.nowSec;
    if (i.nowSec - since >= RECHECK_RULES.repoGoneRemoveSec) {
      out.push({ group: 'github', level: 'remove', key: 'repo_deleted', text: `repo deleted (missing for ${Math.round((i.nowSec - since) / DAY)} days)` });
    } else {
      out.push({ group: 'github', level: 'flag', key: 'repo_gone', text: 'repo made private or deleted' });
    }
  } else if (gh.private) {
    out.push({ group: 'github', level: 'flag', key: 'repo_private', text: 'repo made private' });
  } else {
    if (gh.historyRewritten) {
      const sha = i.baseHeadSha ? ` (commit ${i.baseHeadSha.slice(0, 7)} is gone)` : '';
      out.push({ group: 'github', level: 'remove', key: 'history_rewritten', text: `repo history rewritten to hide code${sha}` });
    }
    const quietFrom = Math.max(gh.lastCommitAt ?? 0, i.listedAt);
    const quietDays = Math.floor((i.nowSec - quietFrom) / DAY);
    if (gh.lastCommitAt !== null && i.nowSec - quietFrom >= i.cfg.quietDays * DAY) {
      out.push({ group: 'github', level: 'flag', key: 'quiet', text: `repo went quiet: no commit for ${quietDays} days` });
    }
    if (i.baseContributors !== null && gh.contributors !== null && gh.contributors < i.baseContributors) {
      out.push({ group: 'github', level: 'flag', key: 'contributors', text: `contributors dropped from ${i.baseContributors} to ${gh.contributors}` });
    }
    if (gh.verdict !== 'ok') {
      const text =
        gh.verdict === 'red_flag'
          ? `builder red flag: ${gh.reasons[0] ?? 'see the builder check'}`
          : `builder score fell to ${gh.score} (under ${BUILDER_SCORE.ok})`;
      out.push({ group: 'github', level: 'flag', key: 'score', text });
    }
  }

  const m = i.facts.market;
  if (!m) keep('market');
  else {
    let marketRemoved = false;
    if (i.baseLiqHype !== null && i.baseLiqHype > 0 && m.liqHype !== null && m.liqHype <= i.baseLiqHype * RECHECK_RULES.liquidityPulledShare) {
      out.push({ group: 'market', level: 'remove', key: 'liquidity', text: 'liquidity pulled from the pool' });
      marketRemoved = true;
    }
    if (i.baseMcapUsd !== null && i.baseMcapUsd > 0 && m.mcapUsd !== null) {
      const drop = (1 - m.mcapUsd / i.baseMcapUsd) * 100;
      if (drop > i.cfg.mcapDropRemovePct) {
        out.push({ group: 'market', level: 'remove', key: 'mcap', text: `market cap down ${Math.round(drop)}% since listing` });
      } else if (drop > i.cfg.mcapDropFlagPct && !marketRemoved) {
        out.push({ group: 'market', level: 'flag', key: 'mcap', text: `market cap down ${Math.round(drop)}% since listing` });
      }
    }
  }

  const d = i.facts.dev;
  if (!d) keep('dev');
  else if (d.balance !== null && i.creatorPeak !== null && i.creatorPeak > 0n) {
    const peak = d.balance > i.creatorPeak ? d.balance : i.creatorPeak;
    const sold = Number(((peak - d.balance) * 10_000n) / peak) / 100;
    if (sold > i.cfg.devSellRemovePct) out.push({ group: 'dev', level: 'remove', key: 'dev_sold', text: `dev wallet sold ${Math.round(sold)}% of its tokens` });
    else if (sold > i.cfg.devSellFlagPct) out.push({ group: 'dev', level: 'flag', key: 'dev_sold', text: `dev wallet sold ${Math.round(sold)}% of its tokens` });
  }

  const removed = out.filter((r) => r.level === 'remove');
  const flagged = out.filter((r) => r.level === 'flag');
  if (removed.length) return { status: 'removed', reasons: out, reasonText: removed.map((r) => r.text).slice(0, 3).join('; ') };
  if (flagged.length) return { status: 'flagged', reasons: out, reasonText: flagged.map((r) => r.text).slice(0, 3).join('; ') };
  return { status: 'active', reasons: out, reasonText: null };
}

// ---------------------------------------------------------------------------
// reading the facts

export interface RecheckDeps {
  collect(owner: string, repo: string): Promise<BuilderFacts>;
  /** 'kept' when `base` is still an ancestor of `head`, 'rewritten' when it is not (or is gone), null when unknown. */
  compareHistory(owner: string, repo: string, base: string, head: string): Promise<'kept' | 'rewritten' | null>;
  market(token: string): Promise<{ mcapUsd: number | null; liqHype: number | null } | null>;
  creatorBalance(token: string, creator: string): Promise<bigint | null>;
  publish: typeof publish;
}

const enc = encodeURIComponent;

export const defaultDeps: RecheckDeps = {
  collect: collectFacts,
  async compareHistory(owner, repo, base, head) {
    const r = await ghGet<{ status: string }>(`/repos/${enc(owner)}/${enc(repo)}/compare/${enc(base)}...${enc(head)}`, {
      trim: (b) => ({ status: (b as { status?: unknown }).status ?? null }),
    });
    if (r.status === 404) return 'rewritten';
    if (r.status !== 200 || !r.body) return null;
    if (r.body.status === 'ahead' || r.body.status === 'identical') return 'kept';
    if (r.body.status === 'behind' || r.body.status === 'diverged') return 'rewritten';
    return null;
  },
  async market(token) {
    const [card, liq] = await Promise.all([api.getToken(token as Address), api.getLiquidity(token as Address)]);
    if (!card && !liq) return null;
    const reserve = liq?.quoteReserve && /^\d+$/.test(liq.quoteReserve) ? Number(BigInt(liq.quoteReserve) / 10n ** 12n) / 1e6 : null;
    return { mcapUsd: card?.marketCapUsd ?? null, liqHype: reserve };
  },
  async creatorBalance(token, creator) {
    try {
      return await tokenBalance(token as Address, creator as Address);
    } catch {
      return null;
    }
  },
  publish,
};

function repoOf(url: string): { owner: string; repo: string } | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/?$/.exec(url);
  return m ? { owner: m[1]!, repo: m[2]! } : null;
}

const ts = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

interface StoredSignal {
  name: string | null;
  symbol: string | null;
  github_source: string | null;
  builder_facts: string | null;
}

function storedContext(sig: StoredSignal | undefined, token: string, nowSec: number): BuilderContext {
  let c: Partial<BuilderContext> = {};
  try {
    const f = JSON.parse(sig?.builder_facts ?? '{}') as { context?: Partial<BuilderContext> };
    c = f.context ?? {};
  } catch {
    c = {};
  }
  return {
    name: c.name ?? sig?.name ?? null,
    symbol: c.symbol ?? sig?.symbol ?? null,
    handle: c.handle ?? null,
    websiteLabel: c.websiteLabel ?? null,
    launchedAt: typeof c.launchedAt === 'number' ? c.launchedAt : null,
    websiteHost: c.websiteHost ?? null,
    nowSec,
    tokenAddress: token,
    linkSource: c.linkSource ?? sig?.github_source ?? null,
    claims: c.claims ?? null,
    // What the first check read on the project's website is kept: a re-check reads GitHub only.
    creatorAddress: c.creatorAddress ?? null,
    site: c.site ?? null,
    homepageSite: c.homepageSite ?? null,
  };
}

function baselineContributors(stored: number | null, factsJson: string | null): number | null {
  const recount = storedHumanContributors(factsJson);
  if (stored === null || recount === null) return stored;
  return Math.min(stored, recount);
}

function previousReasons(lastJson: string | null): RecheckReason[] {
  try {
    const v = JSON.parse(lastJson ?? '{}') as { reasons?: unknown };
    return Array.isArray(v.reasons)
      ? v.reasons.filter(
          (r): r is RecheckReason =>
            !!r && typeof r === 'object' && typeof (r as RecheckReason).text === 'string' && ['github', 'market', 'dev'].includes((r as RecheckReason).group),
        )
      : [];
  } catch {
    return [];
  }
}

export interface RecheckOutcome {
  token: string;
  status: BuilderStatus;
  changed: boolean;
  statusChangeId: number | null;
  /** Unknown groups this time (their earlier reasons were kept). */
  unknown: ReasonGroup[];
  error: string | null;
  /** The GitHub token is rate limited: stop the pass. */
  rateLimited: boolean;
}

/** Re-checks one listed builder and stores the result (status change included). Never throws. */
export async function recheckBuilder(row: BuilderListRow, cfg: BuildersConfig, deps: RecheckDeps = defaultDeps, nowSec: number = now()): Promise<RecheckOutcome> {
  const token = row.token;
  const errors: string[] = [];
  let rateLimited = false;
  const sig = db()
    .prepare('select name, symbol, github_source, builder_facts from signals where token = ?')
    .get(token) as StoredSignal | undefined;

  // GitHub: the stored repo, no discovery.
  let github: RecheckFacts['github'] = null;
  let snapshotJson: string | null = null;
  let collected: BuilderFacts | null = null;
  const ref = repoOf(row.github_url);
  if (!ref) errors.push('stored GitHub link not usable');
  else if (!githubToken()) errors.push('github skipped: no token');
  else {
    try {
      const f = await deps.collect(ref.owner, ref.repo);
      const core = f.repo && (f.commits === null || f.contributors === null) && f.failed.length;
      if ((!f.repo && ![404, 410, 451].includes(f.repoStatus)) || core) {
        errors.push(`github API failed: ${f.failed[0] ?? `HTTP ${f.repoStatus}`}`);
      } else {
        collected = f;
        const missing = !f.repo;
        const checks = evaluateBuilder(f, storedContext(sig, token, nowSec));
        const s = scoreBuilder(checks);
        const items = f.commits?.items ?? [];
        const humanTimes = items
          .filter((c) => !isBotLogin(c.authorLogin, c.authorType))
          .map((c) => ts(c.committerDate) ?? ts(c.authorDate))
          .filter((t): t is number => t !== null);
        const headSha = items[0]?.sha ? items[0].sha.toLowerCase() : null;
        let rewritten: boolean | null = null;
        if (!missing && row.base_head_sha && headSha) {
          if (headSha === row.base_head_sha) rewritten = false;
          else {
            const h = await deps.compareHistory(ref.owner, ref.repo, row.base_head_sha, headSha);
            rewritten = h === null ? null : h === 'rewritten';
          }
        }
        github = {
          missing,
          private: f.repo?.private === true,
          lastCommitAt: humanTimes.length ? Math.max(...humanTimes) : null,
          contributors: f.contributors ? f.contributors.filter((c) => !isBotLogin(c.login, c.type)).length : null,
          verdict: s.verdict,
          score: s.score,
          reasons: s.reasons,
          historyRewritten: rewritten,
          headSha,
        };
        const snap = buildSnapshot(f, nowSec);
        snapshotJson = snap ? JSON.stringify(snap) : null;
      }
    } catch (e) {
      const ge = e instanceof GithubError ? e : null;
      if (ge?.kind === 'rate_limited') rateLimited = true;
      errors.push(ge ? ge.message : `github re-check failed: ${errMsg(e)}`);
    }
  }

  // On chain: market cap, HYPE in the pool, the dev wallet.
  let market: RecheckFacts['market'] = null;
  try {
    market = await deps.market(token);
    if (market && market.mcapUsd === null && market.liqHype === null) market = null;
  } catch (e) {
    errors.push(`market read failed: ${errMsg(e)}`);
  }
  if (!market) errors.push('market cap and liquidity unknown');
  let dev: RecheckFacts['dev'] = null;
  if (row.creator) {
    const bal = await deps.creatorBalance(token, row.creator).catch(() => null);
    dev = bal === null ? null : { balance: bal };
    if (bal === null) errors.push('dev wallet balance unknown');
  }

  const peakIn = row.creator_peak && /^\d+$/.test(row.creator_peak) ? BigInt(row.creator_peak) : null;
  const facts: RecheckFacts = { github, market, dev };
  const missingSince = github ? (github.missing ? (row.repo_missing_since ?? nowSec) : null) : row.repo_missing_since;
  const v = evaluateRecheck({
    cfg,
    nowSec,
    listedAt: row.listed_at,
    facts,
    repoMissingSince: missingSince,
    // The baseline as it is counted today: coding-agent accounts (claude, codex) were once counted as
    // contributors, and a listing made then must not look like its contributors dropped.
    baseContributors: baselineContributors(row.base_contributors, sig?.builder_facts ?? null),
    baseMcapUsd: row.base_mcap_usd,
    baseLiqHype: row.base_liq_hype,
    baseHeadSha: row.base_head_sha,
    creatorPeak: peakIn,
    previous: previousReasons(row.last_json),
  });
  const unknown: ReasonGroup[] = [...(github ? [] : ['github' as const]), ...(market ? [] : ['market' as const]), ...(dev || !row.creator ? [] : ['dev' as const])];

  const balance = dev?.balance ?? null;
  const peak = balance !== null && (peakIn === null || balance > peakIn) ? balance : peakIn;
  const githubFailed = !github;
  saveRecheck({
    token,
    at: nowSec,
    nextCheckAt: nowSec + (githubFailed ? RECHECK_RULES.retrySec : Math.round(cfg.recheckHours * 3600)),
    error: errors.length ? errors.slice(0, 3).join('; ').slice(0, 300) : null,
    currentScore: github && !github.missing ? github.score : null,
    snapshotJson,
    lastJson: toJson({
      at: nowSec,
      reasons: v.reasons,
      unknown,
      github: github ? { ...github, reasons: github.reasons.slice(0, 4) } : null,
      market,
      devBalance: balance,
      githubRequests: githubState().requests,
      repoStatus: collected?.repoStatus ?? null,
    }),
    // Baselines that were unknown at listing are set by the first re-check that reads them.
    baseHeadSha: github?.headSha ?? null,
    baseContributors: github?.contributors ?? null,
    baseMcapUsd: market?.mcapUsd ?? null,
    baseLiqHype: market?.liqHype ?? null,
    creatorPeak: peak === null ? null : peak.toString(),
    repoMissingSince: missingSince,
  });

  // 'removed' is final unless a human resets it.
  const current = getListed(token)?.status ?? row.status;
  if (current === 'removed') {
    return { token, status: 'removed', changed: false, statusChangeId: null, unknown, error: errors[0] ?? null, rateLimited };
  }
  const id = setStatus(token, v.status, v.reasonText, nowSec);
  return { token, status: v.status, changed: id !== null, statusChangeId: id, unknown, error: errors[0] ?? null, rateLimited };
}

// ---------------------------------------------------------------------------
// posting

/** Posts the pending status changes (oldest first) as "Builders List update" messages. Never throws. */
export async function postStatusChanges(deps: Pick<RecheckDeps, 'publish'> = defaultDeps, nowSec: number = now()): Promise<number> {
  expireUnposted(nowSec - RECHECK_RULES.postMaxAgeSec, nowSec);
  let posted = 0;
  for (const c of unpostedChanges(nowSec - RECHECK_RULES.postMaxAgeSec, RECHECK_RULES.postsPerTick)) {
    const row = getListed(c.token);
    if (!row) {
      markPosted(c.id, nowSec, 'skipped: not on the list');
      continue;
    }
    // Dedupe: the same status and reason already went out for this token in the last 24 h.
    const earlier = (statusHistory([c.token], 50).get(c.token) ?? []).find(
      (x) => x.id !== c.id && x.posted_at !== null && x.post_note === 'posted' && x.to_status === c.to_status && x.reason === c.reason && c.at - x.at < RECHECK_RULES.postMaxAgeSec,
    );
    if (earlier) {
      markPosted(c.id, nowSec, `skipped: same update posted (change ${earlier.id})`);
      continue;
    }
    const r = await deps.publish('builders', `builders:${c.token}:${c.id}`, {
      token: c.token as Address,
      name: row.name,
      symbol: row.symbol,
      from: c.from_status,
      to: c.to_status,
      reason: c.reason,
      githubUrl: row.github_url,
    });
    if (r.posted) {
      markPosted(c.id, nowSec, 'posted');
      posted += 1;
    } else if (r.reason && /rate limited/i.test(r.reason)) {
      break; // try again next tick
    } else if (r.reason === 'duplicate') {
      markPosted(c.id, nowSec, 'posted');
    } else if (r.reason && /not configured|backing off|error/i.test(r.reason)) {
      break;
    } else {
      markPosted(c.id, nowSec, `not posted: ${(r.reason ?? 'unknown').slice(0, 120)}`);
    }
  }
  return posted;
}

// ---------------------------------------------------------------------------
// the pass the jobs service runs every tick

export interface RecheckPassResult {
  checked: number;
  changed: number;
  posted: number;
  skipped: string | null;
}

let running = false;

/** Re-checks up to RECHECK_RULES.perTick due builders, then posts pending status changes. Never throws. */
export async function runBuildersRecheck(deps: RecheckDeps = defaultDeps, nowSec: number = now()): Promise<RecheckPassResult> {
  const res: RecheckPassResult = { checked: 0, changed: 0, posted: 0, skipped: null };
  if (running) return { ...res, skipped: 'already running' };
  running = true;
  try {
    let cfg: BuildersConfig;
    try {
      cfg = buildersConfig(loadRisk());
    } catch (e) {
      return { ...res, skipped: `risk config invalid: ${errMsg(e)}` };
    }
    syncBuildersList(nowSec);
    const remaining = githubState().lastRemaining;
    if (remaining !== null && remaining < RECHECK_RULES.minGithubRemaining) {
      res.skipped = `github budget low (${remaining} left this hour)`;
    } else if (Date.now() < githubState().pausedUntilMs) {
      res.skipped = 'github paused (rate limit)';
    } else {
      for (const row of dueBuilders(nowSec, RECHECK_RULES.perTick)) {
        const o = await recheckBuilder(row, cfg, deps, nowSec);
        res.checked += 1;
        if (o.changed) res.changed += 1;
        if (o.rateLimited) break;
      }
    }
    try {
      res.posted = await postStatusChanges(deps, nowSec);
    } catch (e) {
      log.error('builders posts failed', { error: errMsg(e) });
    }
    return res;
  } catch (e) {
    log.error('builders re-check failed', { error: errMsg(e) });
    return { ...res, skipped: `error: ${errMsg(e)}` };
  } finally {
    running = false;
  }
}

/** Tests only. */
export function resetRecheckStateForTest(): void {
  running = false;
}
