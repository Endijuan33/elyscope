/**
 * Phase 1b: the GitHub / builder check. Runs ONLY for a token whose stored
 * on-chain status is 'pass' (never for refused or skip), finds the repo,
 * reads it through the cached GitHub API, scores it and saves everything on
 * the signals row (github_url, github_source, github_others, builder_score,
 * builder_verdict, builder_reasons, builder_facts, builder_checked_at).
 * Sends nothing, posts nothing, and never runs any fetched code.
 *
 * Verdicts: ok / weak (scored), red_flag (capped score), none (no GitHub link
 * found: score NULL, not a fail), unknown (link found but GitHub could not be
 * read, or no GITHUB_TOKEN: score NULL, never invented).
 */
import type { Address } from '../config.js';
import { now } from '../db.js';
import { errMsg, logger } from '../log.js';
import * as api from '../montra/api.js';
import type { ApiLinks } from '../montra/api.js';
import { getLaunch, getSignal, saveBuilder, type BuilderRecord } from '../scan/store.js';
import { evaluateBuilder, isSharedHost, type BuilderContext, type TokenLinkLevel } from './checks.js';
import { collectFacts, listOwnerRepos, type BuilderFacts } from './collect.js';
import { discoverRepo, projectWebsite, type Discovery, type PageFetcher } from './discover.js';
import { fetchPublicText } from './safeFetch.js';
import { GithubError, githubState, githubToken } from './github.js';
import { pickBest, siteEvidence, type RepoRef, type SiteEvidence } from './links.js';
import { collectLarpFacts } from './larp.js';
import { listBuilder } from './list.js';
import { scoreBuilder, type BuilderVerdict } from './score.js';
import { buildSnapshot } from './snapshot.js';

const log = logger('builder');

export interface BuilderOutcome {
  verdict: BuilderVerdict;
  score: number | null;
  reasons: string[];
  githubUrl: string | null;
  githubSource: string | null;
  githubOthers: string[];
  /** A transient failure: the scanner retries later. */
  retryable: boolean;
}

export interface BuilderOptions {
  /** The token's API detail (links), when the caller already has it. */
  card?: api.ApiToken | null;
  fetchPage?: PageFetcher;
  nowSec?: number;
}

let warnedNoToken = false;

function previousAttempts(facts: string | null): number {
  try {
    const n = (JSON.parse(facts ?? '{}') as { attempts?: unknown }).attempts;
    return typeof n === 'number' ? n : 0;
  } catch {
    return 0;
  }
}

function discoveryFacts(d: Discovery): Record<string, unknown> {
  return { log: d.log, source: d.source, chosen: d.chosen?.url ?? null, owner: d.owner?.url ?? null, others: d.others, link: d.chosen?.raw ?? d.owner?.raw ?? null };
}

function factsSummary(f: BuilderFacts): Record<string, unknown> {
  return {
    repoStatus: f.repoStatus,
    repo: f.repo,
    commits: f.commits
      ? { sampled: f.commits.items.length, lastPage: f.commits.lastPage, newest: f.commits.items[0]?.committerDate ?? null, headSha: f.commits.items[0]?.sha ?? null }
      : null,
    contributors: f.contributors?.slice(0, 10) ?? null,
    users: f.users,
    readme: f.readme ? { size: f.readme.size } : null,
    readmeStatus: f.readmeStatus,
    tree: f.tree ? { entries: f.tree.entries.length, truncated: f.tree.truncated } : null,
    treeStatus: f.treeStatus,
    releases: f.releases?.length ?? null,
    ci: f.ci,
    compare: f.compare,
    owner: f.owner ? { login: f.owner.login, type: f.owner.type, createdAt: f.owner.createdAt } : null,
    issues: f.issues ? f.issues.length : null,
    languages: f.languages ? Object.keys(f.languages).length : null,
    pushes: f.pushes ? { seen: f.pushes.items.length, truncated: f.pushes.truncated } : null,
    failed: f.failed,
  };
}

/**
 * What the agent's real-builder buy gate reads (src/agent/gate.ts realBuilderGate),
 * stored as builder_facts.evidence: the strong match, the owner account and
 * whether a fork has real work of its own.
 */
