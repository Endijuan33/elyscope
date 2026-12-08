import { describe, expect, it } from 'vitest';
import {
  checkCi,
  checkCommitHistory,
  checkContributors,
  checkExists,
  checkFork,
  checkLicense,
  checkMatchesProject,
  checkPopularity,
  checkReadmeVsTree,
  checkRecentActivity,
  checkRepoAge,
  evaluateBuilder,
  fmtDuration,
  type BuilderContext,
} from '../../src/builder/checks.js';
import type { BuilderFacts, CommitInfo, RepoInfo } from '../../src/builder/collect.js';
import { scoreBuilder } from '../../src/builder/score.js';

const DAY = 86_400;
const LAUNCH = Date.parse('2026-11-09T16:20:33Z') / 1000;
const iso = (sec: number): string => new Date(sec * 1000).toISOString();

const repo = (over: Partial<RepoInfo> = {}): RepoInfo => ({
  fullName: 'acme/phoenix-app',
  htmlUrl: 'https://github.com/acme/phoenix-app',
  private: false,
  fork: false,
  archived: false,
  createdAt: iso(LAUNCH - 200 * DAY),
  pushedAt: iso(LAUNCH - DAY),
  description: 'Liquidation cover',
  homepage: null,
  defaultBranch: 'main',
  stars: 0,
  forks: 0,
  watchers: 0,
  license: null,
  sizeKb: 100,
  owner: { login: 'acme', type: 'Organization' },
  parent: null,
  ...over,
});

const commit = (sec: number, login = 'dev1', message = 'work'): CommitInfo => ({
  sha: `${sec}`,
  authorDate: iso(sec),
  committerDate: iso(sec),
  authorLogin: login,
  authorType: login.endsWith('[bot]') ? 'Bot' : 'User',
  message,
});

/** 30 commits on 30 days, the last one a day before launch. */
const history = (): CommitInfo[] => Array.from({ length: 30 }, (_, i) => commit(LAUNCH - DAY - i * 3 * DAY)).reverse().reverse();

function facts(over: Partial<BuilderFacts> = {}): BuilderFacts {
  return {
    repoStatus: 200,
    repo: repo(),
    commitsStatus: 200,
    commits: { items: history(), lastPage: null },
    contributors: [
      { login: 'dev1', type: 'User', contributions: 25 },
      { login: 'dev2', type: 'User', contributions: 5 },
    ],
    users: [
      { login: 'dev1', type: 'User', createdAt: iso(LAUNCH - 3 * 365 * DAY), publicRepos: 20, followers: 30 },
      { login: 'dev2', type: 'User', createdAt: iso(LAUNCH - 2 * 365 * DAY), publicRepos: 8, followers: 3 },
    ],
    readmeStatus: 200,
    readme: { size: 100, text: '# Phoenix Cover\nThe PHNX protocol app.' },
    treeStatus: 200,
    tree: { truncated: false, entries: [{ path: 'README.md', type: 'blob', size: 10 }, ...['index', 'pool', 'quote', 'vault', 'cli'].map((n) => ({ path: `src/${n}.ts`, type: 'blob', size: 10 }))] },
    releases: [],
    ci: { total: 3, latest: { conclusion: 'success', status: 'completed', createdAt: iso(LAUNCH), name: 'ci' } },
    compare: null,
    failed: [],
    ...over,
  };
}

const ctx = (over: Partial<BuilderContext> = {}): BuilderContext => ({
  name: 'Phoenix Cover',
  symbol: 'PHNX',
  handle: 'phoenixcover_',
  websiteLabel: 'phoenix-cover',
  launchedAt: LAUNCH,
  nowSec: LAUNCH + DAY,
  websiteHost: 'phoenix-cover.trade',
  ...over,
});

