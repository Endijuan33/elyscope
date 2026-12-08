/**
 * Phase 1b builder checks. Each is a pure function of the collected GitHub
 * facts and the token context, returning { pass, red, value, reason }:
 *   pass true / false, or null when it does not apply or is unknown
 *   red   a red flag (fresh fork with nothing changed, single dump commit or
 *         commit burst just before launch, brand-new contributor accounts,
 *         readme-only, repo missing or clearly not this project)
 * Stars, forks and watchers are low weight and never override a red flag.
 * Nothing here runs code: "does it build" is the repo's own CI result.
 */
import { isBotLogin, type BuilderFacts, type CommitInfo } from './collect.js';
import { checkLarp, type LarpFacts } from './larp.js';
import { labelledTokenAddresses, mentions, norm, projectTerms, type ProjectIds, type SiteEvidence } from './links.js';

export type BuilderCheckName =
  | 'larp'
  | 'exists'
  | 'matches'
  | 'age'
  | 'commits'
  | 'contributors'
  | 'fork'
  | 'activity'
  | 'readme'
  | 'license'
  | 'popularity'
  | 'ci'
  | 'owner'
  | 'authors'
  | 'signed'
  | 'community'
  | 'releases';

export const BUILDER_ORDER: readonly BuilderCheckName[] = [
  'larp',
  'exists',
  'matches',
  'fork',
  'age',
  'commits',
  'contributors',
  'activity',
  'readme',
  'ci',
  'license',
  'owner',
  'authors',
  'community',
  'releases',
  'signed',
  'popularity',
];

/**
 * Score weights. The score is a share of the weights that apply, so they need
 * not sum to 100. Popularity and license are low weight on purpose.
 */
export const BUILDER_WEIGHTS: Record<BuilderCheckName, number> = {
  exists: 5,
  matches: 15,
  age: 15,
  commits: 25,
  contributors: 15,
  fork: 10,
  activity: 7,
  readme: 3,
  ci: 2,
  license: 2,
  popularity: 1,
  // LARP detection (src/builder/larp.ts) is a red flag or nothing: no weight.
  larp: 0,
  // Deeper evidence (added 2026-12-07): low weights, never a red flag on their own.
  owner: 6,
  authors: 4,
  community: 4,
  releases: 2,
  signed: 2,
};

export interface BuilderCheck {
  pass: boolean | null;
  red?: boolean;
  quality?: number;
  value: unknown;
  reason: string;
}

export type BuilderChecks = Record<BuilderCheckName, BuilderCheck>;

export interface BuilderContext extends ProjectIds {
  /** Unix seconds of the launch (TokenLaunched block time), null when unknown. */
  launchedAt: number | null;
  nowSec: number;
  websiteHost: string | null;
  /** The token contract address (lowercase); a repo that names it is a strong match. */
  tokenAddress?: string | null;
  /** Where the repo link was found ("api:website", "website:...", "x_bio:@..."); "api:" = the token's own published links. */
  linkSource?: string | null;
  /** What the token says it is (its published description): the LARP check compares the code with it. */
  claims?: string | null;
  /** The wallet that launched the token (lowercase). A repo or website that names it vouches for its launches. */
  creatorAddress?: string | null;
  /** Token contracts named on the project's own website; null or missing when no page was read. */
  site?: SiteEvidence | null;
  /** The same for the page the repo itself names as its homepage, when that is another site; null when not read. */
  homepageSite?: SiteEvidence | null;
}

export const BUILDER_RULES = {
  /** "Just before launch" for dumps, bursts and fresh forks. */
  nearLaunchDays: 14,
  freshForkDays: 7,
  youngRepoDays: 7,
  matureRepoDays: 30,
  /** Accounts created this close to the repo, with almost no public history, count as brand-new. */
  newAccountDays: 30,
  /** A history this compact (all commits inside one hour) is a burst, not work over time. */
  burstSec: 3600,
  goodCommits: 10,
  goodDays: 5,
  goodSpanDays: 14,
  /** The GitHub owner account counts fully from this age (at the check). */
  ownerMatureDays: 365,
  ownerYoungDays: 30,
  /**
   * A strong match needs the project to acknowledge the token: its repo or its
   * own website names the token address or the wallet that launched it. The
   * token's links alone prove nothing (anyone can launch a token that points at
   * a real project's website, X and repo). Owner switch: false brings back the
   * one-way match (website, X handle or owner name), which a copycat passes.
   */
  requireTokenAck: true as boolean,
  /** Commits dated more than this before the repo existed on GitHub cannot be verified and do not count. */
  preRepoGraceDays: 1,
  /** The public event feed is trusted for this many days back. */
  pushWindowDays: 30,
  /** Bulk push: commits dated on at least this many days of the window... */
  bulkCommitDays: 5,
  /** ...that arrived on at most this many push days, with at least 4 commit days per push day. */
  bulkPushDays: 2,
  /** Stars without any fork, watcher or outside issue from this count on look farmed. */
  farmedStars: 30,
  /** Padded repo: at least this many own code files... */
  paddedMinFiles: 10,
  /** ...of which this share is empty stubs or byte for byte copies of another file. */
  paddedShare: 0.5,
  stubBytes: 60,
} as const;

const DAY = 86_400;
const ts = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** "3 hours", "5 days", "4 months", "2 years". */
export function fmtDuration(sec: number): string {
  const s = Math.abs(sec);
  const unit = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (s < 3600) return unit(Math.max(1, Math.round(s / 60)), 'minute');
  if (s < 36 * 3600) return unit(Math.round(s / 3600), 'hour');
  if (s < 45 * DAY) return unit(Math.round(s / DAY), 'day');
  if (s < 548 * DAY) return unit(Math.round(s / (30 * DAY)), 'month');
  return unit(Math.round(s / (365 * DAY)), 'year');
}

