/**
 * Hardening of the builder check against gaming, from real cases (names and
 * addresses changed): a copycat token that points at a real project's website
 * and repo, coding-agent accounts counted as contributors, a brand-new account
 * with three empty repos, a long history judged by its newest page only, a
 * backdated or bulk-pushed history, padding commits, bought stars, vendored or
 * padded code. Pure checks on hand-made facts.
 */
import { describe, expect, it } from 'vitest';
import {
  BUILDER_RULES,
  checkCommitHistory,
  checkCommunity,
  checkContributors,
  checkMatchesProject,
  checkPopularity,
  checkReadmeVsTree,
  evaluateBuilder,
  isPaddingCommit,
  tokenLink,
  verifiedContributors,
  type BuilderContext,
} from '../../src/builder/checks.js';
import { isBotLogin, type BuilderFacts, type CommitInfo, type RepoInfo } from '../../src/builder/collect.js';
import { checkLarp } from '../../src/builder/larp.js';
import { extractAddresses, labelledTokenAddresses, siteEvidence } from '../../src/builder/links.js';
import { scoreBuilder, UNCONFIRMED_REASON } from '../../src/builder/score.js';

const DAY = 86_400;
const NOW = Date.parse('2026-12-07T12:00:00Z') / 1000;
const LAUNCH = NOW - 300;
const iso = (sec: number): string => new Date(sec * 1000).toISOString();
const TOKEN = '0x1111111111111111111111111111111111111111';
const REAL_TOKEN = '0x2222222222222222222222222222222222222222';
const CREATOR = '0x3333333333333333333333333333333333333333';

const repo = (over: Partial<RepoInfo> = {}): RepoInfo => ({
  fullName: 'tidepool-labs/tidepool',
  htmlUrl: 'https://github.com/tidepool-labs/tidepool',
  private: false,
  fork: false,
  archived: false,
  createdAt: iso(NOW - 300 * DAY),
  pushedAt: iso(NOW - DAY),
  description: 'Tidepool: a perps vault',
  homepage: 'https://tidepool.example',
  defaultBranch: 'main',
  stars: 3,
  forks: 1,
  watchers: 2,
  license: 'MIT',
  sizeKb: 2048,
  openIssues: 0,
  owner: { login: 'tidepool-labs', type: 'Organization' },
  parent: null,
  ...over,
});

const commit = (sec: number, login: string | null = 'dev1', message = 'work'): CommitInfo => ({
  sha: `${sec}-${login}-${message}`,
  authorDate: iso(sec),
  committerDate: iso(sec),
  authorLogin: login,
  authorType: 'User',
  message,
});

const spread = (n: number, everyDays: number, endSec = NOW - DAY): CommitInfo[] => Array.from({ length: n }, (_, i) => commit(endSec - i * everyDays * DAY));

function facts(over: Partial<BuilderFacts> = {}): BuilderFacts {
  return {
    repoStatus: 200,
    repo: repo(),
    commitsStatus: 200,
    commits: { items: spread(30, 3), lastPage: null },
    contributors: [{ login: 'dev1', type: 'User', contributions: 30 }],
    users: [{ login: 'dev1', type: 'User', createdAt: iso(NOW - 900 * DAY), publicRepos: 12, followers: 20 }],
    readmeStatus: 200,
    readme: { size: 100, text: 'Tidepool. Site: https://tidepool.example' },
    treeStatus: 200,
    tree: { truncated: false, entries: Array.from({ length: 12 }, (_, i) => ({ path: `src/m${i}.ts`, type: 'blob', size: 900 + i, sha: `sha${i}` })) },
    releases: [],
    ci: null,
    compare: null,
    owner: { login: 'tidepool-labs', type: 'Organization', createdAt: iso(NOW - 400 * DAY), publicRepos: 4, followers: 9, blog: null },
    issues: [],
    languages: { TypeScript: 9000 },
    pushes: null,
    failed: [],
    ...over,
  };
}

const ctx = (over: Partial<BuilderContext> = {}): BuilderContext => ({
  name: 'Tidepool',
  symbol: 'TIDE',
  handle: 'tidepool_xyz',
  websiteLabel: 'tidepool',
  launchedAt: LAUNCH,
  nowSec: NOW,
  websiteHost: 'tidepool.example',
  tokenAddress: TOKEN,
  linkSource: 'website:https://tidepool.example/',
  creatorAddress: CREATOR,
  site: null,
  ...over,
});

