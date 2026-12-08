/**
 * Collects the facts the builder checks need from the GitHub REST API, through
 * the cached client. Bodies are trimmed to the fields used before they are
 * cached. Read-only; nothing fetched is ever executed.
 *
 * Calls per repo: repo, commits (100 newest, plus the oldest page when the
 * history is longer, so the first commit is known), contributors, readme, tree,
 * releases, the 5 latest Actions runs on the default branch, languages, the
 * 50 newest issues and pull requests, the 100 newest public events (for the
 * real push times), the compare against the parent for a
 * fork, and the profiles of the owner and up to 3 human contributors (the
 * owner's profile is one cached path, so an owner who also contributes costs
 * one call). Repo text (README, messages) is untrusted data: stored and shown
 * escaped, never followed.
 */
import { ghGet } from './github.js';

export interface RepoInfo {
  fullName: string;
  htmlUrl: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  createdAt: string;
  pushedAt: string | null;
  description: string | null;
  homepage: string | null;
  defaultBranch: string;
  stars: number;
  forks: number;
  watchers: number;
  license: string | null;
  sizeKb: number;
  /** Open issues plus open pull requests (GitHub counts both). */
  openIssues?: number;
  owner: { login: string; type: string };
  parent: { fullName: string; owner: string; defaultBranch: string; createdAt: string | null } | null;
}

export interface CommitInfo {
  sha: string;
  authorDate: string | null;
  committerDate: string | null;
  authorLogin: string | null;
  authorType: string | null;
  message: string;
  /** GitHub's signature check (commit.verification.verified); null when the answer did not say. */
  verified?: boolean | null;
}

export interface CommitsInfo {
  items: CommitInfo[];
  /** Page count from the Link header at 100 a page; null when everything fit in one page. */
  lastPage: number | null;
  /** The oldest page of a longer history (its last item is the first commit); null or missing when not read. */
  oldest?: CommitInfo[] | null;
}

export interface ContributorInfo {
  login: string;
  type: string;
  contributions: number;
}

export interface UserInfo {
  login: string;
  type: string;
  createdAt: string;
  publicRepos: number;
  followers: number;
  /** The website on the GitHub profile (the "blog" field); null when none or not read. */
  blog?: string | null;
}

export interface TreeInfo {
  truncated: boolean;
  /** The root tree SHA (two repos with the same root SHA hold exactly the same files). */
  sha?: string | null;
  /** `sha` is the blob SHA of each file (same content, same SHA, whatever its path). */
  entries: Array<{ path: string; type: string; size: number | null; sha?: string | null }>;
}

export interface ReleaseInfo {
  tag: string;
  publishedAt: string | null;
  draft: boolean;
}

export interface CiRun {
  conclusion: string | null;
  status: string;
  createdAt: string;
  name: string;
}

export interface CiInfo {
  total: number;
  latest: CiRun | null;
  /** The latest runs, newest first (up to 5). */
  recent?: CiRun[];
}

/** One issue or pull request (the issues endpoint lists both). */
export interface IssueInfo {
  pr: boolean;
  state: string;
  /** Pull requests only: merged into the repo. */
  merged: boolean;
  authorLogin: string | null;
  authorType: string | null;
  createdAt: string | null;
}

/** One push to the repo, as GitHub's own event feed recorded it (a time nobody can backdate). */
export interface PushInfo {
  at: string;
  actor: string | null;
  /** "refs/heads/main" */
  ref: string | null;
}

export interface PushesInfo {
  items: PushInfo[];
  /** True when the feed page was full: older events exist that were not read. */
  truncated: boolean;
  /** Time of the oldest event read (any kind); null when the feed is empty. */
  oldestEventAt: string | null;
}

export interface CompareInfo {
  status: string;
  aheadBy: number;
  behindBy: number;
}