describe('builder checks (pure)', () => {
  it('exists: missing, private and empty repos are red flags', () => {
    expect(checkExists(facts())).toMatchObject({ pass: true, reason: 'public repo' });
    expect(checkExists(facts({ repoStatus: 404, repo: null }))).toMatchObject({ pass: false, red: true, reason: 'repo missing' });
    expect(checkExists(facts({ repo: repo({ private: true }) }))).toMatchObject({ red: true, reason: 'repo is private' });
    expect(checkExists(facts({ commitsStatus: 409, commits: { items: [], lastPage: null } }))).toMatchObject({ red: true, reason: 'empty repo' });
    expect(checkExists(facts({ repo: repo({ archived: true }) }))).toMatchObject({ pass: true, quality: 0.5 });
  });

  it('matches: name, symbol, website or X handle somewhere in the repo; none is a red flag', () => {
    expect(checkMatchesProject(facts(), ctx())).toMatchObject({ pass: true });
    expect(checkMatchesProject(facts({ readme: null, repo: repo({ fullName: 'phoenixcover_/x', description: null }) }), ctx()).reason).toBe(
      'owner is the X handle @phoenixcover_',
    );
    expect(checkMatchesProject(facts({ readme: null, repo: repo({ fullName: 'z/y', description: null, homepage: 'https://www.phoenix-cover.trade' }) }), ctx()).reason).toBe(
      'homepage is the project website',
    );
    const other = facts({ readme: { size: 1, text: 'An SDK for something else' }, repo: repo({ fullName: 'big/sdk', description: 'SDK' }) });
    expect(checkMatchesProject(other, ctx())).toMatchObject({ pass: false, red: true });
  });

  it('fork: nothing changed is red (fresh says so), a few commits is weak, real work passes', () => {
    const forked = repo({ fork: true, parent: { fullName: 'orig/app', owner: 'orig', defaultBranch: 'main', createdAt: null }, createdAt: iso(LAUNCH - 2 * DAY) });
    expect(checkFork(facts({ repo: forked, compare: { status: 'identical', aheadBy: 0, behindBy: 0 } }), ctx())).toMatchObject({
      red: true,
      reason: 'fresh fork of orig/app, nothing changed',
    });
    const oldFork = { ...forked, createdAt: iso(LAUNCH - 90 * DAY) };
    expect(checkFork(facts({ repo: oldFork, compare: { status: 'ahead', aheadBy: 2, behindBy: 0 } }), ctx()).reason).toBe('fork of orig/app, only 2 own commits');
    const five = checkFork(facts({ repo: oldFork, compare: { status: 'ahead', aheadBy: 5, behindBy: 0 } }), ctx());
    expect(five.pass).toBe(false);
    expect(five.red).toBeFalsy();
    expect(checkFork(facts({ repo: oldFork, compare: { status: 'ahead', aheadBy: 40, behindBy: 3 } }), ctx())).toMatchObject({ pass: true, quality: 0.7 });
    expect(checkFork(facts({ repo: oldFork, compare: null }), ctx()).pass).toBeNull();
  });

  it('age: a repo made days before launch is a flag, not a red flag', () => {
    expect(checkRepoAge(facts({ repo: repo({ createdAt: iso(LAUNCH - 2 * DAY) }) }), ctx())).toMatchObject({ pass: false, reason: 'repo created 2 days before launch' });
    expect(checkRepoAge(facts({ repo: repo({ createdAt: iso(LAUNCH - 2 * DAY) }) }), ctx()).red).toBeUndefined();
    expect(checkRepoAge(facts({ repo: repo({ createdAt: iso(LAUNCH + 3600) }) }), ctx()).reason).toBe('repo created 1 hour after the launch');
    expect(checkRepoAge(facts({ repo: repo({ createdAt: iso(LAUNCH - 20 * DAY) }) }), ctx())).toMatchObject({ pass: true, quality: 0.7 });
    expect(checkRepoAge(facts(), ctx())).toMatchObject({ pass: true, quality: 1, reason: 'repo 7 months older than the launch' });
    expect(checkRepoAge(facts(), ctx({ launchedAt: null })).pass).toBeNull();
  });

  it('commits: spread over time passes; a dump or a burst just before launch is red', () => {
    expect(checkCommitHistory(facts(), ctx())).toMatchObject({ pass: true, reason: '30 commits on 30 days over 3 months' });
    const dump = facts({ commits: { items: [commit(LAUNCH - 3 * 3600, 'dev1', 'Initial commit')], lastPage: null } });
    expect(checkCommitHistory(dump, ctx())).toMatchObject({ red: true, reason: 'single dump commit ("Initial commit") 3 hours before launch' });
    const oldDump = checkCommitHistory(dump, ctx({ launchedAt: LAUNCH + 200 * DAY }));
    expect(oldDump.pass).toBe(false);
    expect(oldDump.red).toBeFalsy();
    const burst = facts({ commits: { items: Array.from({ length: 33 }, (_, i) => commit(LAUNCH - DAY + i * 10)), lastPage: null } });
    expect(checkCommitHistory(burst, ctx())).toMatchObject({ red: true, reason: 'all 33 commits within 5 minutes 24 hours before launch' });
    const bots = facts({ commits: { items: [commit(LAUNCH - 9 * DAY, 'renovate[bot]'), commit(LAUNCH - 2 * DAY, 'dependabot[bot]')], lastPage: null } });
    expect(checkCommitHistory(bots, ctx())).toMatchObject({ red: true, reason: 'only bot commits' });
    const thin = facts({ commits: { items: [commit(LAUNCH - 30 * DAY), commit(LAUNCH - 20 * DAY), commit(LAUNCH - 10 * DAY)], lastPage: null } });
    expect(checkCommitHistory(thin, ctx())).toMatchObject({ pass: false, reason: 'thin history: 3 commits on 3 days' });
    const paged = facts({ commits: { items: history(), lastPage: 4 } });
    expect(checkCommitHistory(paged, ctx()).reason).toBe('301+ commits on 30+ days over 3 months+');
  });

  it('contributors: brand-new accounts with no history fail (not a red flag on their own), aged accounts pass', () => {
    expect(checkContributors(facts(), ctx())).toMatchObject({ pass: true, reason: '2 contributors, accounts up to 2 years older than the repo' });
    const created = LAUNCH - 2 * DAY;
    const fresh = facts({
      repo: repo({ createdAt: iso(created) }),
      contributors: [{ login: 'newbie', type: 'User', contributions: 1 }],
      users: [{ login: 'newbie', type: 'User', createdAt: iso(created - 600), publicRepos: 1, followers: 0 }],
    });
    const f = checkContributors(fresh, ctx());
    expect(f).toMatchObject({ pass: false, reason: 'brand-new contributor account (newbie created 10 minutes before the repo)' });
    // Most real first launches come from a new account: it scores zero and the buy gate needs 30 days, but it is not a red flag.
    expect(f.red).toBeFalsy();
    const mixed = facts({
      users: [
        { login: 'dev1', type: 'User', createdAt: iso(LAUNCH - 3 * 365 * DAY), publicRepos: 20, followers: 30 },
        { login: 'dev2', type: 'User', createdAt: iso(LAUNCH - 201 * DAY), publicRepos: 0, followers: 0 },
      ],
    });
    const m = checkContributors(mixed, ctx());
    expect(m).toMatchObject({ pass: false, reason: '2 contributors, 1 brand-new account' });
    expect(m.red).toBeFalsy();
    expect(checkContributors(facts({ contributors: [{ login: 'github-actions[bot]', type: 'Bot', contributions: 9 }] }), ctx()).red).toBe(true);
    expect(checkContributors(facts({ contributors: null }), ctx()).pass).toBeNull();
  });

  it('activity: commits or releases after the first push', () => {
    expect(checkRecentActivity(facts(), ctx())).toMatchObject({ pass: true });
    const once = facts({ repo: repo({ createdAt: iso(LAUNCH - DAY) }), commits: { items: [commit(LAUNCH - DAY)], lastPage: null } });
    expect(checkRecentActivity(once, ctx())).toMatchObject({ pass: false, reason: 'no commits after the first push' });
    const released = { ...once, releases: [{ tag: 'v1', publishedAt: iso(LAUNCH + DAY), draft: false }] };
    expect(checkRecentActivity(released, ctx()).pass).toBe(true);
  });

  it('README vs file tree: code passes, a readme-only repo claiming a product is red', () => {
    expect(checkReadmeVsTree(facts())).toMatchObject({ pass: true, reason: '5 code files' });
    const only = facts({ tree: { truncated: false, entries: [{ path: 'README.md', type: 'blob', size: 900 }, { path: 'LICENSE', type: 'blob', size: 1 }] } });
    expect(checkReadmeVsTree(only)).toMatchObject({ red: true, reason: 'readme-only repo (2 files), yet it describes a protocol' });
    const docs = facts({ readme: { size: 1, text: 'notes' }, repo: repo({ description: null }), tree: { truncated: false, entries: [{ path: 'docs/a.pdf', type: 'blob', size: 1 }] } });
    expect(checkReadmeVsTree(docs)).toMatchObject({ red: true, reason: 'no code files (1 files)' });
    expect(checkReadmeVsTree(facts({ tree: { truncated: true, entries: [] } })).pass).toBe(true);
  });

  it('CI, license and stars are light signals', () => {
    expect(checkCi(facts()).reason).toBe('latest CI run passed');
    expect(checkCi(facts({ ci: { total: 1, latest: { conclusion: 'failure', status: 'completed', createdAt: '', name: 'ci' } } })).pass).toBe(false);
    expect(checkCi(facts({ ci: { total: 0, latest: null } })).pass).toBeNull();
    expect(checkCi(facts({ ci: { total: 1, latest: { conclusion: null, status: 'in_progress', createdAt: '', name: 'ci' } } })).pass).toBeNull();
    expect(checkLicense(facts({ repo: repo({ license: 'MIT' }) })).reason).toBe('MIT license');
    expect(checkLicense(facts()).reason).toBe('no license');
    expect(checkPopularity(facts({ repo: repo({ stars: 1918, forks: 589 }) }))).toMatchObject({ pass: true, quality: 1 });
  });
});