describe('token acknowledgement: who says the repo belongs to the token', () => {
  it('a token that only points at a real project is a claim, never a strong match (real: a copy of an established project, bought and rugged)', () => {
    // The real project's site and repo link each other; neither names this token.
    const c = ctx({ site: { host: 'tidepool.example', addresses: [], labelled: [] } });
    expect(tokenLink(facts(), c)).toEqual({ level: 'claimed', why: [], other: null });
    const m = checkMatchesProject(facts(), c);
    expect(m).toMatchObject({ pass: true, quality: 0.7, value: { strong: false, tokenLink: 'claimed', claimed: ['the repo links the project website'] } });
    const s = scoreBuilder(evaluateBuilder(facts(), c));
    expect(s.verdict).not.toBe('red_flag');
    expect(s.reasons[0]).toBe(UNCONFIRMED_REASON);
  });

  it("the project's own website naming a different token contract is a copycat red flag (real: the site showed the real CA)", () => {
    const html = `<h2>TIDE Contract (Elysium 99901)</h2><code>${REAL_TOKEN}</code><p>Fee splitter 0x4444444444444444444444444444444444444444</p>`;
    const site = siteEvidence('https://www.tidepool.example/', html, { symbol: 'TIDE', name: 'Tidepool' });
    expect(site).toEqual({ host: 'tidepool.example', addresses: [REAL_TOKEN, '0x4444444444444444444444444444444444444444'], labelled: [REAL_TOKEN] });
    const m = checkMatchesProject(facts(), ctx({ site }));
    expect(m).toMatchObject({ pass: false, red: true, reason: "copycat: the project's own website names a different token contract (0x2222...2222)" });
    const s = scoreBuilder(evaluateBuilder(facts(), ctx({ site })));
    expect(s.verdict).toBe('red_flag');
    expect(s.score).toBeLessThanOrEqual(20);
    // The same page for the real token: acknowledged, because the repo links that website.
    expect(tokenLink(facts(), ctx({ site, tokenAddress: REAL_TOKEN }))).toMatchObject({ level: 'acknowledged', why: ['the project website (linked from the repo) names the token address'] });
  });

  it('a website counts only when the repo or the owner profile names it (a scam page can name any token and link any repo)', () => {
    const site = { host: 'tidepool-token.example', addresses: [TOKEN], labelled: [TOKEN] };
    const c = ctx({ websiteHost: 'tidepool-token.example', site });
    expect(tokenLink(facts(), c).level).toBe('claimed');
    const viaProfile = facts({ owner: { login: 'tidepool-labs', type: 'Organization', createdAt: iso(NOW - 400 * DAY), publicRepos: 4, followers: 9, blog: 'https://tidepool-token.example' } });
    expect(tokenLink(viaProfile, c)).toMatchObject({ level: 'acknowledged', why: ["the project website (on the owner's GitHub profile) names the token address"] });
  });

  it('a shared host is never the project website, even when the README links it', () => {
    const f = facts({ readme: { size: 1, text: 'Chart: https://dexscreener.com/elysium/xyz and https://linktr.ee/tidepool' } });
    for (const host of ['dexscreener.com', 'linktr.ee', 'montramarkets.xyz']) {
      expect(tokenLink(f, ctx({ websiteHost: host, site: { host, addresses: [TOKEN], labelled: [] } })).level).toBe('claimed');
    }
  });

  it('the repo naming the token, or the wallet that launched it, is an acknowledgement (the wallet can be published before the launch)', () => {
    expect(tokenLink(facts({ readme: { size: 1, text: `CA: ${TOKEN.toUpperCase().replace('0X', '0x')}` } }), ctx())).toMatchObject({ level: 'acknowledged', why: ['the repo names the token address'] });
    expect(tokenLink(facts({ readme: { size: 1, text: `We launch from ${CREATOR}` } }), ctx())).toMatchObject({ level: 'acknowledged', why: ['the repo names the wallet that launched the token'] });
    const home = { host: 'app.tidepool.example', addresses: [TOKEN], labelled: [] };
    expect(tokenLink(facts(), ctx({ homepageSite: home })).why).toEqual(["the repo's homepage (app.tidepool.example) names the token address"]);
  });

  it('a README that names another contract as the token is a conflict; other contract addresses are not', () => {
    const other = facts({ readme: { size: 1, text: `Token address: ${REAL_TOKEN} on Base` } });
    expect(tokenLink(other, ctx())).toMatchObject({ level: 'conflict', other: { address: REAL_TOKEN, where: 'repo' } });
    const vault = facts({ readme: { size: 1, text: `Vault deployed at ${REAL_TOKEN}` } });
    expect(tokenLink(vault, ctx()).level).toBe('claimed');
  });

  it('address helpers: whole addresses only, labels in capitals for "CA"', () => {
    expect(extractAddresses(`${TOKEN} ${TOKEN.toUpperCase().replace('0X', '0x')} 0x${'ab'.repeat(32)}`)).toEqual([TOKEN]);
    expect(labelledTokenAddresses(`CA · ${TOKEN}`, { symbol: 'TIDE', name: null })).toEqual([TOKEN]);
    expect(labelledTokenAddresses(`la ca ${TOKEN}`, { symbol: 'TIDE', name: null })).toEqual([]);
    expect(labelledTokenAddresses(`$TIDE contract: ${TOKEN}`, { symbol: 'TIDE', name: null })).toEqual([TOKEN]);
  });

  it('the owner switch brings the one-way match back', () => {
    const rules = BUILDER_RULES as { requireTokenAck: boolean };
    rules.requireTokenAck = false;
    try {
      expect(checkMatchesProject(facts(), ctx())).toMatchObject({ quality: 1, value: { strong: true, tokenLink: 'claimed' } });
    } finally {
      rules.requireTokenAck = true;
    }
  });
});