export interface BuilderFacts {
  repoStatus: number;
  repo: RepoInfo | null;
  commitsStatus: number | null;
  commits: CommitsInfo | null;
  contributors: ContributorInfo[] | null;
  users: UserInfo[];
  readmeStatus: number | null;
  readme: { size: number; text: string } | null;
  treeStatus: number | null;
  tree: TreeInfo | null;
  releases: ReleaseInfo[] | null;
  ci: CiInfo | null;
  compare: CompareInfo | null;
  /** The repo owner's profile (user or organisation); undefined or null when not read. */
  owner?: UserInfo | null;
  /** The newest issues and pull requests; null when not readable (or issues are off). */
  issues?: IssueInfo[] | null;
  /** Bytes of code per language (GitHub linguist); null when not readable. */
  languages?: Record<string, number> | null;
  /** Pushes from the public event feed (recent weeks only); null or missing when not readable. */
  pushes?: PushesInfo | null;
  /** Calls that did not answer (network, 5xx): the facts are incomplete. */
  failed: string[];
}

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' ? (v as J) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const trimRepo = (b: unknown): RepoInfo => {
  const r = obj(b);
  const parent = r.parent ? obj(r.parent) : null;
  const lic = r.license ? obj(r.license) : null;
  return {
    fullName: str(r.full_name) ?? '',
    htmlUrl: str(r.html_url) ?? '',
    private: r.private === true,
    fork: r.fork === true,
    archived: r.archived === true,
    createdAt: str(r.created_at) ?? '',
    pushedAt: str(r.pushed_at),
    description: str(r.description),
    homepage: str(r.homepage),
    defaultBranch: str(r.default_branch) ?? 'main',
    stars: num(r.stargazers_count),
    forks: num(r.forks_count),
    watchers: num(r.subscribers_count),
    license: lic ? (str(lic.spdx_id) ?? str(lic.name)) : null,
    sizeKb: num(r.size),
    openIssues: num(r.open_issues_count),
    owner: { login: str(obj(r.owner).login) ?? '', type: str(obj(r.owner).type) ?? '' },
    parent: parent
      ? {
          fullName: str(parent.full_name) ?? '',
          owner: str(obj(parent.owner).login) ?? '',
          defaultBranch: str(parent.default_branch) ?? 'main',
          createdAt: str(parent.created_at),
        }
      : null,
  };
};

const trimCommits = (b: unknown, headers: Headers): CommitsInfo => {
  const items = (Array.isArray(b) ? b : []).map((x): CommitInfo => {
    const c = obj(x);
    const commit = obj(c.commit);
    const author = c.author ? obj(c.author) : null;
    const verification = commit.verification ? obj(commit.verification) : null;
    return {
      sha: str(c.sha) ?? '',
      authorDate: str(obj(commit.author).date),
      committerDate: str(obj(commit.committer).date),
      authorLogin: author ? str(author.login) : null,
      authorType: author ? str(author.type) : null,
      message: (str(commit.message) ?? '').slice(0, 200),
      verified: verification && typeof verification.verified === 'boolean' ? verification.verified : null,
    };
  });
  const link = headers.get('link') ?? '';
  const last = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link);
  return { items, lastPage: last?.[1] ? Number(last[1]) : null };
};

const trimContributors = (b: unknown): ContributorInfo[] =>
  (Array.isArray(b) ? b : []).map((x) => {
    const c = obj(x);
    return { login: str(c.login) ?? '', type: str(c.type) ?? '', contributions: num(c.contributions) };
  });

const trimUser = (b: unknown): UserInfo => {
  const u = obj(b);
  return {
    login: str(u.login) ?? '',
    type: str(u.type) ?? '',
    createdAt: str(u.created_at) ?? '',
    publicRepos: num(u.public_repos),
    followers: num(u.followers),
    blog: str(u.blog)?.slice(0, 200) || null,
  };
};

const README_CAP = 50_000;
const trimReadme = (b: unknown): { size: number; text: string } => {
  const r = obj(b);
  const content = str(r.content) ?? '';
  const text = str(r.encoding) === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content;
  return { size: num(r.size), text: text.slice(0, README_CAP) };
};

