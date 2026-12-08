/**
 * LARP detection (owner rule 2026-12-07: "we just ape the ones we filter with
 * git and not larp"). A LARP is a repo that pretends to be the project's work:
 *   - README or docs only, or a template scaffold with no own changes, or very
 *     little code for what the token claims
 *   - a copy of another public repo, also without GitHub's fork button: the
 *     same files (blob SHAs) or the same root tree, or the same first commit,
 *     as the obvious upstream the README or package.json points to
 *   - all code pushed in one burst right before launch by a brand-new account
 *   - commits dated before the only author's account existed (backdated)
 *   - a link to a famous repo that does not mention the project (KORILA ->
 *     hyperliquid-dex/hyperliquid-python-sdk)
 *   - code that has nothing to do with the token's claims (claims smart
 *     contracts but has none, or claims an app or bot but has only contracts)
 * A LARP is a red flag: never a signal, never bought. Every reason starts
 * with "LARP: ". Read-only: files are compared by the SHAs GitHub reports,
 * package.json is parsed as text, nothing is ever run.
 */
import type { BuilderCheck, BuilderContext } from './checks.js';
import { BUILDER_RULES, CLAIM_WORDS, checkMatchesProject, codeFiles, fmtDuration, isPadded } from './checks.js';
import { hasCommit, isBotLogin, readPackageJson, readRepo, readTree, type BuilderFacts, type TreeInfo } from './collect.js';
import { extractGithubLinks } from './links.js';

const DAY = 86_400;

export const LARP_RULES = {
  /** At most this many code files, while the claims describe a product, is "very little code". */
  tinyCodeFiles: 3,
  /** This share of the repo's files found byte for byte in the upstream is a copy. */
  copyShare: 0.8,
  /** ...counted only with at least this many files. */
  copyMinFiles: 5,
  /** A repo this popular that does not mention the project is a borrowed famous repo. */
  famousStars: 200,
  famousOrgFollowers: 100,
  /** An account younger than this at the launch is brand-new. */
  newAccountDays: 30,
} as const;

/** Packages whose name points to a well-known upstream repo (a renamed clone keeps the package name). */
export const KNOWN_PACKAGES: Readonly<Record<string, string>> = {
  '@uniswap/v4-core': 'Uniswap/v4-core',
  '@uniswap/v4-periphery': 'Uniswap/v4-periphery',
  '@uniswap/v3-core': 'Uniswap/v3-core',
  '@uniswap/v3-periphery': 'Uniswap/v3-periphery',
  '@uniswap/v2-core': 'Uniswap/v2-core',
  '@uniswap/interface': 'Uniswap/interface',
  '@openzeppelin/contracts': 'OpenZeppelin/openzeppelin-contracts',
  '@pancakeswap/sdk': 'pancakeswap/pancake-frontend',
  'hyperliquid-python-sdk': 'hyperliquid-dex/hyperliquid-python-sdk',
  '@nktkas/hyperliquid': 'nktkas/hyperliquid',
  'eliza': 'elizaOS/eliza',
  '@elizaos/core': 'elizaOS/eliza',
  'freqtrade': 'freqtrade/freqtrade',
  'hummingbot': 'hummingbot/hummingbot',
};

export interface UpstreamFacts {
  /** "owner/repo" of the upstream. */
  fullName: string;
  /** Where it came from: the package.json repository or name, or the README. */
  via: 'package' | 'readme';
  tree: TreeInfo | null;
  /** True when the upstream has this repo's first commit (a copied history). Null when unknown. */
  sharesFirstCommit: boolean | null;
  stars: number | null;
}

export interface LarpFacts {
  upstream: UpstreamFacts | null;
  packageName: string | null;
}

const lower = (s: string): string => s.toLowerCase();

/**
 * The obvious upstream of a repo, if any: package.json's repository link, a
 * well-known package name, or a GitHub repo the README links twice or in a
 * `git clone` line (a single boilerplate link like create-next-app's
 * vercel/next.js does not count). Never the repo itself, its fork parent or
 * another repo of the same owner.
 */