describe('contributors nobody can fake', () => {
  it('coding-agent accounts are tools, not contributors (real: claude and codex counted as two humans with old accounts)', () => {
    expect(isBotLogin('claude', 'User')).toBe(true);
    expect(isBotLogin('codex', 'User')).toBe(true);
    expect(isBotLogin('claudette', 'User')).toBe(false);
    const f = facts({
      repo: repo({ owner: { login: 'soledev', type: 'User' } }),
      contributors: [
        { login: 'soledev', type: 'User', contributions: 93 },
        { login: 'claude', type: 'User', contributions: 71 },
        { login: 'codex', type: 'User', contributions: 1 },
      ],
      users: [{ login: 'soledev', type: 'User', createdAt: iso(NOW - 3000 * DAY), publicRepos: 700, followers: 300 }],
    });
    expect(checkContributors(f, ctx())).toMatchObject({ pass: true, quality: 0.5, value: { count: 1, verified: 1 } });
  });

  it('accounts named only in commit metadata do not count and cannot hide a brand-new owner', () => {
    const created = NOW - 3 * DAY;
    const f = facts({
      repo: repo({ createdAt: iso(created), owner: { login: 'freshdev', type: 'User' } }),
      contributors: [
        { login: 'famousdev', type: 'User', contributions: 40 },
        { login: 'freshdev', type: 'User', contributions: 2 },
      ],
      users: [
        { login: 'famousdev', type: 'User', createdAt: iso(NOW - 5000 * DAY), publicRepos: 90, followers: 90000 },
        { login: 'freshdev', type: 'User', createdAt: iso(created - 3600), publicRepos: 1, followers: 0 },
      ],
    });
    expect([...verifiedContributors(f)!]).toEqual(['freshdev']);
    const c = checkContributors(f, ctx());
    expect(c).toMatchObject({ pass: false, reason: 'brand-new contributor account (freshdev created 1 hour before the repo)' });
    // A push or a pull request by the other account is something only that account can do.
    const pushed = { ...f, pushes: { items: [{ at: iso(NOW - DAY), actor: 'famousdev', ref: 'refs/heads/main' }], truncated: false, oldestEventAt: iso(NOW - DAY) } };
    expect(checkContributors(pushed, ctx())).toMatchObject({ pass: false, reason: '2 verified contributors, 1 brand-new account' });
  });

  it('three empty repos do not age an account (real: created 2 hours before the repo, 3 public repos, passed)', () => {
    const created = NOW - 3 * DAY;
    const f = facts({
      repo: repo({ createdAt: iso(created), owner: { login: 'vaultco', type: 'User' } }),
      contributors: [{ login: 'vaultco', type: 'User', contributions: 4 }],
      users: [{ login: 'vaultco', type: 'User', createdAt: iso(created - 5400), publicRepos: 3, followers: 0 }],
    });
    const c = checkContributors(f, ctx());
    expect(c).toMatchObject({ pass: false, reason: 'brand-new contributor account (vaultco created 2 hours before the repo)' });
    expect(c.red).toBeFalsy();
  });

  it('with no pull requests and no push feed read, the contributors list is used as before', () => {
    const f = facts({ issues: null, pushes: null, contributors: [{ login: 'dev1', type: 'User', contributions: 9 }, { login: 'dev2', type: 'User', contributions: 3 }] });
    expect(verifiedContributors(f)).toBeNull();
    expect(checkContributors(f, ctx())).toMatchObject({ pass: true, reason: '2 contributors, accounts up to 2 years older than the repo' });
  });
});