const TREE_CAP = 5000;
const trimTree = (b: unknown): TreeInfo => {
  const t = obj(b);
  const entries = (Array.isArray(t.tree) ? t.tree : []).slice(0, TREE_CAP).map((x) => {
    const e = obj(x);
    return { path: str(e.path) ?? '', type: str(e.type) ?? '', size: typeof e.size === 'number' ? e.size : null, sha: str(e.sha) };
  });
  return { truncated: t.truncated === true || (Array.isArray(t.tree) && t.tree.length > TREE_CAP), sha: str(t.sha), entries };
};

/** A repo's file tree (for the LARP copy check against an upstream). Null when not readable. */
export async function readTree(owner: string, repo: string, ref: string): Promise<TreeInfo | null> {
  const r = await ghGet<TreeInfo>(`/repos/${enc(owner)}/${enc(repo)}/git/trees/${enc(ref)}?recursive=1`, { trim: trimTree });
  return r.status === 200 ? r.body : null;
}

/** A repo's basic facts (the LARP copy check's upstream). Null when not readable. */
export async function readRepo(owner: string, repo: string): Promise<RepoInfo | null> {
  const r = await ghGet<RepoInfo>(`/repos/${enc(owner)}/${enc(repo)}`, { trim: trimRepo });
  return r.status === 200 ? r.body : null;
}

/** True when `owner/repo` has the commit `sha` (a shared first commit = a copied history), null when unknown. */
export async function hasCommit(owner: string, repo: string, sha: string): Promise<boolean | null> {
  const r = await ghGet<{ sha: string }>(`/repos/${enc(owner)}/${enc(repo)}/commits/${enc(sha)}`, {
    trim: (b) => ({ sha: (b as { sha?: unknown }).sha ?? null }),
  });
  if (r.status === 200) return true;
  if (r.status === 404 || r.status === 409) return false;
  return null;
}

/** The root package.json's name and repository link (read as text, never run). Null when there is none. */
export async function readPackageJson(owner: string, repo: string, ref: string): Promise<{ name: string | null; repository: string | null } | null> {
  const r = await ghGet<{ name: string | null; repository: string | null }>(
    `/repos/${enc(owner)}/${enc(repo)}/contents/package.json?ref=${enc(ref)}`,
    {
      trim: (b) => {
        const o = obj(b);
        const content = str(o.content) ?? '';
        let pkg: J = {};
        try {
          pkg = obj(JSON.parse(Buffer.from(content, 'base64').toString('utf8').slice(0, 200_000)));
        } catch {
          pkg = {};
        }
        const repoField = typeof pkg.repository === 'string' ? pkg.repository : str(obj(pkg.repository).url);
        return { name: str(pkg.name)?.slice(0, 214) ?? null, repository: repoField?.slice(0, 300) ?? null };
      },
    },
  );
  return r.status === 200 ? r.body : null;
}

const trimReleases = (b: unknown): ReleaseInfo[] =>
  (Array.isArray(b) ? b : []).map((x) => {
    const r = obj(x);
    return { tag: str(r.tag_name) ?? '', publishedAt: str(r.published_at) ?? str(r.created_at), draft: r.draft === true };
  });

const trimRuns = (b: unknown): CiInfo => {
  const r = obj(b);
  const runs = (Array.isArray(r.workflow_runs) ? r.workflow_runs : []).slice(0, 5).map((x): CiRun => {
    const w = obj(x);
    return { conclusion: str(w.conclusion), status: str(w.status) ?? '', createdAt: str(w.created_at) ?? '', name: (str(w.name) ?? '').slice(0, 80) };
  });
  return { total: num(r.total_count), latest: runs[0] ?? null, recent: runs };
};

const trimIssues = (b: unknown): IssueInfo[] =>
  (Array.isArray(b) ? b : []).map((x) => {
    const i = obj(x);
    const user = i.user ? obj(i.user) : null;
    const pr = i.pull_request ? obj(i.pull_request) : null;
    return {
      pr: pr !== null,
      state: str(i.state) ?? '',
      merged: pr !== null && typeof pr.merged_at === 'string',
      authorLogin: user ? str(user.login) : null,
      authorType: user ? str(user.type) : null,
      createdAt: str(i.created_at),
    };
  });