const na = (reason: string, value: unknown = null): BuilderCheck => ({ pass: null, value, reason });

// ---------------------------------------------------------------------------

export function checkExists(f: BuilderFacts): BuilderCheck {
  if (f.repoStatus === 404 || f.repoStatus === 410 || f.repoStatus === 451) {
    return { pass: false, red: true, value: f.repoStatus, reason: 'repo missing' };
  }
  if (!f.repo) return na('repo not readable', f.repoStatus);
  if (f.repo.private) return { pass: false, red: true, value: 'private', reason: 'repo is private' };
  if (f.commitsStatus === 409 || f.treeStatus === 409 || (f.commits && f.commits.items.length === 0)) {
    return { pass: false, red: true, value: 'empty', reason: 'empty repo' };
  }
  if (f.repo.archived) return { pass: true, quality: 0.5, value: 'archived', reason: 'public repo (archived)' };
  return { pass: true, quality: 1, value: 'public', reason: 'public repo' };
}

/** Strong evidence that the repo belongs to the project, from repo text (never followed, only searched). */
export interface StrongMatch {
  strong: boolean;
  /** Plain reasons, e.g. "the repo names the token address". */
  why: string[];
  /** How the token and the project are tied (see tokenLink). */
  link?: TokenLinkLevel;
  /** One-way signs (the token points at the project): shown, never enough on their own. */
  claimed?: string[];
}

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isAddress = (a: string | null | undefined): a is string => !!a && /^0x[0-9a-f]{40}$/.test(a);
const shortAddr = (a: string): string => `${a.slice(0, 6)}...${a.slice(-4)}`;
const hostOf = (url: string | null | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, '') || null;
  } catch {
    return null;
  }
};

/**
 * Hosts many projects share: a page there is not the project's own website,
 * so what it says about a token proves nothing (a market or explorer page
 * shows every token's address).
 */
const SHARED_HOSTS = [
  'github.com', 'gitlab.com', 'x.com', 'twitter.com', 't.me', 'telegram.me', 'discord.gg', 'discord.com', 'linktr.ee', 'beacons.ai',
  'bio.link', 'medium.com', 'mirror.xyz', 'notion.so', 'docs.google.com', 'sites.google.com', 'youtube.com', 'youtu.be',
  'dexscreener.com', 'geckoterminal.com', 'dextools.io', 'coingecko.com', 'coinmarketcap.com', 'montramarkets.xyz', 'hyperliquid.xyz',
  'etherscan.io', 'hyperevmscan.io', 'purrsec.com', 'npmjs.com', 'pypi.org', 'linkedin.com', 'facebook.com', 'instagram.com',
  'reddit.com', 'tiktok.com', 'pump.fun', 'zora.co', 'farcaster.xyz', 'warpcast.com',
];
export const isSharedHost = (host: string): boolean => SHARED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

/** True when the repo text links `host` (as a host, not as part of another word). */
function textLinksHost(lower: string, host: string): boolean {
  return new RegExp(`(^|[^a-z0-9.-])(www\\.)?${escRe(host)}($|[^a-z0-9-])`).test(lower);
}

/**
 * Whether the website is the repo's own: the repo (README, description,
 * homepage) links it, or the GitHub owner's profile names it. Returns how, or
 * null. A website that merely links the repo is not bound: anyone can build a
 * page that links a real project's repo.
 */
export function siteBinding(f: BuilderFacts, hosts: ReadonlyArray<string | null | undefined>): string | null {
  const r = f.repo;
  if (!r) return null;
  const lower = [f.readme?.text ?? '', r.description ?? '', r.homepage ?? ''].join('\n').toLowerCase();
  for (const h of hosts) {
    const host = h?.toLowerCase().replace(/^www\./, '');
    if (!host || isSharedHost(host)) continue;
    if (textLinksHost(lower, host)) return 'linked from the repo';
    if (hostOf(f.owner?.blog) === host) return "on the owner's GitHub profile";
  }
  return null;
}

/**
 *   acknowledged  the project names this token: its repo, or its own website,
 *                 names the token address or the wallet that launched it
 *   conflict      the project names a DIFFERENT token contract (a copycat of a
 *                 real project: its website still shows the real one)
 *   claimed       only the token points at the project (one-way, unproven)
 *   unknown       no token address to look for
 */
export type TokenLinkLevel = 'acknowledged' | 'conflict' | 'claimed' | 'unknown';

export interface TokenLink {
  level: TokenLinkLevel;
  why: string[];
  /** conflict: the other token contract and where it was named. */
  other: { address: string; where: 'website' | 'repo' } | null;
}