export function upstreamCandidate(
  f: BuilderFacts,
  pkg: { name: string | null; repository: string | null } | null,
): { fullName: string; via: 'package' | 'readme' } | null {
  const r = f.repo;
  if (!r) return null;
  const [owner] = r.fullName.split('/');
  const self = lower(r.fullName);
  const parent = r.parent ? lower(r.parent.fullName) : null;
  const usable = (full: string): boolean => {
    const l = lower(full);
    return l !== self && l !== parent && lower(full.split('/')[0] ?? '') !== lower(owner ?? '');
  };
  if (pkg?.repository) {
    const ref = extractGithubLinks(pkg.repository, 'package').find((x) => x.repo);
    if (ref && usable(`${ref.owner}/${ref.repo}`)) return { fullName: `${ref.owner}/${ref.repo}`, via: 'package' };
  }
  if (pkg?.name && KNOWN_PACKAGES[pkg.name] && usable(KNOWN_PACKAGES[pkg.name]!)) return { fullName: KNOWN_PACKAGES[pkg.name]!, via: 'package' };
  const text = f.readme?.text ?? '';
  if (!text) return null;
  const counts = new Map<string, { name: string; n: number }>();
  for (const m of text.matchAll(/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})/gi)) {
    const name = `${m[1]}/${m[2]!.replace(/\.git$/i, '').replace(/[.,;:!]+$/, '')}`;
    const k = lower(name);
    counts.set(k, { name, n: (counts.get(k)?.n ?? 0) + 1 });
  }
  for (const m of text.matchAll(/git clone\s+(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})/gi)) {
    const name = `${m[1]}/${m[2]!.replace(/\.git$/i, '')}`;
    const k = lower(name);
    counts.set(k, { name, n: (counts.get(k)?.n ?? 0) + 2 });
  }
  const best = [...counts.values()].filter((c) => c.n >= 2 && usable(c.name)).sort((a, b) => b.n - a.n)[0];
  return best ? { fullName: best.name, via: 'readme' } : null;
}

/**
 * Reads what the LARP check needs beyond the builder facts: package.json (only
 * when the repo has one at its root) and, when there is an obvious upstream,
 * its repo, its file tree and whether it has this repo's first commit. At most
 * 4 GitHub calls, all cached; any failure leaves that fact unknown.
 */
export async function collectLarpFacts(f: BuilderFacts): Promise<LarpFacts> {
  const r = f.repo;
  if (!r) return { upstream: null, packageName: null };
  const [owner, name] = r.fullName.split('/');
  if (!owner || !name) return { upstream: null, packageName: null };
  const quiet = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch {
      return null;
    }
  };
  const hasPkg = !!f.tree?.entries.some((e) => e.path === 'package.json' && e.type === 'blob');
  const pkg = hasPkg ? await quiet(() => readPackageJson(owner, name, r.defaultBranch)) : null;
  const cand = upstreamCandidate(f, pkg);
  if (!cand) return { upstream: null, packageName: pkg?.name ?? null };
  const [uo, ur] = cand.fullName.split('/');
  const up = await quiet(() => readRepo(uo!, ur!));
  if (!up) return { upstream: null, packageName: pkg?.name ?? null };
  const items = f.commits?.items ?? [];
  // The first commit: the last item of a one-page history, or of the oldest page of a longer one.
  const oldest = f.commits?.oldest ?? null;
  const first = f.commits && f.commits.lastPage === null ? items[items.length - 1]?.sha : oldest?.length ? oldest[oldest.length - 1]?.sha : undefined;
  const [tree, shares] = await Promise.all([
    quiet(() => readTree(uo!, ur!, up.defaultBranch)),
    first && /^[0-9a-f]{7,40}$/i.test(first) ? quiet(() => hasCommit(uo!, ur!, first)) : Promise.resolve(null),
  ]);
  return {
    upstream: { fullName: up.fullName || cand.fullName, via: cand.via, tree, sharesFirstCommit: shares, stars: up.stars },
    packageName: pkg?.name ?? null,
  };
}