describe('scoreBuilder', () => {
  it('real-looking evidence is ok with a score; a thin repo is weak', () => {
    const ok = scoreBuilder(evaluateBuilder(facts(), ctx()));
    expect(ok.verdict).toBe('ok');
    expect(ok.score).toBeGreaterThanOrEqual(60);
    expect(ok.reasons[0]).toBe('2 contributors, accounts up to 2 years older than the repo');

    const thin = facts({
      repo: repo({ createdAt: iso(LAUNCH - 3 * DAY) }),
      commits: { items: [commit(LAUNCH - 3 * DAY + 60), commit(LAUNCH - 2 * DAY), commit(LAUNCH - DAY)], lastPage: null },
      contributors: [{ login: 'dev1', type: 'User', contributions: 3 }],
      users: [{ login: 'dev1', type: 'User', createdAt: iso(LAUNCH - 3 * 365 * DAY), publicRepos: 20, followers: 30 }],
      ci: { total: 0, latest: null },
    });
    const weak = scoreBuilder(evaluateBuilder(thin, ctx()));
    expect(weak.verdict).toBe('weak');
    expect(weak.score).toBeLessThan(60);
  });

  it('a red flag caps the score and stars never lift it', () => {
    const famous = facts({
      repo: repo({ fullName: 'big/sdk', description: 'SDK', stars: 50_000, forks: 9_000, license: 'MIT', createdAt: iso(LAUNCH - 900 * DAY) }),
      readme: { size: 1, text: 'An SDK' },
    });
    const s = scoreBuilder(evaluateBuilder(famous, ctx()));
    expect(s.verdict).toBe('red_flag');
    expect(s.score).toBeLessThanOrEqual(20);
    expect(s.reasons).toEqual([
      'LARP: links to big/sdk, a well-known repo that does not mention the project',
      'repo does not mention the project (name, symbol, website or X handle)',
    ]);
  });

  it('formats durations for humans', () => {
    expect(fmtDuration(300)).toBe('5 minutes');
    expect(fmtDuration(86_401)).toBe('24 hours');
    expect(fmtDuration(2 * DAY)).toBe('2 days');
    expect(fmtDuration(200 * DAY)).toBe('7 months');
    expect(fmtDuration(3 * 365 * DAY)).toBe('3 years');
  });
});
