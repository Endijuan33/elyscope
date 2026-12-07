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
import { mentions, norm, projectTerms, type ProjectIds } from './links.js';

export type BuilderCheckName =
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
  | 'ci';

export const BUILDER_ORDER: readonly BuilderCheckName[] = [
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
  'popularity',
];

/** Score weights (sum 100); popularity and license are low weight on purpose. */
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

export function checkMatchesProject(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  if (!f.repo) return na('repo not readable');
  const terms = projectTerms(ctx);
  if (!terms.length) return na('no project name to match');
  const r = f.repo;
  const [owner, name] = r.fullName.split('/');
  const matched = new Set<string>();
  if (ctx.handle && norm(owner ?? '') === norm(ctx.handle)) matched.add(`owner is the X handle @${ctx.handle}`);
  if (ctx.websiteHost && r.homepage) {
    try {
      const h = new URL(/^https?:\/\//i.test(r.homepage) ? r.homepage : `https://${r.homepage}`).hostname.replace(/^www\./, '');
      if (h.toLowerCase() === ctx.websiteHost.toLowerCase()) matched.add('homepage is the project website');
    } catch {
      // not a URL: ignore
    }
  }
  const fields: Array<[string, string | null | undefined]> = [
    ['name', name],
    ['owner', owner],
    ['description', r.description],
    ['homepage', r.homepage],
    ['README', f.readme?.text],
  ];
  for (const [field, text] of fields) {
    for (const term of terms) if (text && mentions(text, term)) matched.add(`${field} mentions ${term}`);
  }
  if (matched.size) return { pass: true, quality: 1, value: [...matched], reason: [...matched][0]! };
  return {
    pass: false,
    red: true,
    value: { terms },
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

export function checkCommitHistory(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  if (!f.commits) return na('commit history unavailable');
  const all = f.commits.items;
  const human = all.filter((c) => !isBotLogin(c.authorLogin, c.authorType));
  if (all.length > 0 && human.length === 0) {
    return { pass: false, red: true, value: { commits: all.length, bots: all.length }, reason: 'only bot commits' };
  }
  const times = human.map(when).filter((t): t is number => t !== null).sort((a, b) => a - b);
  if (!times.length) return na('commit dates unavailable');
  const exact = f.commits.lastPage === null;
  const total = exact ? human.length : (f.commits.lastPage! - 1) * 100 + 1;
  const totalLabel = exact ? String(total) : `${total}+`;
  const days = new Set(times.map((t) => new Date(t * 1000).toISOString().slice(0, 10))).size;
  const first = times[0]!;
  const last = times[times.length - 1]!;
  const span = last - first;
  const nearLaunch = ctx.launchedAt !== null && last >= ctx.launchedAt - BUILDER_RULES.nearLaunchDays * DAY;
  const value = { total: exact ? total : null, totalAtLeast: total, sampled: human.length, days, spanSec: span, first, last, exact };

  const dump = exact && total === 1;
  const burst = exact && total > 1 && span <= BUILDER_RULES.burstSec;
  if (dump || burst) {
    const what = dump
      ? `single dump commit${human[0]?.message ? ` ("${human[0].message.split('\n')[0]!.slice(0, 40)}")` : ''}`
      : `all ${total} commits within ${fmtDuration(span)}`;
    if (nearLaunch) {
      const rel = ctx.launchedAt! - last;
      return { pass: false, red: true, value, reason: `${what} ${rel >= 0 ? `${fmtDuration(rel)} before launch` : 'after launch'}` };
    }
    return { pass: false, value, reason: what };
  }
  const overTime = `commits on ${days}${exact ? '' : '+'} days over ${fmtDuration(Math.max(span, DAY))}${exact ? '' : '+'}`;
  if (total >= BUILDER_RULES.goodCommits && days >= BUILDER_RULES.goodDays && span >= BUILDER_RULES.goodSpanDays * DAY) {
    return { pass: true, quality: 0.6 + 0.4 * clamp(days / 30, 0, 1), value, reason: `${totalLabel} ${overTime}` };
  }
  return { pass: false, value, reason: `thin history: ${totalLabel} commits on ${days} days` };
}

export function checkContributors(f: BuilderFacts, ctx: BuilderContext): BuilderCheck {
  if (!f.contributors) return na('contributors unavailable');
  const humans = f.contributors.filter((c) => !isBotLogin(c.login, c.type));
  if (f.contributors.length && !humans.length) {
    return { pass: false, red: true, value: { contributors: f.contributors.length, humans: 0 }, reason: 'only bot contributors' };
  }
  if (!humans.length) return na('no contributors listed');
  const repoCreated = ts(f.repo?.createdAt) ?? ctx.nowSec;
  const ages = f.users.map((u) => {
    const created = ts(u.createdAt);
    const ageAtRepo = created === null ? null : repoCreated - created;
    const brandNew =
      ageAtRepo !== null && ageAtRepo < BUILDER_RULES.newAccountDays * DAY && u.publicRepos <= 2 && u.followers <= 2;
    return { login: u.login, createdAt: u.createdAt, ageAtRepoSec: ageAtRepo, publicRepos: u.publicRepos, followers: u.followers, brandNew };
  });
  const fresh = ages.filter((a) => a.brandNew);
  const value = { count: humans.length, checked: ages };
  const n = humans.length;
  const label = `${n} contributor${n === 1 ? '' : 's'}`;
  if (ages.length && fresh.length === ages.length) {
    const a = fresh[0]!;
    return {
      pass: false,
      red: true,
      value,
      reason: `brand-new contributor account${fresh.length === 1 ? '' : 's'} (${a.login} created ${fmtDuration(a.ageAtRepoSec ?? 0)} before the repo)`,
    };
  }
  if (fresh.length) return { pass: false, value, reason: `${label}, ${fresh.length} brand-new account${fresh.length === 1 ? '' : 's'}` };
  const oldest = ages.reduce<number | null>((m, a) => (a.ageAtRepoSec !== null && (m === null || a.ageAtRepoSec > m) ? a.ageAtRepoSec : m), null);
  const aged = oldest !== null && oldest > 0 ? `, accounts up to ${fmtDuration(oldest)} older than the repo` : '';
  return { pass: true, quality: 0.5 + 0.5 * clamp((n - 1) / 4, 0, 1), value, reason: `${label}${aged}` };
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

const CODE_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'sol', 'move', 'vy', 'cairo', 'java', 'kt', 'swift', 'c', 'cc',
  'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'ex', 'exs', 'scala', 'dart', 'lua', 'sh', 'zig', 'hs', 'ml', 'clj', 'vue', 'svelte',
  'html', 'css', 'scss', 'sql', 'r', 'jl', 'nim', 'v', 'circom', 'nr', 'fc', 'func', 'tact', 'huff', 'yul',
]);
const CLAIM_WORDS =
  /\b(protocol|smart contracts?|contracts?|bot|agent|agents|app|dapp|sdk|api|engine|platform|terminal|dashboard|launchpad|exchange|swap|bridge|wallet|tool|scanner|indexer|oracle|vault|trading|game)\b/i;

export function checkReadmeVsTree(f: BuilderFacts): BuilderCheck {
  if (!f.tree) return na(f.treeStatus === 409 ? 'empty repo' : 'file tree unavailable');
  const files = f.tree.entries.filter((e) => e.type === 'blob');
  const ext = (p: string): string => {
    const base = p.split('/').pop() ?? '';
    return base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
  };
  const code = files.filter((e) => CODE_EXT.has(ext(e.path)));
  const value = { files: files.length, codeFiles: code.length, truncated: f.tree.truncated };
  if (f.tree.truncated || code.length) {
    const n = f.tree.truncated ? `${code.length}+` : String(code.length);
    return { pass: true, quality: 0.5 + 0.5 * clamp(code.length / 50, 0, 1), value, reason: `${n} code files` };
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

export function checkPopularity(f: BuilderFacts): BuilderCheck {
  if (!f.repo) return na('repo not readable');
  const { stars, forks, watchers } = f.repo;
  const value = { stars, forks, watchers };
  const reason = `${stars} star${stars === 1 ? '' : 's'}, ${forks} fork${forks === 1 ? '' : 's'}`;
  if (stars >= 5 || forks >= 3) return { pass: true, quality: clamp(0.5 + stars / 200, 0.5, 1), value, reason };
  return { pass: false, value, reason };
}

export function evaluateBuilder(f: BuilderFacts, ctx: BuilderContext): BuilderChecks {
  return {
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
  };
}