// ---------------------------------------------------------------------------
// the check (pure)

const ext = (p: string): string => {
  const base = p.split('/').pop() ?? '';
  return base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
};
const CONTRACT_EXT = new Set(['sol', 'vy', 'move', 'cairo', 'huff', 'yul', 'fc', 'func', 'tact', 'circom', 'nr']);
const isContractFile = (p: string): boolean => CONTRACT_EXT.has(ext(p)) || (ext(p) === 'rs' && /(^|\/)(programs|contracts)\//.test(p));
const NOT_APP_CODE = new Set(['html', 'css', 'scss', 'sql', 'sh']);
const ts = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

const TEMPLATE_COMMIT = /^initial commit from create[- ](next|react)[- ]app|^initial commit from create-(vite|t3-app|expo-app)|bootstrapped with create-(next|react)-app/i;

const CLAIMS = {
  contracts: /\b(smart contracts?|solidity|on-?chain programs?|contracts?)\b/i,
  app: /\b(d?apps?|web ?apps?|dashboards?|websites?|front-?end|terminal|platform|ui)\b/i,
  bot: /\b(bots?|agents?|trading|scanner|indexer|sdk|api|engine)\b/i,
} as const;

export function checkLarp(f: BuilderFacts, ctx: BuilderContext, larp: LarpFacts | null = null): BuilderCheck {
  const r = f.repo;
  if (!r) return { pass: null, value: null, reason: 'repo not readable' };
  const hits: string[] = [];
  const blobs = f.tree ? f.tree.entries.filter((e) => e.type === 'blob') : [];
  // The repo's own code: vendored dependencies and build output do not count.
  const cf = codeFiles(f);
  const code = cf.own;
  const commits = f.commits?.items ?? [];
  const human = commits.filter((c) => !isBotLogin(c.authorLogin, c.authorType));
  const exact = f.commits?.lastPage === null;
  const claimText = [ctx.claims, f.readme?.text, r.description].filter(Boolean).join('\n');

  // 1. README or docs only, a template with no own changes, or very little code for the claims.
  if (f.tree && !f.tree.truncated && blobs.length && !code.length) {
    hits.push(cf.all.length ? 'LARP: no code of its own, only vendored or build files' : 'LARP: README only, no code');
  }
  else if (f.tree && exact && human.length > 0 && human.length <= 2 && human.every((c) => TEMPLATE_COMMIT.test(c.message))) {
    const tool = /react/i.test(human[0]!.message) ? 'create-react-app' : /vite/i.test(human[0]!.message) ? 'create-vite' : 'create-next-app';
    hits.push(`LARP: ${tool} template with no own changes`);
  } else if (f.tree && !f.tree.truncated && code.length > 0 && code.length <= LARP_RULES.tinyCodeFiles) {
    const claim = CLAIM_WORDS.exec(claimText)?.[1]?.toLowerCase();
    if (claim) hits.push(`LARP: very little code (${code.length} file${code.length === 1 ? '' : 's'}) for what it claims (${claim})`);
  } else if (f.tree && !f.tree.truncated && isPadded(cf)) {
    hits.push(`LARP: padded repo, ${cf.filler} of ${code.length} code files are empty stubs or copies of each other`);
  }

  // 2. A copy of another public repo (also without GitHub's fork button).
  const up = larp?.upstream ?? null;
  if (up && !(r.fork && r.parent && lower(r.parent.fullName) === lower(up.fullName))) {
    const own = blobs.filter((e) => typeof e.sha === 'string' && e.sha);
    const upShas = new Set((up.tree?.entries ?? []).filter((e) => e.type === 'blob' && e.sha).map((e) => e.sha as string));
    const same = own.filter((e) => upShas.has(e.sha as string)).length;
    const share = own.length ? same / own.length : 0;
    const sameRoot = !!f.tree?.sha && !!up.tree?.sha && f.tree.sha === up.tree.sha;
    if (sameRoot || up.sharesFirstCommit === true || (own.length >= LARP_RULES.copyMinFiles && share >= LARP_RULES.copyShare)) {
      const renamed = lower(r.fullName.split('/')[1] ?? '') !== lower(up.fullName.split('/')[1] ?? '');
      hits.push(`LARP: ${renamed ? 'renamed copy' : 'copy'} of ${up.fullName}`);
    }
  }

  // 3. All code in one burst right before launch, by a brand-new account.
  const times = human.map((c) => ts(c.committerDate) ?? ts(c.authorDate)).filter((t): t is number => t !== null).sort((a, b) => a - b);
  if (exact && times.length && ctx.launchedAt !== null) {
    const span = times[times.length - 1]! - times[0]!;
    const nearLaunch = times[times.length - 1]! >= ctx.launchedAt - BUILDER_RULES.nearLaunchDays * DAY;
    const authorLogins = new Set(human.map((c) => lower(c.authorLogin ?? '')).filter(Boolean));
    const accounts = [f.owner, ...f.users.filter((u) => authorLogins.has(lower(u.login)))].filter((u): u is NonNullable<typeof u> => !!u);
    const newAccount = accounts.find((u) => {
      const c = ts(u.createdAt);
      return c !== null && ctx.launchedAt! - c < LARP_RULES.newAccountDays * DAY;
    });
    if (span <= BUILDER_RULES.burstSec && nearLaunch && newAccount) {
      const age = ctx.launchedAt - (ts(newAccount.createdAt) ?? ctx.launchedAt);
      hits.push(`LARP: all code pushed in one burst right before launch by a brand-new account (${newAccount.login}, ${fmtDuration(age)} old at launch)`);
    }
  }

  // 4. Commits dated before the only author's account existed (backdated history).
  const humans = (f.contributors ?? []).filter((c) => !isBotLogin(c.login, c.type));
  if (humans.length === 1 && times.length) {
    const u = f.users.find((x) => lower(x.login) === lower(humans[0]!.login));
    const created = ts(u?.createdAt);
    if (u && created !== null && times[0]! < created - DAY) {
      hits.push(
        `LARP: commits dated before the only author's account existed (account made ${new Date(created * 1000).toISOString().slice(0, 10)}, first commit ${new Date(times[0]! * 1000).toISOString().slice(0, 10)})`,
      );
    }
  }

  // 5. A famous repo that does not mention the project.
  const famous = r.stars >= LARP_RULES.famousStars || (f.owner?.type === 'Organization' && f.owner.followers >= LARP_RULES.famousOrgFollowers);
  const match = checkMatchesProject(f, ctx);
  if (famous && match.red && (match.value as { tokenLink?: unknown } | null)?.tokenLink !== 'conflict') hits.push(`LARP: links to ${r.fullName}, a well-known repo that does not mention the project`);

  // 6. Code that has nothing to do with the token's claims.
  if (ctx.claims && code.length) {
    const contracts = code.some((e) => isContractFile(e.path));
    const appCode = code.some((e) => !isContractFile(e.path) && !NOT_APP_CODE.has(ext(e.path)));
    const claimsContracts = CLAIMS.contracts.test(ctx.claims);
    const claimsSoftware = CLAIMS.app.test(ctx.claims) || CLAIMS.bot.test(ctx.claims);
    if (claimsContracts && !claimsSoftware && !contracts) hits.push('LARP: no smart contract code, yet the token claims smart contracts');
    else if (claimsSoftware && !claimsContracts && !appCode && contracts) hits.push('LARP: only contract code, yet the token claims an app or a bot');
  }

  if (hits.length) return { pass: false, red: true, value: { hits }, reason: hits[0]! };
  return { pass: true, quality: 1, value: { hits: [], upstream: up?.fullName ?? null }, reason: 'no LARP signs' };
}