export interface BuyEvidence {
  /** The project acknowledges the token (see tokenLink in checks.ts); the one-way signs alone are not enough. */
  strongMatch: boolean;
  strongWhy: string[];
  /** acknowledged / claimed / conflict / unknown. */
  tokenLink: TokenLinkLevel;
  /** One-way signs: the token points at the project. */
  claimed: string[];
  ownerLogin: string | null;
  ownerType: 'user' | 'org' | null;
  /** ISO time the GitHub owner account was created, null when unknown. */
  ownerCreatedAt: string | null;
  fork: boolean;
  /** False for a fork without enough own commits (fewer than 10). */
  forkOk: boolean;
  /** The first LARP reason ("LARP: README only, no code"), null when the repo shows no LARP sign. */
  larp: string | null;
}

export function buyEvidence(f: BuilderFacts, checks: ReturnType<typeof evaluateBuilder>): BuyEvidence {
  const m = checks.matches.value as { strong?: unknown; strongWhy?: unknown; tokenLink?: unknown; claimed?: unknown } | null;
  const level = m && typeof m.tokenLink === 'string' ? (m.tokenLink as TokenLinkLevel) : 'unknown';
  const o = f.owner ?? null;
  return {
    strongMatch: checks.matches.pass === true && !!m && m.strong === true,
    strongWhy: m && Array.isArray(m.strongWhy) ? m.strongWhy.map(String) : [],
    tokenLink: level,
    claimed: m && Array.isArray(m.claimed) ? m.claimed.map(String) : [],
    ownerLogin: o?.login ?? null,
    ownerType: o ? (o.type === 'Organization' ? 'org' : 'user') : null,
    ownerCreatedAt: o?.createdAt || null,
    fork: f.repo?.fork === true,
    forkOk: !(f.repo?.fork === true && checks.fork.pass !== true),
    larp: checks.larp.red ? checks.larp.reason : null,
  };
}

/** Resolves a profile-only link to the owner's repo that best matches the project. */
async function resolveOwner(owner: RepoRef, d: Discovery): Promise<RepoRef | null> {
  const repos = await listOwnerRepos(owner.owner);
  if (!repos) return null;
  const candidates = repos
    .filter((r) => !r.fork && !r.archived)
    .map((r): RepoRef => ({ owner: owner.owner, repo: r.name, url: `https://github.com/${owner.owner}/${r.name}`, source: `${owner.source} (profile)`, raw: owner.raw }));
  if (!candidates.length) return null;
  // listOwnerRepos is most recently pushed first, so a tie keeps the most active repo
  return pickBest(candidates, d.ids).best;
}

/** What the link-based builder check needs: the project's name, symbol and published links. */
export interface BuilderInput {
  name: string | null;
  symbol: string | null;
  links: ApiLinks | null;
  /** Unix seconds of the launch, null when unknown. */
  launchedAt: number | null;
  /** The token contract address, when it has one (a repo that names it is a strong match). */
  token?: string | null;
  /** The wallet that launched the token, when known (a repo or website that names it vouches for the launch). */
  creator?: string | null;
}

/**
 * What the project's website says about token contracts. The page discovery
 * already read is reused; otherwise it is read once here. Null for no website,
 * a shared host (a market, an explorer, a link page), a link that already
 * carries an address (a token page, not a project page) or an unreadable page.
 */
async function readSite(site: URL | null, d: Discovery | null, ids: { name: string | null; symbol: string | null }, fetchPage: PageFetcher): Promise<SiteEvidence | null> {
  if (!site) return null;
  const host = site.hostname.toLowerCase().replace(/^www\./, '');
  if (isSharedHost(host) || /0x[0-9a-fA-F]{40}/.test(site.pathname + site.search + site.hash)) return null;
  let page = d?.sitePage ?? null;
  if (!page) {
    const p = await fetchPage(site.toString()).catch(() => null);
    page = p && p.ok ? { url: p.url, text: p.text } : null;
  }
  return page ? siteEvidence(page.url, page.text, ids) : null;
}

/** A builder outcome with the facts to store next to it. */
export interface BuilderResult {
  outcome: BuilderOutcome;
  facts: Record<string, unknown>;
}