const EVENTS_PAGE = 100;
const trimEvents = (b: unknown): PushesInfo => {
  const all = Array.isArray(b) ? b : [];
  const times = all.map((x) => str(obj(x).created_at)).filter((t): t is string => !!t).sort();
  const items = all
    .filter((x) => obj(x).type === 'PushEvent')
    .map((x): PushInfo => {
      const e = obj(x);
      return { at: str(e.created_at) ?? '', actor: str(obj(e.actor).login), ref: str(obj(e.payload).ref) };
    });
  return { items, truncated: all.length >= EVENTS_PAGE, oldestEventAt: times[0] ?? null };
};

const trimLanguages = (b: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj(b)).slice(0, 30)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && k.length <= 60) out[k] = v;
  }
  return out;
};

const trimCompare = (b: unknown): CompareInfo => {
  const c = obj(b);
  return { status: str(c.status) ?? '', aheadBy: num(c.ahead_by), behindBy: num(c.behind_by) };
};

export interface OwnerRepo {
  name: string;
  fork: boolean;
  archived: boolean;
  pushedAt: string | null;
  description: string | null;
}

const trimOwnerRepos = (b: unknown): OwnerRepo[] =>
  (Array.isArray(b) ? b : []).map((x) => {
    const r = obj(x);
    return { name: str(r.name) ?? '', fork: r.fork === true, archived: r.archived === true, pushedAt: str(r.pushed_at), description: str(r.description) };
  });

const enc = encodeURIComponent;

/** A user's or organisation's public repos, most recently pushed first (to resolve a profile-only link). */
export async function listOwnerRepos(owner: string): Promise<OwnerRepo[] | null> {
  const r = await ghGet<OwnerRepo[]>(`/users/${enc(owner)}/repos?per_page=100&sort=pushed`, { trim: trimOwnerRepos });
  return r.status === 200 ? (r.body ?? []) : null;
}

/**
 * GitHub accounts of coding agents. A "Co-authored-by" trailer makes them
 * contributors of any repo that uses them (real case: `claude` and `codex`
 * counted as two human contributors with accounts "18 years older than the
 * repo"). They are tools, not team members.
 */
const AGENT_LOGINS = new Set([
  'claude', 'codex', 'copilot', 'cursoragent', 'devin-ai-integration', 'openhands-agent', 'google-labs-jules', 'github-actions', 'web-flow',
]);

export const isBotLogin = (login: string | null, type: string | null): boolean =>
  type === 'Bot' || (!!login && (/\[bot\]$|-bot$|^dependabot|^renovate/i.test(login) || AGENT_LOGINS.has(login.toLowerCase())));

