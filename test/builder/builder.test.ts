import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config, type Address } from '../../src/config.js';
import { runBuilderCheck } from '../../src/builder/index.js';
import { GITHUB_LIMITS, githubState, resetGithubStateForTest, setGithubTokenForTest } from '../../src/builder/github.js';
import type { PageResult } from '../../src/builder/safeFetch.js';
import { db, useTestDb } from '../../src/db.js';
import { mapToken, type ApiLinks, type ApiToken } from '../../src/montra/api.js';
import { CHECK_ORDER, notRun, type Checks } from '../../src/scan/checks.js';
import { SCAN_RULES } from '../../src/scan/rules.js';
import { builderDue, getSignal, saveScan, upsertApiLaunch } from '../../src/scan/store.js';
import { GITHUB_CASES, githubFetchMock, loadGithubCase, montraTokenFixture, readGithubFixture, type GithubMock } from '../fixtures/github/load.js';

const cases = GITHUB_CASES.map(loadGithubCase);
const ts = (iso: string): number => Math.floor(Date.parse(iso) / 1000);
const repoCreated = (name: (typeof GITHUB_CASES)[number]): number => ts((readGithubFixture(name, 'repo.json') as { created_at: string }).created_at);

const emptyLinks: ApiLinks = { description: null, website: null, twitter: null, telegram: null, discord: null, extra: null, github: [] };

function token(address: string, name: string, symbol: string, launchedAt: number, links: Partial<ApiLinks>): ApiToken {
  return {
    address: address as Address,
    name,
    symbol,
    creator: null,
    poolId: null,
    quote: null,
    supply: null,
    burned: null,
    priceUsd: null,
    marketCapUsd: null,
    liquidityUsd: null,
    holders: null,
    swaps: null,
    launchedAt,
    totalFeePips: null,
    recipient: null,
    recipientKind: null,
    splitter: null,
    stage: null,
    links: { ...emptyLinks, ...links },
    raw: null,
  };
}

/** Stores the on-chain PASS the builder check requires, and the launch row. */
function passed(card: ApiToken): ApiToken {
  const none = notRun('test');
  saveScan({
    token: card.address,
    name: card.name,
    symbol: card.symbol,
    at: card.launchedAt ?? 0,
    status: 'pass',
    score: 80,
    reasons: ['test pass'],
    checks: Object.fromEntries(CHECK_ORDER.map((n) => [n, none])) as Checks,
    raw: {},
  });
  upsertApiLaunch(card, card.launchedAt ?? 0);
  return card;
}

const noPages = vi.fn(async (url: string): Promise<PageResult> => ({ ok: false, url, reason: 'HTTP 404', transient: false }));
const early = (): ApiToken => mapToken(montraTokenFixture('legit'))!;
const korila = (): ApiToken => mapToken(montraTokenFixture('unrelated'))!;
let gh: GithubMock;

beforeEach(() => {
  useTestDb();
  resetGithubStateForTest();
  setGithubTokenForTest('ghp_test_only_not_a_real_token');
  gh = githubFetchMock(cases);
  vi.stubGlobal('fetch', gh.fetch);
  noPages.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setGithubTokenForTest(undefined);
});