describe('commit history: only what GitHub can verify', () => {
  it('a long history is read at both ends (real: "thin history: 2901+ commits on 3 days" for a 10 month old repo)', () => {
    const newest = Array.from({ length: 100 }, (_, i) => commit(NOW - DAY - i * 1700));
    const oldest = Array.from({ length: 13 }, (_, i) => commit(NOW - 290 * DAY - i * 20_000));
    const newestOnly = facts({ commits: { items: newest, lastPage: 30 } });
    expect(checkCommitHistory(newestOnly, ctx())).toMatchObject({ pass: false, reason: 'thin history: 2901+ commits on 3+ days' });
    const both = facts({ commits: { items: newest, lastPage: 30, oldest } });
    const long = checkCommitHistory(both, ctx());
    expect(long).toMatchObject({ pass: true, quality: 1 });
    expect(long.reason).toMatch(/^2913 commits on \d+\+ days over 10 months$/);
  });

  it('commits dated before the repo existed on GitHub do not count (a fresh repo with a backdated history)', () => {
    const f = facts({ repo: repo({ createdAt: iso(NOW - 3 * DAY) }), commits: { items: spread(40, 5), lastPage: null } });
    const c = checkCommitHistory(f, ctx());
    expect(c).toMatchObject({ pass: false, value: { preRepo: 39, counted: 1 } });
    expect(c.reason).toBe('thin history: 39 commits are dated before the repo existed on GitHub and cannot be verified, 1 commits on 1 days since');
    // The same dates in a repo that was there all along are fine.
    expect(checkCommitHistory(facts({ commits: { items: spread(40, 5), lastPage: null } }), ctx()).pass).toBe(true);
  });

  it('commit dates spread over weeks but pushed on one day cannot be trusted (an old empty repo filled just before launch)', () => {
    const items = spread(20, 1, NOW - 3600);
    const pushes = { items: [{ at: iso(NOW - 1800), actor: 'dev1', ref: 'refs/heads/main' }], truncated: false, oldestEventAt: iso(NOW - 1800) };
    const c = checkCommitHistory(facts({ commits: { items, lastPage: null }, pushes }), ctx());
    expect(c).toMatchObject({ pass: false, red: true, value: { pushDays: 1 } });
    expect(c.reason).toMatch(/^commits dated on \d+ days arrived in pushes on 1 day: the dates cannot be trusted$/);
    // Pushed on most of those days: real work over time.
    const steady = { items: Array.from({ length: 10 }, (_, i) => ({ at: iso(NOW - 1800 - i * 2 * DAY), actor: 'dev1', ref: 'refs/heads/main' })), truncated: false, oldestEventAt: iso(NOW - 19 * DAY) };
    expect(checkCommitHistory(facts({ commits: { items, lastPage: null }, pushes: steady }), ctx()).pass).toBe(true);
    // No human push seen (feed empty, CI branches only): unknown, never a penalty.
    const ci = { items: [{ at: iso(NOW - 1800), actor: 'github-actions[bot]', ref: 'refs/heads/main' }], truncated: false, oldestEventAt: iso(NOW - 1800) };
    expect(checkCommitHistory(facts({ commits: { items, lastPage: null }, pushes: ci }), ctx()).pass).toBe(true);
  });

  it('README edits and web uploads are padding, not history', () => {
    expect(isPaddingCommit('Update README.md')).toBe(true);
    expect(isPaddingCommit('Add files via upload')).toBe(true);
    expect(isPaddingCommit('Update readme parser to handle tables')).toBe(false);
    const items = [commit(NOW - 20 * DAY, 'dev1', 'Add files via upload'), ...spread(14, 1).map((c) => ({ ...c, message: 'Update README.md' }))];
    expect(checkCommitHistory(facts({ commits: { items, lastPage: null } }), ctx())).toMatchObject({ pass: false, reason: 'thin history: 15 of 15 commits are README edits or web uploads' });
  });
});