/**
 * The builder check on a project's links, with no database access: discovery,
 * the GitHub facts, the checks and the score. The Montra path (runBuilderCheck)
 * and the Hyperliquid watcher (src/hl) both use it and store the result in
 * their own tables. Never runs fetched code. Throws only on a programming error.
 */
export async function checkBuilderLinks(input: BuilderInput, opts: { fetchPage?: PageFetcher; nowSec?: number } = {}): Promise<BuilderResult> {
  const at = opts.nowSec ?? now();
  const done = (outcome: BuilderOutcome, facts: Record<string, unknown>): BuilderResult => ({ outcome, facts });

  const d = await discoverRepo({ name: input.name, symbol: input.symbol, links: input.links }, opts.fetchPage);
  const discovery = discoveryFacts(d);
  const site = projectWebsite(input.links?.website);
  const ctx: BuilderContext = {
    ...d.ids,
    launchedAt: input.launchedAt,
    nowSec: at,
    websiteHost: site ? site.hostname.replace(/^www\./, '') : null,
    tokenAddress: input.token ? input.token.toLowerCase() : null,
    linkSource: null,
    claims: input.links?.description ? input.links.description.slice(0, 2000) : null,
    creatorAddress: input.creator ? input.creator.toLowerCase() : null,
    site: null,
  };

  if (!d.chosen && !d.owner) {
    if (d.websiteTransient) {
      return done(
        { verdict: 'unknown', score: null, reasons: ['no GitHub link found yet: website not readable'], githubUrl: null, githubSource: null, githubOthers: d.others, retryable: true },
        { discovery },
      );
    }
    const xNote = d.log.includes('x bio not readable') ? ' (x bio not readable)' : '';
    return done(
      { verdict: 'none', score: null, reasons: [`no GitHub link found${xNote}`], githubUrl: null, githubSource: null, githubOthers: d.others, retryable: false },
      { discovery },
    );
  }

  const link = (d.chosen ?? d.owner)!;
  const base = { githubUrl: link.url, githubSource: link.source, githubOthers: d.others };
  if (!githubToken()) {
    if (!warnedNoToken) {
      warnedNoToken = true;
      log.warn('github skipped: no token (set GITHUB_TOKEN, a read-only public-repo token)');
    }
    return done({ ...base, verdict: 'unknown', score: null, reasons: ['github skipped: no token'], retryable: false }, { discovery });
  }

  try {
    let repoRef = d.chosen;
    if (!repoRef && d.owner) {
      repoRef = await resolveOwner(d.owner, d);
      if (!repoRef) {
        return done(
          { ...base, verdict: 'red_flag', score: 0, reasons: ['GitHub profile has no public repos'], retryable: false },
          { discovery, ownerRepos: 0 },
        );
      }
    }
    const ref = repoRef!;
    ctx.linkSource = ref.source;
    ctx.site = await readSite(site, d, { name: input.name, symbol: input.symbol }, opts.fetchPage ?? fetchPublicText);
    const facts = await collectFacts(ref.owner, ref.repo!);
    const out = { githubUrl: ref.url, githubSource: ref.source, githubOthers: d.others };
    const core = facts.repo && (facts.commits === null || facts.contributors === null || facts.tree === null) && facts.failed.length;
    if ((!facts.repo && ![404, 410, 451].includes(facts.repoStatus)) || core) {
      return done(
        { ...out, verdict: 'unknown', score: null, reasons: [`github API failed: ${facts.failed[0] ?? `HTTP ${facts.repoStatus}`}`], retryable: true },
        { discovery, facts: factsSummary(facts) },
      );
    }
    // LARP: the obvious upstream (package.json, README) compared file by file; unknown on any failure.
    // The page the repo names as its homepage, when it is not the website already read.
    const home = projectWebsite(facts.repo?.homepage);
    if (home && home.hostname.replace(/^www\./, '') !== ctx.websiteHost && home.hostname.replace(/^www\./, '') !== ctx.site?.host) {
      ctx.homepageSite = await readSite(home, null, { name: input.name, symbol: input.symbol }, opts.fetchPage ?? fetchPublicText);
    }
    const larp = await collectLarpFacts(facts).catch(() => null);
    const checks = evaluateBuilder(facts, ctx, larp);
    const s = scoreBuilder(checks);
    return done({ ...out, verdict: s.verdict, score: s.score, reasons: s.reasons, retryable: false }, {
      discovery,
      context: ctx,
      facts: factsSummary(facts),
      checks,
      evidence: buyEvidence(facts, checks),
      larp: { hits: (checks.larp.value as { hits?: unknown } | null)?.hits ?? [], upstream: larp?.upstream?.fullName ?? null, packageName: larp?.packageName ?? null },
      snapshot: buildSnapshot(facts, at),
      github: githubState(),
    });
  } catch (e) {
    const ge = e instanceof GithubError ? e : null;
    const reason = ge ? ge.message : `github check failed: ${errMsg(e)}`;
    if (!ge) log.error('builder check error', { project: input.symbol ?? input.name, error: errMsg(e) });
    return done({ ...base, verdict: 'unknown', score: null, reasons: [reason], retryable: ge ? ge.retryable : true }, { discovery });
  }
}