export function tokenLink(f: BuilderFacts, ctx: BuilderContext): TokenLink {
  const r = f.repo;
  const addr = ctx.tokenAddress?.toLowerCase() ?? null;
  if (!r || !isAddress(addr)) return { level: 'unknown', why: [], other: null };
  const creator = ctx.creatorAddress?.toLowerCase() ?? null;
  const readme = f.readme?.text ?? '';
  const lower = [readme, r.description ?? '', r.homepage ?? ''].join('\n').toLowerCase();
  const why: string[] = [];
  if (lower.includes(addr)) why.push('the repo names the token address');
  else if (isAddress(creator) && lower.includes(creator)) why.push('the repo names the wallet that launched the token');
  const site = ctx.site ?? null;
  const siteNamesToken = !!site && site.addresses.includes(addr);
  if (site && !why.length) {
    const bound = siteBinding(f, [site.host, ctx.websiteHost]);
    if (bound && siteNamesToken) why.push(`the project website (${bound}) names the token address`);
    else if (bound && isAddress(creator) && site.addresses.includes(creator)) why.push(`the project website (${bound}) names the wallet that launched the token`);
  }
  // The repo's own homepage is the project's site by the repo owner's word.
  const home = ctx.homepageSite ?? null;
  if (home && !why.length) {
    if (home.addresses.includes(addr)) why.push(`the repo's homepage (${home.host}) names the token address`);
    else if (isAddress(creator) && home.addresses.includes(creator)) why.push(`the repo's homepage (${home.host}) names the wallet that launched the token`);
  }
  if (why.length) return { level: 'acknowledged', why, other: null };
  if (!siteNamesToken) {
    const onSite = [...(site?.labelled ?? []), ...(home?.labelled ?? [])].find((a) => a !== addr);
    if (onSite) return { level: 'conflict', why: [], other: { address: onSite, where: 'website' } };
    const inRepo = labelledTokenAddresses(readme, ctx).find((a) => a !== addr);
    if (inRepo) return { level: 'conflict', why: [], other: { address: inRepo, where: 'repo' } };
  }
  return { level: 'claimed', why: [], other: null };
}

/**
 * Strong match: the project acknowledges the token (tokenLink). The one-way
 * signs (the repo links the token's website or X handle, the owner is the X
 * handle, the token's own links point to the repo) are kept as `claimed`: the
 * launcher of a token picks its links freely, so they cannot prove that the
 * repo's team launched it. They decide only when there is no token address to
 * look for, or with BUILDER_RULES.requireTokenAck off.
 */
export function strongMatch(f: BuilderFacts, ctx: BuilderContext, nameMatched: boolean): StrongMatch {
  const claimed: string[] = [];
  const r = f.repo;
  if (!r) return { strong: false, why: claimed };
  const text = [f.readme?.text ?? '', r.description ?? '', r.homepage ?? ''].join('\n');
  const lower = text.toLowerCase();
  if (ctx.websiteHost && textLinksHost(lower, ctx.websiteHost.toLowerCase().replace(/^www\./, ''))) claimed.push('the repo links the project website');
  if (ctx.handle) {
    const h = escRe(ctx.handle.toLowerCase());
    const owner = (r.fullName.split('/')[0] ?? '').toLowerCase();
    if (owner === ctx.handle.toLowerCase()) claimed.push(`the owner is the X handle @${ctx.handle}`);
    else if (new RegExp(`(x|twitter)\\.com/${h}($|[^a-z0-9_])`).test(lower)) claimed.push(`the repo links the X profile @${ctx.handle}`);
  }
  const official = !!ctx.linkSource && /^api:/.test(ctx.linkSource) && !/\(profile\)/.test(ctx.linkSource);
  if (!claimed.length && official && nameMatched) claimed.push("the token's own links point to this repo and it names the project");
  const link = tokenLink(f, ctx);
  if (link.level === 'acknowledged') return { strong: true, why: [...link.why, ...claimed], link: link.level, claimed };
  if (link.level === 'conflict') return { strong: false, why: [], link: link.level, claimed };
  if (link.level === 'unknown' || !BUILDER_RULES.requireTokenAck) return { strong: claimed.length > 0, why: claimed, link: link.level, claimed };
  return { strong: false, why: [], link: link.level, claimed };
}

export function checkMatchesProject(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  if (!f.repo) return na('repo not readable');
  const terms = projectTerms(ctx);
  const r = f.repo;
  const [owner, name] = r.fullName.split('/');
  // A copycat: the project itself names another contract as its token.
  const link = tokenLink(f, ctx);
  if (link.level === 'conflict' && link.other) {
    const where = link.other.where === 'website' ? "the project's own website" : 'the repo';
    return {
      pass: false,
      red: true,
      value: { terms, strong: false, strongWhy: [], tokenLink: 'conflict', otherToken: link.other.address, where: link.other.where },
      reason: `copycat: ${where} names a different token contract (${shortAddr(link.other.address)})`,
    };
  }
  const matched = new Set<string>();
  if (ctx.handle && norm(owner ?? '') === norm(ctx.handle)) matched.add(`owner is the X handle @${ctx.handle}`);
  if (ctx.websiteHost && r.homepage) {
    const h = hostOf(r.homepage);
    if (h && h === ctx.websiteHost.toLowerCase()) matched.add('homepage is the project website');
  }
  const fields: Array<[string, string | null | undefined]> = [
    ['name', name],
    ['owner', owner],
    ['description', r.description],
    ['homepage', r.homepage],
    ['README', f.readme?.text],
  ];
  let named = false;
  for (const [field, text] of fields) {
    for (const term of terms) {
      if (text && mentions(text, term)) {
        matched.add(`${field} mentions ${term}`);
        if (field === 'name' || field === 'README') named = true;
      }
    }
  }
  const strong = strongMatch(f, ctx, named);
  for (const w of [...strong.why, ...(strong.claimed ?? [])]) matched.add(w);
  if (!terms.length && !matched.size) return na('no project name to match');
  if (matched.size) {
    const list = [...matched];
    return {
      pass: true,
      quality: strong.strong ? 1 : 0.7,
      value: { matched: list, strong: strong.strong, strongWhy: strong.why, tokenLink: strong.link ?? 'unknown', claimed: strong.claimed ?? [] },
      reason: strong.strong && strong.link === 'acknowledged' ? strong.why[0]! : list[0]!,
    };
  }
  return {
    pass: false,
    red: true,
    value: { terms, strong: false, strongWhy: [], tokenLink: strong.link ?? 'unknown' },
    reason: 'repo does not mention the project (name, symbol, website or X handle)',
  };
}

