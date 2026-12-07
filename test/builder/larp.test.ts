/**
 * LARP detection (src/builder/larp.ts): every kind with hand-made GitHub facts,
 * the upstream copy check with mocked GitHub answers (package.json, the
 * upstream repo, its tree, its commits), and the effect: a red flag (never a
 * signal) and a plain "Not bought: LARP: ..." at the buy gate. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realBuilderGate } from '../../src/agent/gate.js';
import { evaluateBuilder, type BuilderContext } from '../../src/builder/checks.js';
import type { BuilderFacts, CommitInfo, RepoInfo, TreeInfo } from '../../src/builder/collect.js';
import { resetGithubStateForTest, setGithubTokenForTest } from '../../src/builder/github.js';
import { buyEvidence } from '../../src/builder/index.js';
import { checkLarp, collectLarpFacts, upstreamCandidate, type LarpFacts } from '../../src/builder/larp.js';
import { scoreBuilder } from '../../src/builder/score.js';
import { useTestDb } from '../../src/db.js';

const DAY = 86_400;
const LAUNCH = Date.parse('2026-11-20T12:00:00Z') / 1000;
const iso = (sec: number): string => new Date(sec * 1000).toISOString();
const sha = (n: number): string => n.toString(16).padStart(40, '0');

const repo = (over: Partial<RepoInfo> = {}): RepoInfo => ({
  fullName: 'phoenixlabs/phoenix-dex',
  htmlUrl: 'https://github.com/phoenixlabs/phoenix-dex',
  private: false,
  fork: false,
  archived: false,
  createdAt: iso(LAUNCH - 200 * DAY),
  pushedAt: iso(LAUNCH - DAY),
  description: 'Phoenix DEX on Elysium',
  homepage: null,
  defaultBranch: 'main',
  stars: 4,
  forks: 0,
  watchers: 1,
  license: 'MIT',
  sizeKb: 500,
  openIssues: 0,
  owner: { login: 'phoenixlabs', type: 'User' },
  parent: null,
  ...over,
});

const commit = (sec: number, login = 'dev1', message = 'work', s = sha(sec)): CommitInfo => ({
  sha: s,
  authorDate: iso(sec),
  committerDate: iso(sec),
  authorLogin: login,
  authorType: 'User',
  message,
  verified: null,
});

const files = (paths: string[]): TreeInfo => ({
  truncated: false,
  sha: 'f'.repeat(40),
  entries: paths.map((path, i) => ({ path, type: 'blob', size: 100, sha: sha(1000 + i) })),
});

const CODE = ['src/router.ts', 'src/pool.ts', 'src/quote.ts', 'src/app.tsx', 'contracts/Pool.sol', 'contracts/Router.sol'];

function facts(over: Partial<BuilderFacts> = {}): BuilderFacts {
  return {
    repoStatus: 200,
    repo: repo(),
    commitsStatus: 200,
    commits: { items: Array.from({ length: 30 }, (_, i) => commit(LAUNCH - DAY - i * 4 * DAY, i % 3 ? 'dev1' : 'dev2')), lastPage: null },
    contributors: [
      { login: 'dev1', type: 'User', contributions: 20 },
      { login: 'dev2', type: 'User', contributions: 10 },
    ],
    users: [
      { login: 'dev1', type: 'User', createdAt: iso(LAUNCH - 900 * DAY), publicRepos: 20, followers: 10 },
      { login: 'dev2', type: 'User', createdAt: iso(LAUNCH - 700 * DAY), publicRepos: 8, followers: 3 },
    ],
    readmeStatus: 200,
    readme: { size: 100, text: '# Phoenix DEX\nThe PHNX swap app and its contracts.' },
    treeStatus: 200,
    tree: files(['README.md', ...CODE]),
    releases: [],
    ci: null,
    compare: null,
    owner: { login: 'phoenixlabs', type: 'User', createdAt: iso(LAUNCH - 900 * DAY), publicRepos: 9, followers: 5 },
    issues: [],
    languages: { TypeScript: 70, Solidity: 30 },
    failed: [],
    ...over,
  };
}

const ctx = (over: Partial<BuilderContext> = {}): BuilderContext => ({
  name: 'Phoenix DEX',
  symbol: 'PHNX',
  handle: 'phoenixlabs',
  websiteLabel: null,
  launchedAt: LAUNCH,
  nowSec: LAUNCH + DAY,
  websiteHost: null,
  tokenAddress: null,
  linkSource: 'api:website',
  claims: 'Phoenix DEX: a swap app with audited smart contracts on Elysium.',
  ...over,
});

const reason = (f: BuilderFacts, c: BuilderContext = ctx(), larp: LarpFacts | null = null): string => checkLarp(f, c, larp).reason;

describe('LARP kinds (pure)', () => {
  it('a real repo shows no LARP sign', () => {
    expect(checkLarp(facts(), ctx())).toMatchObject({ pass: true, reason: 'no LARP signs' });
    expect(scoreBuilder(evaluateBuilder(facts(), ctx())).verdict).toBe('ok');
  });

  it('README only, no code', () => {
    expect(reason(facts({ tree: files(['README.md', 'docs/whitepaper.md', 'LICENSE']) }))).toBe('LARP: README only, no code');
  });

  it('a create-next-app template with no own changes', () => {
    const tpl = facts({
      tree: files(['README.md', 'app/page.tsx', 'app/layout.tsx', 'next.config.ts', 'package.json', 'public/next.svg']),
      commits: { items: [commit(LAUNCH - 2 * DAY, 'dev1', 'Initial commit from Create Next App')], lastPage: null },
    });
    expect(reason(tpl)).toBe('LARP: create-next-app template with no own changes');
  });

  it('very little code for what it claims', () => {
    const tiny = facts({ tree: files(['README.md', 'index.js']), readme: { size: 1, text: 'The Phoenix protocol: a trading engine for Elysium.' } });
    expect(reason(tiny)).toBe('LARP: very little code (1 file) for what it claims (swap)');
  });

  it('all code pushed in one burst right before launch by a brand-new account', () => {
    const burst = facts({
      commits: { items: [commit(LAUNCH - 3 * DAY, 'fresh1', 'add everything'), commit(LAUNCH - 3 * DAY - 600, 'fresh1', 'init')], lastPage: null },
      contributors: [{ login: 'fresh1', type: 'User', contributions: 2 }],
      users: [{ login: 'fresh1', type: 'User', createdAt: iso(LAUNCH - 5 * DAY), publicRepos: 1, followers: 0 }],
      owner: { login: 'fresh1', type: 'User', createdAt: iso(LAUNCH - 5 * DAY), publicRepos: 1, followers: 0 },
    });
    expect(reason(burst)).toBe('LARP: all code pushed in one burst right before launch by a brand-new account (fresh1, 5 days old at launch)');
  });

  it('commits dated before the only author account existed', () => {
    const backdated = facts({
      commits: { items: Array.from({ length: 20 }, (_, i) => commit(LAUNCH - 10 * DAY - i * 30 * DAY, 'solo')), lastPage: null },
      contributors: [{ login: 'solo', type: 'User', contributions: 20 }],
      users: [{ login: 'solo', type: 'User', createdAt: iso(LAUNCH - 60 * DAY), publicRepos: 3, followers: 1 }],
    });
    expect(reason(backdated)).toBe("LARP: commits dated before the only author's account existed (account made 2026-09-21, first commit 2025-04-19)");
  });

  it('a famous repo that does not mention the project (the KORILA case)', () => {
    const famous = facts({
      repo: repo({ fullName: 'hyperliquid-dex/hyperliquid-python-sdk', description: 'SDK for Hyperliquid API trading', stars: 1918 }),
      readme: { size: 1, text: 'hyperliquid python sdk' },
    });
    const c = ctx({ name: 'KORILA', symbol: 'KORILA', handle: null, claims: null });
    expect(reason(famous, c)).toBe('LARP: links to hyperliquid-dex/hyperliquid-python-sdk, a well-known repo that does not mention the project');
  });

  it("code that has nothing to do with the token's claims", () => {
    const tsOnly = facts({ tree: files(['README.md', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']) });
    expect(reason(tsOnly, ctx({ claims: 'Audited smart contracts for lending on Elysium.' }))).toBe('LARP: no smart contract code, yet the token claims smart contracts');
    const solOnly = facts({ tree: files(['README.md', 'contracts/A.sol', 'contracts/B.sol', 'contracts/C.sol', 'contracts/D.sol']) });
    expect(reason(solOnly, ctx({ claims: 'An AI trading bot for Elysium.' }))).toBe('LARP: only contract code, yet the token claims an app or a bot');
    // claims of both kinds, with either kind of code: not a LARP
    expect(checkLarp(tsOnly, ctx({ claims: 'A swap app with smart contracts.' })).pass).toBe(true);
  });

  it('a LARP is a red flag: never a signal, never bought, said in plain words', () => {
    const larp = facts({ tree: files(['README.md', 'docs/a.md']) });
    const checks = evaluateBuilder(larp, ctx());
    const s = scoreBuilder(checks);
    expect(s.verdict).toBe('red_flag');
    expect(s.reasons[0]).toBe('LARP: README only, no code');
    const ev = buyEvidence(larp, checks);
    expect(ev.larp).toBe('LARP: README only, no code');
    // even if a verdict were ok, the gate says why in its own words
    const gate = realBuilderGate(
      { verdict: 'ok', score: 90, facts: JSON.stringify({ evidence: { ...ev, strongMatch: true, ownerCreatedAt: iso(LAUNCH - 900 * DAY) } }), list: null },
      { buyMinScore: 70, buyRequireStrongMatch: true, buyMinAccountAgeDays: 30 },
      LAUNCH,
    );
    expect(gate).toEqual({ ok: false, reason: 'Not bought: LARP: README only, no code' });
  });
});

describe('the obvious upstream', () => {
  it('package.json repository, a well-known package name, or a repo the README links twice or clones', () => {
    expect(upstreamCandidate(facts(), { name: 'x', repository: 'git+https://github.com/Uniswap/v4-core.git' })).toEqual({ fullName: 'Uniswap/v4-core', via: 'package' });
    expect(upstreamCandidate(facts(), { name: '@uniswap/v4-core', repository: null })).toEqual({ fullName: 'Uniswap/v4-core', via: 'package' });
    const cloned = facts({ readme: { size: 1, text: '```\ngit clone https://github.com/Uniswap/v4-core.git\n```' } });
    expect(upstreamCandidate(cloned, null)).toEqual({ fullName: 'Uniswap/v4-core', via: 'readme' });
    // one boilerplate link (create-next-app's vercel/next.js) is not an upstream, nor the repo itself or its owner's other repos
    expect(upstreamCandidate(facts({ readme: { size: 1, text: 'see https://github.com/vercel/next.js' } }), null)).toBeNull();
    expect(upstreamCandidate(facts({ readme: { size: 1, text: 'github.com/phoenixlabs/sdk github.com/phoenixlabs/sdk' } }), null)).toBeNull();
  });
});

describe('a renamed copy of a public repo (mocked GitHub)', () => {
  const UP_FILES = ['README.md', 'src/PoolManager.sol', 'src/libraries/Hooks.sol', 'src/libraries/TickMath.sol', 'src/types/PoolKey.sol', 'test/PoolManager.t.sol'];
  const ownTree = {
    sha: 'a'.repeat(40),
    truncated: false,
    tree: UP_FILES.map((path, i) => ({ path: path.replace('PoolManager', 'PhoenixManager'), type: 'blob', size: 100, sha: sha(5000 + i) })),
  };
  let calls: string[] = [];

  function mock(answers: Record<string, unknown>): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = String(url).slice('https://api.github.com'.length);
        calls.push(path);
        const rate = { 'x-ratelimit-remaining': '4000', 'content-type': 'application/json' };
        if (path in answers) return new Response(JSON.stringify(answers[path]), { status: 200, headers: rate });
        return new Response('{"message":"Not Found"}', { status: 404, headers: rate });
      }),
    );
  }

  beforeEach(() => {
    useTestDb();
    resetGithubStateForTest();
    setGithubTokenForTest('ghp_test_only_not_a_real_token');
    calls = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setGithubTokenForTest(undefined);
  });

  const copyFacts = (): BuilderFacts =>
    facts({
      tree: { truncated: false, sha: ownTree.sha, entries: [...ownTree.tree, { path: 'package.json', type: 'blob', size: 10, sha: sha(9) }] },
      commits: { items: [commit(LAUNCH - DAY, 'dev1', 'rename', sha(77)), commit(LAUNCH - 400 * DAY, 'dev1', 'initial', sha(1))], lastPage: null },
    });

  it('the same files under new names (blob SHAs), found through package.json: renamed copy', async () => {
    const pkg = Buffer.from(JSON.stringify({ name: '@uniswap/v4-core', version: '1.0.0' })).toString('base64');
    mock({
      '/repos/phoenixlabs/phoenix-dex/contents/package.json?ref=main': { encoding: 'base64', content: pkg },
      '/repos/Uniswap/v4-core': { full_name: 'Uniswap/v4-core', default_branch: 'main', stargazers_count: 900, owner: { login: 'Uniswap', type: 'Organization' } },
      '/repos/Uniswap/v4-core/git/trees/main?recursive=1': { sha: 'b'.repeat(40), truncated: false, tree: UP_FILES.map((path, i) => ({ path, type: 'blob', size: 100, sha: sha(5000 + i) })) },
    });
    const f = copyFacts();
    const larp = await collectLarpFacts(f);
    expect(larp.packageName).toBe('@uniswap/v4-core');
    expect(larp.upstream).toMatchObject({ fullName: 'Uniswap/v4-core', via: 'package', sharesFirstCommit: false });
    expect(calls).toEqual([
      '/repos/phoenixlabs/phoenix-dex/contents/package.json?ref=main',
      '/repos/Uniswap/v4-core',
      '/repos/Uniswap/v4-core/git/trees/main?recursive=1',
      `/repos/Uniswap/v4-core/commits/${sha(1)}`,
    ]);
    expect(checkLarp(f, ctx(), larp).reason).toBe('LARP: renamed copy of Uniswap/v4-core');
    const s = scoreBuilder(evaluateBuilder(f, ctx(), larp));
    expect(s.verdict).toBe('red_flag');
  });

  it('a copied history: the upstream has this repo first commit', async () => {
    mock({
      '/repos/Uniswap/v4-core': { full_name: 'Uniswap/v4-core', default_branch: 'main', stargazers_count: 900, owner: { login: 'Uniswap', type: 'Organization' } },
      '/repos/Uniswap/v4-core/git/trees/main?recursive=1': { sha: 'c'.repeat(40), truncated: false, tree: [] },
      [`/repos/Uniswap/v4-core/commits/${sha(1)}`]: { sha: sha(1) },
    });
    const f = { ...copyFacts(), readme: { size: 1, text: 'git clone https://github.com/Uniswap/v4-core' } };
    f.tree = { ...f.tree!, entries: f.tree!.entries.filter((e) => e.path !== 'package.json') };
    const larp = await collectLarpFacts(f);
    expect(larp.upstream).toMatchObject({ via: 'readme', sharesFirstCommit: true });
    expect(checkLarp(f, ctx(), larp).reason).toBe('LARP: renamed copy of Uniswap/v4-core');
  });

  it('an upstream with different files is not a copy; GitHub failures leave it unknown', async () => {
    mock({
      '/repos/Uniswap/v4-core': { full_name: 'Uniswap/v4-core', default_branch: 'main', stargazers_count: 900, owner: { login: 'Uniswap', type: 'Organization' } },
      '/repos/Uniswap/v4-core/git/trees/main?recursive=1': { sha: 'd'.repeat(40), truncated: false, tree: [{ path: 'x.sol', type: 'blob', sha: sha(42) }] },
    });
    const f = { ...copyFacts(), readme: { size: 1, text: 'Built on github.com/Uniswap/v4-core hooks, see github.com/Uniswap/v4-core' } };
    const larp = await collectLarpFacts(f);
    expect(checkLarp(f, ctx(), larp).pass).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad gateway', { status: 502 })));
    resetGithubStateForTest();
    useTestDb();
    expect((await collectLarpFacts(f)).upstream).toBeNull();
  });
});