describe('builder check on real repos', () => {
  it('legit repo with history (EARLY -> SocialsRising/proofofreal): ok, scored, saved on the signal row', async () => {
    const card = passed(early());
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b.verdict).toBe('ok');
    expect(b.score).toBeGreaterThanOrEqual(75);
    expect(b.githubUrl).toBe('https://github.com/SocialsRising/proofofreal');
    expect(b.githubSource).toBe('api:website');
    // The repo does not name the EARLY token (real, as captured): said first. `claude` is a coding agent, not a contributor.
    expect(b.reasons[0]).toBe('not confirmed: neither the repo nor its website names this token');
    expect(b.reasons[1]).toMatch(/^1 verified contributor/);
    expect(b.reasons[2]).toMatch(/^101\+ commits on 26\+ days over 3 months\+$/);
    expect(b.reasons).toContain('latest CI run failed');
    expect(b.reasons).toContain('no license');

    const s = getSignal(card.address)!;
    expect(s).toMatchObject({ github_url: b.githubUrl, github_source: 'api:website', builder_verdict: 'ok', builder_score: b.score });
    expect(JSON.parse(s.github_others!)).toEqual([]);
    const facts = JSON.parse(s.builder_facts!) as { checks: Record<string, { pass: boolean; reason: string }>; discovery: { log: string[] } };
    expect(facts.checks.matches?.reason).toBe('owner is the X handle @socialsrising');
    expect(facts.checks.fork?.reason).toBe('not a fork');
    expect(facts.discovery.log).toEqual(['api: 1 github link(s)']);
    expect(s.builder_checked_at).not.toBeNull();
    // the token's website field is the GitHub link itself: the only page read is the homepage the repo names
    expect(noPages.mock.calls.map((c) => c[0])).toEqual(['https://proofofreal.vercel.app/']);
    // the token only ever went to api.github.com, in the Authorization header
    expect(new Set(gh.auth)).toEqual(new Set(['Bearer ghp_test_only_not_a_real_token']));
  });

  it('fresh fork with nothing changed: red_flag', async () => {
    const card = passed(token('0x00000000000000000000000000000000000f0001', 'PnL Tracker', 'PNLT', repoCreated('fork') + 3600, { github: ['https://github.com/s1reyash/solana-pnl-tracker'] }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b.verdict).toBe('red_flag');
    expect(b.reasons).toContain('fresh fork of blixtrade/solana-pnl-tracker, nothing changed');
    expect(b.score).toBeLessThanOrEqual(20);
    expect(gh.calls.some((p) => p.includes('/compare/blixtrade:main...s1reyash:main'))).toBe(true);
  });

  it('single dump commit just before launch: red_flag', async () => {
    const card = passed(token('0x00000000000000000000000000000000000f0002', 'Sol Algorithm', 'SOLALGO', repoCreated('dump') + 86_400, { github: ['https://github.com/mikeandreassian/sol-algorithm'] }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b.verdict).toBe('red_flag');
    expect(b.reasons).toEqual(['single dump commit ("Initial commit") 24 hours before launch']);
  });

  it('readme-only repo by a brand-new account: red_flag with both reasons', async () => {
    const card = passed(token('0x00000000000000000000000000000000000f0003', 'Grok Agent Desk', 'GROKDESK', repoCreated('readmeonly') + 2 * 86_400, { website: 'https://github.com/AlphaMyfarming/grok-agent-desk' }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b.verdict).toBe('red_flag');
    expect(b.reasons).toEqual([
      'LARP: README only, no code',
      'single dump commit ("readme") 2 days before launch',
      'readme-only repo (1 file), yet it describes an agent',
    ]);
  });

  it('a famous repo that does not mention the project (KORILA): red_flag, stars do not help', async () => {
    const card = passed(korila());
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b.verdict).toBe('red_flag');
    expect(b.reasons).toEqual([
      'LARP: links to hyperliquid-dex/hyperliquid-python-sdk, a well-known repo that does not mention the project',
      'repo does not mention the project (name, symbol, website or X handle)',
    ]);
    expect(b.githubUrl).toBe('https://github.com/hyperliquid-dex/hyperliquid-python-sdk');
    const facts = JSON.parse(getSignal(card.address)!.builder_facts!) as { checks: { popularity: { pass: boolean; reason: string } } };
    expect(facts.checks.popularity).toMatchObject({ pass: true, reason: '1918 stars, 589 forks' });
    expect(b.score).toBeLessThanOrEqual(20);
  });
});

describe('discovery', () => {
  it('no GitHub link anywhere: verdict none, no score, nothing asked of GitHub', async () => {
    const pages = vi.fn(async (url: string): Promise<PageResult> =>
      url.startsWith('https://x.com/')
        ? { ok: true, url, status: 200, contentType: 'text/html', text: '<html><body><div id="react-root"></div></body></html>', truncated: false }
        : { ok: true, url, status: 200, contentType: 'text/html', text: '<html><a href="https://x.com/phoenixcover_">X</a><a href="https://t.me/x">tg</a></html>', truncated: false },
    );
    const card = passed(token('0x00000000000000000000000000000000000f0004', 'Phoenix Cover', 'PHNX', 1_796_000_000, { website: 'https://phoenix-cover.trade/', twitter: 'https://x.com/phoenixcover_' }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: pages });
    expect(b).toMatchObject({ verdict: 'none', score: null, githubUrl: null, reasons: ['no GitHub link found (x bio not readable)'] });
    expect(pages.mock.calls.map((c) => c[0])).toEqual(['https://phoenix-cover.trade/', 'https://x.com/phoenixcover_']);
    const s = getSignal(card.address)!;
    expect(s.builder_verdict).toBe('none');
    expect(s.builder_score).toBeNull();
    const facts = JSON.parse(s.builder_facts!) as { discovery: { log: string[] } };
    expect(facts.discovery.log).toEqual(['api: no github link', 'website: 0 github link(s)', 'x bio not readable']);
  });

  it('with X_BIO_LOOKUP off (the production default) x.com is never fetched', async () => {
    const cfg = config as { xBioLookup: boolean };
    const before = cfg.xBioLookup;
    cfg.xBioLookup = false;
    try {
      const pages = vi.fn(async (url: string): Promise<PageResult> => ({ ok: true, url, status: 200, contentType: 'text/html', text: '<html></html>', truncated: false }));
      const card = passed(token('0x00000000000000000000000000000000000f000a', 'Phoenix Cover', 'PHNX', 1_796_000_000, { website: 'https://phoenix-cover.trade/', twitter: 'https://x.com/phoenixcover_' }));
      const b = await runBuilderCheck(card.address, { card, fetchPage: pages });
      expect(pages.mock.calls.map((c) => c[0])).toEqual(['https://phoenix-cover.trade/']);
      expect(b).toMatchObject({ verdict: 'none', reasons: ['no GitHub link found'] });
      const facts = JSON.parse(getSignal(card.address)!.builder_facts!) as { discovery: { log: string[] } };
      expect(facts.discovery.log).toContain('x bio: lookup off (X_BIO_LOOKUP)');
    } finally {
      cfg.xBioLookup = before;
    }
  });

  it('finds the repo on the project website (escaped in a JSON blob) and logs the source', async () => {
    const html = '<script id="__NEXT_DATA__">{"links":{"code":"https:\\/\\/github.com\\/SocialsRising\\/proofofreal"}}</script>';
    const pages = vi.fn(async (url: string): Promise<PageResult> => ({ ok: true, url, status: 200, contentType: 'text/html', text: html, truncated: false }));
    const card = passed(token('0x00000000000000000000000000000000000f0005', 'Proof Of Real', 'POR', 1_796_000_000, { website: 'https://proofofreal.example/' }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: pages });
    expect(b.githubSource).toBe('website:https://proofofreal.example/');
    expect(b.verdict).toBe('ok');
  });

  it('finds the repo in the X bio when x.com serves the profile without login', async () => {
    const bio =
      '<meta property="og:url" content="https://x.com/socialsrising"/><meta property="og:title" content="Socials Rising (@socialsrising) on X"/>' +
      '<meta name="description" content="Come Be $EARLY on Elysium. Code: github.com/SocialsRising/proofofreal"/>';
    const pages = vi.fn(async (url: string): Promise<PageResult> => ({ ok: true, url, status: 200, contentType: 'text/html', text: bio, truncated: false }));
    const card = passed(token('0x00000000000000000000000000000000000f0009', 'EARLY AI', 'EARLY', 1_794_241_233, { twitter: 'https://x.com/socialsrising' }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: pages });
    // the X bio for the repo link, then the homepage the repo names (for the token acknowledgement)
    expect(pages.mock.calls.map((c) => c[0])).toEqual(['https://x.com/socialsrising', 'https://proofofreal.vercel.app/']);
    expect(b).toMatchObject({ githubUrl: 'https://github.com/SocialsRising/proofofreal', githubSource: 'x_bio:@socialsrising', verdict: 'ok' });
  });

  it('resolves a profile-only link to the owner repo that matches', async () => {
    const card = passed(token('0x00000000000000000000000000000000000f0006', 'Proof Of Real', 'POR', 1_796_000_000, { description: 'code: github.com/SocialsRising' }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b.githubUrl).toBe('https://github.com/SocialsRising/proofofreal');
    expect(b.githubSource).toBe('api:description (profile)');
    expect(gh.calls[0]).toBe('/users/SocialsRising/repos?per_page=100&sort=pushed');
  });

  it('a website that cannot be read for a transient reason is unknown and retried, not none', async () => {
    const pages = vi.fn(async (url: string): Promise<PageResult> => ({ ok: false, url, reason: 'timed out', transient: true }));
    const card = passed(token('0x00000000000000000000000000000000000f0007', 'Lens', 'LENS', 1_796_000_000, { website: 'https://lensfinance.app/' }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: pages });
    expect(b).toMatchObject({ verdict: 'unknown', score: null, retryable: true });
  });
});

describe('GitHub API use', () => {
  it('no token: unknown "github skipped: no token", the link is kept, nothing requested', async () => {
    setGithubTokenForTest(null);
    const card = passed(early());
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b).toMatchObject({ verdict: 'unknown', score: null, reasons: ['github skipped: no token'], githubUrl: 'https://github.com/SocialsRising/proofofreal' });
    expect(getSignal(card.address)!.builder_score).toBeNull();
  });

  it('a second scan reuses the cache with no request; a stale cache revalidates with If-None-Match (304)', async () => {
    const card = passed(early());
    const first = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    const calls = gh.calls.length;
    // repo, commits (newest page and oldest page), contributors, readme, tree, releases, actions, issues,
    // languages, events + 1 contributor profile (the owner SocialsRising; `claude` is a coding agent and
    // is not looked up) + package.json for the LARP check (the repo has one; its README's single next.js
    // link is boilerplate, not an upstream)
    expect(calls).toBe(13);
    expect(gh.calls).toContain('/repos/SocialsRising/proofofreal/contents/package.json?ref=main');
    expect(gh.calls.filter((p) => p === '/users/SocialsRising')).toHaveLength(1);
    expect(githubState().requests).toBe(calls);

    const second = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(gh.calls.length).toBe(calls);
    expect(second).toEqual(first);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + (GITHUB_LIMITS.freshSec + 60) * 1000);
    const third = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(gh.calls.length).toBe(2 * calls);
    // every answer with an ETag revalidates; the two the fixture does not hold (events, the oldest commits page) answer 404 again
    expect(gh.notModified.length).toBe(calls - 2);
    expect(third.verdict).toBe(first.verdict);
    expect(third.score).toBe(first.score);
    const rows = (db().prepare('select count(*) n from github_cache').get() as { n: number }).n;
    expect(rows).toBe(calls);
  });

  it('backs off when X-RateLimit-Remaining drops below 50: unknown, retried later', async () => {
    gh.remaining = 12;
    const card = passed(early());
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b).toMatchObject({ verdict: 'unknown', score: null, retryable: true });
    expect(b.reasons[0]).toMatch(/^github API failed: commits: github rate limit low \(12 left\)/);
    expect(gh.calls).toEqual(['/repos/SocialsRising/proofofreal']);
    expect(githubState().pausedUntilMs).toBeGreaterThan(Date.now());

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + (SCAN_RULES.builderRetryEverySec + 1) * 1000);
    expect(builderDue(Math.floor(Date.now() / 1000))).toEqual([card.address]);
  });

  it('a GitHub server error is unknown and retryable, never a verdict', async () => {
    vi.stubGlobal('fetch', (async () => new Response('bad gateway', { status: 502 })) as typeof fetch);
    const card = passed(early());
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b).toMatchObject({ verdict: 'unknown', score: null, retryable: true, reasons: ['github answered HTTP 502'] });
  });

  it('a repo that does not exist is a red flag', async () => {
    const card = passed(token('0x00000000000000000000000000000000000f0008', 'Gone', 'GONE', 1_796_000_000, { github: ['https://github.com/nobody-here/gone'] }));
    const b = await runBuilderCheck(card.address, { card, fetchPage: noPages });
    expect(b).toMatchObject({ verdict: 'red_flag', reasons: ['repo missing'] });
  });
});