export function checkFork(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  const r = f.repo;
  if (!r) return na('repo not readable');
  if (!r.fork) return { pass: true, quality: 1, value: { fork: false }, reason: 'not a fork' };
  const parent = r.parent?.fullName ?? 'another repo';
  if (!f.compare) return na(`fork of ${parent}, compare unavailable`, { fork: true, parent });
  const ahead = f.compare.aheadBy;
  const created = ts(r.createdAt);
  const fresh =
    created !== null && (ctx.launchedAt === null ? ctx.nowSec - created < BUILDER_RULES.freshForkDays * DAY : ctx.launchedAt - created < BUILDER_RULES.freshForkDays * DAY);
  const value = { fork: true, parent, aheadBy: ahead, behindBy: f.compare.behindBy, fresh };
  if (ahead <= 2) {
    const what = ahead === 0 ? 'nothing changed' : `only ${ahead} own commit${ahead === 1 ? '' : 's'}`;
    return { pass: false, red: true, value, reason: `${fresh ? 'fresh fork' : 'fork'} of ${parent}, ${what}` };
  }
  if (ahead < 10) return { pass: false, value, reason: `fork of ${parent} with ${ahead} own commits` };
  return { pass: true, quality: 0.7, value, reason: `fork of ${parent} with ${ahead} own commits` };
}

export function checkRepoAge(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  const created = ts(f.repo?.createdAt);
  if (created === null) return na('repo age unknown');
  if (ctx.launchedAt === null) return na('launch time unknown', { createdAt: f.repo?.createdAt });
  const before = ctx.launchedAt - created;
  const value = { createdAt: f.repo?.createdAt, secondsBeforeLaunch: before };
  if (before < 0) return { pass: false, value, reason: `repo created ${fmtDuration(before)} after the launch` };
  if (before < BUILDER_RULES.youngRepoDays * DAY) return { pass: false, value, reason: `repo created ${fmtDuration(before)} before launch` };
  if (before < BUILDER_RULES.matureRepoDays * DAY) return { pass: true, quality: 0.7, value, reason: `repo ${fmtDuration(before)} older than the launch` };
  return { pass: true, quality: 1, value, reason: `repo ${fmtDuration(before)} older than the launch` };
}

const when = (c: CommitInfo): number | null => ts(c.committerDate) ?? ts(c.authorDate);
const dayOf = (t: number): string => new Date(t * 1000).toISOString().slice(0, 10);
const lc = (s: string | null | undefined): string => (s ?? '').toLowerCase();

/**
 * Commits GitHub's web editor writes by default, or that only touch the README:
 * "Update README.md", "Create LICENSE", "Add files via upload". A history made
 * of these is padding, not work, so they do not count as commits or as days.
 */
const PADDING_COMMIT = /^(?:(?:update|create|delete|rename|add|edit)\s+(?:the\s+)?(?:readme|license|licence|\.gitignore)(?:\.\w+)?|add files via upload|upload(?:ed)? files?|readme(?:\.md)?(?:\s+updates?)?|update)\s*$/i;
export const isPaddingCommit = (message: string): boolean => PADDING_COMMIT.test((message.split('\n')[0] ?? '').trim());

/**
 * What GitHub's own event feed says about pushes to the default branch in the
 * recent window, against the commit dates in the same window. Commit dates are
 * written by the author's machine and can be set to anything; push times are
 * recorded by GitHub. Null when the feed was not read or saw no human push.
 */
export function pushEvidence(f: BuilderFacts, commitTimes: readonly number[], nowSec: number): { from: number; pushDays: number; commitDays: number; bulk: boolean } | null {
  const p = f.pushes;
  const r = f.repo;
  if (!p || !r) return null;
  const oldest = ts(p.oldestEventAt);
  const from = Math.max(nowSec - BUILDER_RULES.pushWindowDays * DAY, p.truncated && oldest !== null ? oldest : 0);
  const branch = `refs/heads/${r.defaultBranch}`;
  const pushes = p.items
    .filter((x) => x.ref === branch && !isBotLogin(x.actor, null))
    .map((x) => ts(x.at))
    .filter((t): t is number => t !== null && t >= from);
  if (!pushes.length) return null;
  const pushDays = new Set(pushes.map(dayOf)).size;
  // A commit can only be pushed after it was made: commit days up to the last push seen.
  const lastPush = Math.max(...pushes);
  const commitDays = new Set(commitTimes.filter((t) => t >= from + DAY && t <= lastPush).map(dayOf)).size;
  const bulk = commitDays >= BUILDER_RULES.bulkCommitDays && pushDays <= BUILDER_RULES.bulkPushDays && commitDays >= 4 * pushDays;
  return { from, pushDays, commitDays, bulk };
}