describe('code, stars and community', () => {
  it('vendored dependencies and build output are not the project code', () => {
    const entries = [
      { path: 'README.md', type: 'blob', size: 500, sha: 'r' },
      ...Array.from({ length: 40 }, (_, i) => ({ path: `node_modules/lib${i}/index.js`, type: 'blob', size: 800, sha: `n${i}` })),
      { path: 'dist/app.min.js', type: 'blob', size: 90_000, sha: 'd' },
    ];
    const f = facts({ tree: { truncated: false, entries } });
    expect(checkReadmeVsTree(f)).toMatchObject({ pass: false, red: true, reason: 'no code of its own (41 vendored or build files)' });
    expect(checkLarp(f, ctx()).reason).toBe('LARP: no code of its own, only vendored or build files');
  });

  it('a repo padded with empty stubs or copies of one file is a LARP; a normal repo is not', () => {
    const entries = [
      ...Array.from({ length: 5 }, (_, i) => ({ path: `src/real${i}.ts`, type: 'blob', size: 2000 + i, sha: `real${i}` })),
      ...Array.from({ length: 20 }, (_, i) => ({ path: `src/modules/m${i}/handler.ts`, type: 'blob', size: 1400, sha: 'same' })),
      ...Array.from({ length: 10 }, (_, i) => ({ path: `src/stubs/s${i}.ts`, type: 'blob', size: 12, sha: `stub${i}` })),
    ];
    const f = facts({ tree: { truncated: false, entries } });
    expect(checkReadmeVsTree(f)).toMatchObject({ pass: false, reason: '30 of 35 code files are empty stubs or copies of each other' });
    expect(checkLarp(f, ctx()).reason).toBe('LARP: padded repo, 30 of 35 code files are empty stubs or copies of each other');
    expect(checkLarp(facts(), ctx()).red).toBeFalsy();
    expect(checkReadmeVsTree(facts())).toMatchObject({ pass: true, reason: '12 code files' });
  });

  it('stars with no fork, no watcher and no outside issue look bought', () => {
    const farmed = checkPopularity(facts({ repo: repo({ stars: 240, forks: 0, watchers: 1 }) }));
    expect(farmed).toMatchObject({ pass: false, reason: '240 stars, 0 forks, no watcher and no outside issue: the stars look bought' });
    expect(checkPopularity(facts({ repo: repo({ stars: 240, forks: 31, watchers: 6 }) })).pass).toBe(true);
    // Issues not readable: unknown, so the stars are not judged.
    expect(checkPopularity(facts({ issues: null, repo: repo({ stars: 240, forks: 0, watchers: 0 }) })).pass).toBe(true);
  });

  it("the team's own pull requests are a workflow; outside interest is people who are not on the team", () => {
    const pr = (login: string) => ({ pr: true, state: 'closed', merged: true, authorLogin: login, authorType: 'User', createdAt: iso(NOW) });
    const own = checkCommunity(facts({ issues: Array.from({ length: 24 }, () => pr('dev1')) }));
    expect(own).toMatchObject({ pass: true, reason: '0 issues, 24 pull requests (24 merged)' });
    expect(own.quality!).toBeCloseTo(0.6);
    const outside = checkCommunity(facts({ issues: [pr('dev1'), pr('stranger1'), pr('stranger2')] }));
    expect(outside.reason).toBe('0 issues, 3 pull requests (3 merged), 2 from outside the team');
    expect(outside.quality!).toBeGreaterThan(own.quality!);
  });
});