/**
 * Stores a builder result on the signals row (attempts counted) and lists a
 * verified builder (on-chain pass, verdict ok, GitHub link, confirmed by the
 * project: src/builder/list.ts) on the Builders List once.
 */
export function storeBuilderResult(token: string, r: BuilderResult, at: number, attempts: number): BuilderOutcome {
  const o = r.outcome;
  const rec: BuilderRecord = {
    githubUrl: o.githubUrl,
    githubSource: o.githubSource,
    githubOthers: o.githubOthers,
    score: o.score,
    verdict: o.verdict,
    reasons: o.reasons,
    facts: { ...r.facts, retryable: o.retryable, attempts },
    at,
  };
  saveBuilder(token, rec);
  if (o.verdict === 'ok' && o.githubUrl) {
    try {
      listBuilder(token, at);
    } catch (e) {
      log.error('builders list insert failed', { token, error: errMsg(e) });
    }
  }
  return o;
}

/**
 * The builder check of a stored token (its Montra links read again), with
 * nothing stored: runBuilderCheck stores it, the late-confirmation re-checks
 * (src/builder/confirm.ts) decide themselves what to keep.
 */
export async function checkStoredToken(tokenIn: Address | string, opts: BuilderOptions = {}): Promise<BuilderResult> {
  const token = tokenIn.toLowerCase();
  const at = opts.nowSec ?? now();
  const launch = getLaunch(token);
  let card = opts.card ?? null;
  if (!card || !card.links) {
    try {
      card = (await api.getToken(token as Address)) ?? card;
    } catch (e) {
      log.warn('getToken failed', { token, error: errMsg(e) });
    }
  }
  if (!card) {
    return {
      outcome: { verdict: 'unknown', score: null, reasons: ['token links unavailable (Montra API)'], githubUrl: null, githubSource: null, githubOthers: [], retryable: true },
      facts: { stage: 'links' },
    };
  }
  return checkBuilderLinks(
    { name: card.name, symbol: card.symbol, links: card.links, launchedAt: launch?.launched_at ?? card.launchedAt ?? null, token, creator: launch?.creator ?? card.creator ?? null },
    { fetchPage: opts.fetchPage, nowSec: at },
  );
}

export async function runBuilderCheck(tokenIn: Address | string, opts: BuilderOptions = {}): Promise<BuilderOutcome> {
  const token = tokenIn.toLowerCase();
  const sig = getSignal(token);
  if (!sig || sig.onchain_status !== 'pass') {
    throw new Error(`builder check refused: on-chain status is ${sig?.onchain_status ?? 'missing'}, it runs only after a pass`);
  }
  const at = opts.nowSec ?? now();
  const attempts = previousAttempts(sig.builder_facts) + 1;
  const r = await checkStoredToken(token, { ...opts, nowSec: at });
  return storeBuilderResult(token, r, at, attempts);
}

/** How many builder checks a stored row already counts (builder_facts.attempts). */
export function builderAttempts(facts: string | null): number {
  return previousAttempts(facts);
}