export function checkCommitHistory(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  if (!f.commits) return na('commit history unavailable');
  const newest = f.commits.items;
  const seen = new Set(newest.map((c) => c.sha));
  const oldest = (f.commits.oldest ?? []).filter((c) => !seen.has(c.sha));
  const all = [...newest, ...oldest];
  const human = all.filter((c) => !isBotLogin(c.authorLogin, c.authorType));
  if (all.length > 0 && human.length === 0) {
    return { pass: false, red: true, value: { commits: all.length, bots: all.length }, reason: 'only bot commits' };
  }
  const times = human.map(when).filter((t): t is number => t !== null).sort((a, b) => a - b);
  if (!times.length) return na('commit dates unavailable');
  const exact = f.commits.lastPage === null;
  // A longer history: the pages between the newest and the oldest were not read.
  const ends = !exact && !!f.commits.oldest?.length;
  const total = exact ? human.length : ends ? (f.commits.lastPage! - 1) * 100 + f.commits.oldest!.length : (f.commits.lastPage! - 1) * 100 + 1;
  const totalLabel = exact || ends ? String(total) : `${total}+`;
  const first = times[0]!;
  const last = times[times.length - 1]!;
  const span = last - first;
  const nearLaunch = ctx.launchedAt !== null && last >= ctx.launchedAt - BUILDER_RULES.nearLaunchDays * DAY;
  const base = { total: exact || ends ? total : null, totalAtLeast: total, sampled: human.length, spanSec: span, first, last, exact };

  const dump = exact && total === 1;
  const burst = exact && total > 1 && span <= BUILDER_RULES.burstSec;
  if (dump || burst) {
    const days = new Set(times.map(dayOf)).size;
    const what = dump
      ? `single dump commit${human[0]?.message ? ` ("${human[0].message.split('\n')[0]!.slice(0, 40)}")` : ''}`
      : `all ${total} commits within ${fmtDuration(span)}`;
    if (nearLaunch) {
      const rel = ctx.launchedAt! - last;
      return { pass: false, red: true, value: { ...base, days }, reason: `${what} ${rel >= 0 ? `${fmtDuration(rel)} before launch` : 'after launch'}` };
    }
    return { pass: false, value: { ...base, days }, reason: what };
  }

  // Only what can be verified counts: commits dated before the repo existed on
  // GitHub (a backdated or imported history) and padding commits are left out.
  const created = f.repo && !f.repo.fork ? ts(f.repo.createdAt) : null;
  const floor = created === null ? null : created - BUILDER_RULES.preRepoGraceDays * DAY;
  const work = human.filter((c) => !isPaddingCommit(c.message));
  const padding = human.length - work.length;
  const workTimes = work.map(when).filter((t): t is number => t !== null).sort((a, b) => a - b);
  const counted = floor === null ? workTimes : workTimes.filter((t) => t >= floor);
  const preRepo = workTimes.length - counted.length;
  const days = new Set(counted.map(dayOf)).size;
  const cSpan = counted.length ? counted[counted.length - 1]! - counted[0]! : 0;
  // The unread middle of a longer history lies between the two ends: it counts when both ends do.
  const middleCounts = !exact && preRepo === 0;
  const cTotal = exact ? counted.length : middleCounts ? total - padding : counted.length;
  const push = pushEvidence(f, counted, ctx.nowSec);
  const value = { ...base, days, counted: cTotal, countedSpanSec: cSpan, preRepo, padding, pushDays: push?.pushDays ?? null, pushCommitDays: push?.commitDays ?? null };

  if (push?.bulk) {
    const reason = `commits dated on ${push.commitDays} days arrived in pushes on ${push.pushDays} day${push.pushDays === 1 ? '' : 's'}: the dates cannot be trusted`;
    // Everything this repo has was pushed in the window, just before launch: a dump with made-up dates.
    const whole = exact && preRepo === 0 && counted.length > 0 && counted[0]! >= push.from;
    return { pass: false, red: whole && nearLaunch && push.pushDays === 1, value, reason };
  }
  const open = !exact && !ends;
  const overTime = `commits on ${days}${exact ? '' : '+'} days over ${fmtDuration(Math.max(cSpan, DAY))}${open ? '+' : ''}`;
  // Longer histories are only sampled at both ends: the day count is a floor, so the size and the span decide.
  const enoughDays = days >= BUILDER_RULES.goodDays || (middleCounts && ends && cTotal >= 100 && days >= 3);
  if (cTotal >= BUILDER_RULES.goodCommits && enoughDays && cSpan >= BUILDER_RULES.goodSpanDays * DAY) {
    const dayQuality = middleCounts && ends ? Math.max(days, Math.min(30, cSpan / (2 * DAY))) : days;
    return { pass: true, quality: 0.6 + 0.4 * clamp(dayQuality / 30, 0, 1), value, reason: `${middleCounts || exact ? (exact ? cTotal : totalLabel) : `${cTotal}+`} ${overTime}` };
  }
  if (preRepo > 0 && floor !== null) {
    return { pass: false, value, reason: `thin history: ${preRepo}${exact ? '' : '+'} commits are dated before the repo existed on GitHub and cannot be verified, ${cTotal} commits on ${days} days since` };
  }
  if (padding > 0 && human.length >= BUILDER_RULES.goodCommits && cTotal < BUILDER_RULES.goodCommits) {
    return { pass: false, value, reason: `thin history: ${padding} of ${human.length} commits are README edits or web uploads` };
  }
  return { pass: false, value, reason: `thin history: ${totalLabel} commits on ${days}${exact ? '' : '+'} days` };
}

/**
 * Contributors nobody can fake: the owner account, the authors of pull
 * requests and the accounts that pushed (GitHub's event feed). The
 * contributors list itself is built from commit e-mail addresses, and a
 * commit can carry any address: one forged commit makes a famous developer a
 * "contributor". Null when neither pull requests nor pushes could be read.
 */
export function verifiedContributors(f: BuilderFacts): Set<string> | null {
  if (!f.repo || (f.issues == null && f.pushes == null)) return null;
  const out = new Set<string>();
  if (f.repo.owner.type !== 'Organization' && f.repo.owner.login) out.add(lc(f.repo.owner.login));
  for (const i of f.issues ?? []) if (i.pr && i.authorLogin && !isBotLogin(i.authorLogin, i.authorType)) out.add(lc(i.authorLogin));
  for (const p of f.pushes?.items ?? []) if (p.actor && !isBotLogin(p.actor, null)) out.add(lc(p.actor));
  return out;
}