/** Throws GithubError (no token, rate limited, network) when the repo itself cannot be read. */
export async function collectFacts(owner: string, repo: string): Promise<BuilderFacts> {
  const base = `/repos/${enc(owner)}/${enc(repo)}`;
  const failed: string[] = [];
  const r = await ghGet<RepoInfo>(base, { trim: trimRepo });
  const facts: BuilderFacts = {
    repoStatus: r.status,
    repo: r.status === 200 ? r.body : null,
    commitsStatus: null,
    commits: null,
    contributors: null,
    users: [],
    readmeStatus: null,
    readme: null,
    treeStatus: null,
    tree: null,
    releases: null,
    ci: null,
    compare: null,
    owner: null,
    issues: null,
    languages: null,
    pushes: null,
    failed,
  };
  if (!facts.repo) return facts;
  const info = facts.repo;
  const branch = enc(info.defaultBranch);

  const soft = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      // A rate limit or network failure on one call leaves that fact unknown.
      failed.push(`${name}: ${(e as Error).message}`);
      return null;
    }
  };

  const [commits, contributors, readme, tree, releases, runs, compare, issues, languages, events] = await Promise.all([
    soft('commits', () => ghGet<CommitsInfo>(`${base}/commits?sha=${branch}&per_page=100`, { trim: trimCommits })),
    soft('contributors', () => ghGet<ContributorInfo[]>(`${base}/contributors?per_page=100`, { trim: trimContributors })),
    soft('readme', () => ghGet<{ size: number; text: string }>(`${base}/readme`, { trim: trimReadme })),
    soft('tree', () => ghGet<TreeInfo>(`${base}/git/trees/${branch}?recursive=1`, { trim: trimTree })),
    soft('releases', () => ghGet<ReleaseInfo[]>(`${base}/releases?per_page=10`, { trim: trimReleases })),
    soft('actions', () => ghGet<CiInfo>(`${base}/actions/runs?branch=${branch}&per_page=5`, { trim: trimRuns })),
    info.fork && info.parent?.owner
      ? soft('compare', () =>
          ghGet<CompareInfo>(
            `${base}/compare/${enc(info.parent!.owner)}:${enc(info.parent!.defaultBranch)}...${enc(owner)}:${branch}`,
            { trim: trimCompare },
          ),
        )
      : Promise.resolve(null),
    soft('issues', () => ghGet<IssueInfo[]>(`${base}/issues?state=all&per_page=50`, { trim: trimIssues })),
    soft('languages', () => ghGet<Record<string, number>>(`${base}/languages`, { trim: trimLanguages })),
    soft('events', () => ghGet<PushesInfo>(`${base}/events?per_page=${EVENTS_PAGE}`, { trim: trimEvents })),
  ]);

  facts.commitsStatus = commits?.status ?? null;
  facts.commits = commits ? (commits.status === 200 ? commits.body : commits.status === 409 ? { items: [], lastPage: null } : null) : null;
  // A longer history: read its oldest page too, so the first commit and the real span are known.
  const lastPage = facts.commits?.lastPage ?? null;
  if (facts.commits && lastPage !== null && lastPage > 1) {
    const old = await soft('commits (oldest)', () =>
      ghGet<CommitsInfo>(`${base}/commits?sha=${branch}&per_page=100&page=${lastPage}`, { trim: trimCommits }),
    );
    facts.commits = { ...facts.commits, oldest: old?.status === 200 && old.body ? old.body.items : null };
  }
  facts.contributors = contributors ? (contributors.status === 200 ? (contributors.body ?? []) : contributors.status === 204 ? [] : null) : null;
  facts.readmeStatus = readme?.status ?? null;
  facts.readme = readme?.status === 200 ? readme.body : null;
  facts.treeStatus = tree?.status ?? null;
  facts.tree = tree?.status === 200 ? tree.body : null;
  facts.releases = releases?.status === 200 ? (releases.body ?? []) : null;
  facts.ci = runs?.status === 200 ? runs.body : null;
  facts.compare = compare?.status === 200 ? compare.body : null;
  facts.issues = issues?.status === 200 ? (issues.body ?? []) : null;
  facts.languages = languages?.status === 200 ? (languages.body ?? {}) : null;
  facts.pushes = events?.status === 200 ? events.body : null;

  const humans = (facts.contributors ?? []).filter((c) => !isBotLogin(c.login, c.type)).slice(0, 3);
  const users = await Promise.all(
    humans.map((c) => soft(`user ${c.login}`, () => ghGet<UserInfo>(`/users/${enc(c.login)}`, { trim: trimUser }))),
  );
  facts.users = users.filter((u): u is NonNullable<typeof u> => !!u && u.status === 200 && !!u.body).map((u) => u.body!);
  // The owner's profile: reused when the owner is one of the contributors read above.
  const ownerLogin = info.owner.login || owner;
  const known = facts.users.find((u) => u.login.toLowerCase() === ownerLogin.toLowerCase());
  if (known) facts.owner = known;
  else {
    const o = await soft('owner', () => ghGet<UserInfo>(`/users/${enc(ownerLogin)}`, { trim: trimUser }));
    facts.owner = o?.status === 200 ? o.body : null;
  }
  return facts;
}