export function checkContributors(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  if (!f.contributors) return na('contributors unavailable');
  const humans = f.contributors.filter((c) => !isBotLogin(c.login, c.type));
  if (f.contributors.length && !humans.length) {
    return { pass: false, red: true, value: { contributors: f.contributors.length, humans: 0 }, reason: 'only bot contributors' };
  }
  if (!humans.length) return na('no contributors listed');
  const repoCreated = ts(f.repo?.createdAt) ?? ctx.nowSec;
  const verified = verifiedContributors(f);
  const isVerified = (login: string): boolean => verified === null || verified.has(lc(login));
  const ages = f.users
    .filter((u) => !isBotLogin(u.login, u.type))
    .map((u) => {
      const created = ts(u.createdAt);
      const ageAtRepo = created === null ? null : repoCreated - created;
      // Public repos do not count: three empty repos take a minute to make.
      const brandNew = ageAtRepo !== null && ageAtRepo < BUILDER_RULES.newAccountDays * DAY && u.followers <= 2;
      return { login: u.login, createdAt: u.createdAt, ageAtRepoSec: ageAtRepo, publicRepos: u.publicRepos, followers: u.followers, brandNew, verified: isVerified(u.login) };
    });
  // Accounts named only in commit metadata cannot vouch for anything, in either direction.
  const judged = ages.some((a) => a.verified) ? ages.filter((a) => a.verified) : ages;
  const fresh = judged.filter((a) => a.brandNew);
  const n = verified === null ? humans.length : humans.filter((c) => verified.has(lc(c.login))).length;
  const unverified = humans.length - n;
  const value = { count: humans.length, verified: verified === null ? null : n, checked: ages };
  const label =
    verified === null
      ? `${humans.length} contributor${humans.length === 1 ? '' : 's'}`
      : n > 0
        ? `${n} verified contributor${n === 1 ? '' : 's'}${unverified ? ` (${unverified} more only named in commits)` : ''}`
        : `${humans.length} contributor${humans.length === 1 ? '' : 's'}, none verified by a push or a pull request`;
  if (judged.length && fresh.length === judged.length) {
    const a = fresh[0]!;
    // Not a red flag on its own: most real first launches come from a new account. It scores zero and blocks the buy (account age).
    return {
      pass: false,
      value,
      reason: `brand-new contributor account${fresh.length === 1 ? '' : 's'} (${a.login} created ${fmtDuration(a.ageAtRepoSec ?? 0)} ${(a.ageAtRepoSec ?? 0) < 0 ? 'after' : 'before'} the repo)`,
    };
  }
  if (fresh.length) return { pass: false, value, reason: `${label}, ${fresh.length} brand-new account${fresh.length === 1 ? '' : 's'}` };
  const oldest = judged.reduce<number | null>((m, a) => (a.ageAtRepoSec !== null && (m === null || a.ageAtRepoSec > m) ? a.ageAtRepoSec : m), null);
  const aged = oldest !== null && oldest > 0 ? `, accounts up to ${fmtDuration(oldest)} older than the repo` : '';
  const counted = Math.max(1, n);
  return { pass: true, quality: 0.5 + 0.5 * clamp((counted - 1) / 4, 0, 1), value, reason: `${label}${aged}` };
}

export function checkRecentActivity(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  const created = ts(f.repo?.createdAt);
  if (created === null || !f.commits) return na('activity unknown');
  const times = f.commits.items.map(when).filter((t): t is number => t !== null);
  const lastCommit = times.length ? Math.max(...times) : null;
  const releasesAfter = (f.releases ?? []).filter((r) => !r.draft && (ts(r.publishedAt) ?? 0) > created + DAY);
  const activeSec = lastCommit === null ? 0 : lastCommit - created;
  const value = { lastCommit, activeSec, releasesAfterCreation: releasesAfter.length };
  if (activeSec >= 2 * DAY || releasesAfter.length) {
    const ago = lastCommit === null ? '' : `, last commit ${fmtDuration(ctx.nowSec - lastCommit)} ago`;
    const rel = releasesAfter.length ? `, ${releasesAfter.length} release${releasesAfter.length === 1 ? '' : 's'}` : '';
    return {
      pass: true,
      quality: 0.5 + 0.5 * clamp(activeSec / (30 * DAY), 0, 1),
      value,
      reason: `active ${fmtDuration(Math.max(activeSec, 0))} after the first push${rel}${ago}`,
    };
  }
  return { pass: false, value, reason: 'no commits after the first push' };
}

export const CODE_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'sol', 'move', 'vy', 'cairo', 'java', 'kt', 'swift', 'c', 'cc',
  'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'ex', 'exs', 'scala', 'dart', 'lua', 'sh', 'zig', 'hs', 'ml', 'clj', 'vue', 'svelte',
  'html', 'css', 'scss', 'sql', 'r', 'jl', 'nim', 'v', 'circom', 'nr', 'fc', 'func', 'tact', 'huff', 'yul',
]);
export const CLAIM_WORDS =
  /\b(protocol|smart contracts?|contracts?|bot|agent|agents|app|dapp|sdk|api|engine|platform|terminal|dashboard|launchpad|exchange|swap|bridge|wallet|tool|scanner|indexer|oracle|vault|trading|game)\b/i;

/** Dependencies, build output and lock files committed to the repo: not the project's own code. */
const VENDORED = /(^|\/)(node_modules|vendor|vendors|bower_components|third_party|dist|build|out|target|\.next|__pycache__|\.venv|venv|lib\/forge-std|lib\/openzeppelin[^/]*)\/|\.min\.(js|css)$/i;
const fileExt = (p: string): string => {
  const base = p.split('/').pop() ?? '';
  return base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
};

export interface CodeFiles {
  /** Every file with a code extension. */
  all: TreeEntry[];
  /** Without vendored dependencies and build output. */
  own: TreeEntry[];
  /** Own files that are empty stubs or byte for byte copies of another own file; null when the tree has no sizes or hashes. */
  filler: number | null;
}
type TreeEntry = NonNullable<BuilderFacts['tree']>['entries'][number];

export function codeFiles(f: BuilderFacts): CodeFiles {
  const blobs = f.tree ? f.tree.entries.filter((e) => e.type === 'blob') : [];
  const all = blobs.filter((e) => CODE_EXT.has(fileExt(e.path)));
  const own = all.filter((e) => !VENDORED.test(e.path));
  const known = own.filter((e) => typeof e.size === 'number' && typeof e.sha === 'string' && e.sha);
  if (!own.length || known.length < own.length) return { all, own, filler: null };
  const bySha = new Map<string, number>();
  for (const e of known) if ((e.size ?? 0) > BUILDER_RULES.stubBytes) bySha.set(e.sha!, (bySha.get(e.sha!) ?? 0) + 1);
  const filler = known.filter((e) => (e.size ?? 0) <= BUILDER_RULES.stubBytes || (bySha.get(e.sha!) ?? 0) > 1).length;
  return { all, own, filler };
}

/** True when most of the repo's own code files are empty stubs or copies of each other (a padded repo). */
export function isPadded(c: CodeFiles): boolean {
  return c.filler !== null && c.own.length >= BUILDER_RULES.paddedMinFiles && c.filler / c.own.length >= BUILDER_RULES.paddedShare;
}

export function checkReadmeVsTree(f: BuilderFacts): BuilderCheck {
  if (!f.tree) return na(f.treeStatus === 409 ? 'empty repo' : 'file tree unavailable');
  const files = f.tree.entries.filter((e) => e.type === 'blob');
  const c = codeFiles(f);
  const code = c.own;
  const value = { files: files.length, codeFiles: code.length, vendored: c.all.length - code.length, filler: c.filler, truncated: f.tree.truncated };
  if (isPadded(c)) {
    return { pass: false, value, reason: `${c.filler} of ${code.length} code files are empty stubs or copies of each other` };
  }
  if (f.tree.truncated || code.length) {
    const n = f.tree.truncated ? `${code.length}+` : String(code.length);
    return { pass: true, quality: 0.5 + 0.5 * clamp(code.length / 50, 0, 1), value, reason: `${n} code files` };
  }
  if (c.all.length) {
    return { pass: false, red: true, value, reason: `no code of its own (${c.all.length} vendored or build files)` };
  }
  const claimText = [f.readme?.text, f.repo?.description].filter(Boolean).join('\n');
  const claim = CLAIM_WORDS.exec(claimText)?.[1]?.toLowerCase();
  const readmeOnly = files.every((e) => /\.(md|markdown|txt|rst)$|(^|\/)(license|licence|notice|authors)(\.|$)/i.test(e.path) || /\.(png|jpe?g|gif|svg|webp)$/i.test(e.path));
  const what = readmeOnly ? `readme-only repo (${files.length} file${files.length === 1 ? '' : 's'})` : `no code files (${files.length} files)`;
  const article = claim && /^[aeiou]/.test(claim) ? 'an' : 'a';
  return { pass: false, red: true, value: { ...value, claim: claim ?? null }, reason: claim ? `${what}, yet it describes ${article} ${claim}` : what };
}

export function checkCi(f: BuilderFacts): BuilderCheck {
  if (!f.ci) return na('CI unavailable');
  if (!f.ci.total || !f.ci.latest) return na('no CI runs', { total: f.ci.total });
  const l = f.ci.latest;
  const value = { ...l, total: f.ci.total };
  if (l.conclusion === 'success') return { pass: true, quality: 1, value, reason: 'latest CI run passed' };
  if (l.conclusion === 'failure' || l.conclusion === 'timed_out' || l.conclusion === 'startup_failure') {
    return { pass: false, value, reason: 'latest CI run failed' };
  }
  return na(`latest CI run ${l.conclusion ?? l.status}`, value);
}

export function checkLicense(f: BuilderFacts): BuilderCheck {
  if (!f.repo) return na('repo not readable');
  const lic = f.repo.license;
  if (lic && lic !== 'NOASSERTION') return { pass: true, quality: 1, value: lic, reason: `${lic} license` };
  return { pass: false, value: lic, reason: 'no license' };
}

/** People who opened an issue or a pull request and are not the owner or a contributor. Null when unknown. */
function outsiders(f: BuilderFacts): number | null {
  if (!f.issues) return null;
  const team = new Set((f.contributors ?? []).map((c) => lc(c.login)));
  if (f.repo?.owner.login) team.add(lc(f.repo.owner.login));
  const people = new Set(
    f.issues
      .filter((i) => !isBotLogin(i.authorLogin, i.authorType) && i.authorLogin && !team.has(lc(i.authorLogin)))
      .map((i) => lc(i.authorLogin)),
  );
  return people.size;
}

export function checkPopularity(f: BuilderFacts): BuilderCheck {
  if (!f.repo) return na('repo not readable');
  const { stars, forks, watchers } = f.repo;
  const out = outsiders(f);
  const value = { stars, forks, watchers, outsiders: out };
  const reason = `${stars} star${stars === 1 ? '' : 's'}, ${forks} fork${forks === 1 ? '' : 's'}`;
  // Stars are for sale. Real interest leaves other marks too: forks, watchers, issues from outside.
  if (stars >= BUILDER_RULES.farmedStars && forks === 0 && watchers <= 1 && out === 0) {
    return { pass: false, value: { ...value, farmed: true }, reason: `${reason}, no watcher and no outside issue: the stars look bought` };
  }
  if (stars >= 5 || forks >= 3) return { pass: true, quality: clamp(0.5 + stars / 200, 0.5, 1), value, reason };
  return { pass: false, value, reason };
}

// ---------------------------------------------------------------------------
// deeper evidence (2026-12-07): owner account, commit authors, signatures,
// issues and pull requests, releases. Never red flags on their own.

export function checkOwner(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  const o = f.owner;
  if (!o) return na('owner account unknown');
  const created = ts(o.createdAt);
  if (created === null) return na('owner account age unknown', { login: o.login, type: o.type });
  const ageSec = ctx.nowSec - created;
  const org = o.type === 'Organization';
  const value = { login: o.login, type: org ? 'org' : 'user', createdAt: o.createdAt, ageSec, publicRepos: o.publicRepos, followers: o.followers };
  const who = org ? 'organisation' : 'account';
  if (ageSec < BUILDER_RULES.ownerYoungDays * DAY) return { pass: false, value, reason: `GitHub owner ${who} only ${fmtDuration(ageSec)} old` };
  const q = clamp(ageSec / (BUILDER_RULES.ownerMatureDays * DAY), 0.5, 1);
  return { pass: true, quality: org ? Math.max(q, 0.8) : q, value, reason: `GitHub owner ${who} ${fmtDuration(ageSec)} old` };
}

export function checkCommitAuthors(f: BuilderFacts): BuilderCheck {
  if (!f.commits || !f.contributors) return na('commit authors unknown');
  const items = f.commits.items.filter((c) => !isBotLogin(c.authorLogin, c.authorType));
  if (!items.length) return na('no human commits sampled');
  const contributors = new Set(f.contributors.map((c) => c.login.toLowerCase()));
  const linked = items.filter((c) => c.authorLogin);
  const byContributor = linked.filter((c) => contributors.has(c.authorLogin!.toLowerCase()));
  const authors = new Set(linked.map((c) => c.authorLogin!.toLowerCase()));
  const share = byContributor.length / items.length;
  const value = { sampled: items.length, linked: linked.length, byContributors: byContributor.length, authors: authors.size, share: Number(share.toFixed(2)) };
  if (!linked.length) return { pass: false, value, reason: 'no sampled commit is linked to a GitHub account' };
  const pct = Math.round(share * 100);
  if (share >= 0.5) return { pass: true, quality: clamp(share, 0.5, 1), value, reason: `${pct}% of commits by listed contributors` };
  return { pass: false, value, reason: `only ${pct}% of commits by listed contributors` };
}

export function checkSignedCommits(f: BuilderFacts): BuilderCheck {
  if (!f.commits) return na('commit signatures unknown');
  const known = f.commits.items.filter((c) => typeof c.verified === 'boolean');
  if (!known.length) return na('commit signatures unknown');
  const signed = known.filter((c) => c.verified).length;
  const share = signed / known.length;
  const value = { sampled: known.length, signed, share: Number(share.toFixed(2)) };
  const pct = Math.round(share * 100);
  if (share >= 0.5) return { pass: true, quality: clamp(share, 0.5, 1), value, reason: `${pct}% of commits signed` };
  return { pass: false, value, reason: signed ? `only ${pct}% of commits signed` : 'no signed commits' };
}

export function checkCommunity(f: BuilderFacts): BuilderCheck {
  if (!f.issues) return na('issues and pull requests unknown');
  const humans = f.issues.filter((i) => !isBotLogin(i.authorLogin, i.authorType));
  const prs = humans.filter((i) => i.pr);
  const merged = prs.filter((i) => i.merged).length;
  const issues = humans.length - prs.length;
  const people = new Set(humans.map((i) => (i.authorLogin ?? '').toLowerCase()).filter(Boolean)).size;
  const outside = outsiders(f) ?? 0;
  const value = { issues, prs: prs.length, merged, people, outsiders: outside };
  if (!humans.length) return { pass: false, value, reason: 'no issues or pull requests' };
  const label = `${issues} issue${issues === 1 ? '' : 's'}, ${prs.length} pull request${prs.length === 1 ? '' : 's'} (${merged} merged)`;
  // The team's own pull requests show a workflow; outside interest is people who are not on the team.
  const quality = clamp(0.4 + 0.05 * Math.min(merged, 4) + 0.1 * (people - 1) + 0.15 * outside, 0.4, 1);
  return { pass: true, quality, value, reason: outside ? `${label}, ${outside} from outside the team` : label };
}

export function checkReleases(f: BuilderFacts): BuilderCheck {
  if (!f.releases) return na('releases unknown');
  const real = f.releases.filter((r) => !r.draft);
  if (!real.length) return na('no releases yet', { releases: 0 });
  const latest = real[0]!;
  return {
    pass: true,
    quality: clamp(0.6 + 0.1 * real.length, 0.6, 1),
    value: { releases: real.length, latest: latest.tag, latestAt: latest.publishedAt },
    reason: `${real.length}${real.length >= 10 ? '+' : ''} release${real.length === 1 ? '' : 's'}, latest ${latest.tag.slice(0, 40)}`,
  };
}

export function evaluateBuilder(f: BuilderFacts, ctx: BuilderContext, larp: LarpFacts | null = null): BuilderChecks {
  return {
    larp: checkLarp(f, ctx, larp),
    exists: checkExists(f),
    matches: checkMatchesProject(f, ctx),
    fork: checkFork(f, ctx),
    age: checkRepoAge(f, ctx),
    commits: checkCommitHistory(f, ctx),
    contributors: checkContributors(f, ctx),
    activity: checkRecentActivity(f, ctx),
    readme: checkReadmeVsTree(f),
    ci: checkCi(f),
    license: checkLicense(f),
    popularity: checkPopularity(f),
    owner: checkOwner(f, ctx),
    authors: checkCommitAuthors(f),
    signed: checkSignedCommits(f),
    community: checkCommunity(f),
    releases: checkReleases(f),
  };
}

