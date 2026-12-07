/**
 * The Builders List: listing, the scheduled re-checks (pure rules and the
 * stored outcome with mocked GitHub, market and dev-wallet reads), status
 * history, the journal line, the "Builders List update" posts (dedupe and
 * rate limit) and the GitHub budget guard. No network, no keys.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuilderFacts, CommitInfo } from '../../src/builder/collect.js';
import { resetGithubStateForTest, setGithubTokenForTest } from '../../src/builder/github.js';
import { getListed, listBuilder, resetBuilder, setStatus, statusHistory, syncBuildersList } from '../../src/builder/list.js';
import {
  evaluateRecheck,
  postStatusChanges,
  RECHECK_RULES,
  recheckBuilder,
  resetRecheckStateForTest,
  runBuildersRecheck,
  type RecheckDeps,
  type RecheckInput,
} from '../../src/builder/recheck.js';
import { db, migrate, useTestDb } from '../../src/db.js';
import type { PublishResult } from '../../src/posting/types.js';
import { buildersConfig, riskSchema, setRiskOverrideForTest } from '../../src/risk.js';
import { decisionsJson } from '../../src/web/data.js';
import { SPEC_RISK } from '../sender/support.js';

const DAY = 86_400;
const T0 = Date.parse('2026-12-01T00:00:00Z') / 1000;
const TOKEN = '0x00000000000000000000000000000000000b0001';
const CREATOR = '0x00000000000000000000000000000000000c0001';
const SHA = 'a'.repeat(40);
const cfg = buildersConfig({});
const iso = (sec: number): string => new Date(sec * 1000).toISOString();

// ---------------------------------------------------------------------------
// pure rules

function input(over: Partial<RecheckInput> = {}, gh: Partial<NonNullable<RecheckInput['facts']['github']>> = {}): RecheckInput {
  return {
    cfg,
    nowSec: T0 + 2 * DAY,
    listedAt: T0,
    facts: {
      github: { missing: false, private: false, lastCommitAt: T0 + DAY, contributors: 3, verdict: 'ok', score: 80, reasons: [], historyRewritten: false, headSha: SHA, ...gh },
      market: { mcapUsd: 9_000, liqHype: 50 },
      dev: { balance: 1_000n },
    },
    repoMissingSince: null,
    baseContributors: 3,
    baseMcapUsd: 10_000,
    baseLiqHype: 60,
    baseHeadSha: SHA,
    creatorPeak: 1_000n,
    previous: [],
    ...over,
  };
}

describe('re-check rules (pure)', () => {
  it('nothing wrong: active', () => {
    expect(evaluateRecheck(input())).toEqual({ status: 'active', reasons: [], reasonText: null });
  });

  it('flagged: quiet repo, contributors dropped, private, score under ok, dev sold over 50%, market cap down over 80%', () => {
    const quiet = evaluateRecheck(input({ nowSec: T0 + 16 * DAY }, { lastCommitAt: T0 - DAY }));
    expect(quiet).toMatchObject({ status: 'flagged', reasonText: 'repo went quiet: no commit for 16 days' });
    // 14 days after the listing, not after the last commit before it
    expect(evaluateRecheck(input({ nowSec: T0 + 13 * DAY }, { lastCommitAt: T0 - 60 * DAY })).status).toBe('active');
    expect(evaluateRecheck(input({}, { contributors: 1 })).reasonText).toBe('contributors dropped from 3 to 1');
    expect(evaluateRecheck(input({}, { private: true })).reasonText).toBe('repo made private');
    expect(evaluateRecheck(input({}, { missing: true })).reasonText).toBe('repo made private or deleted');
    expect(evaluateRecheck(input({}, { verdict: 'weak', score: 52 })).reasonText).toBe('builder score fell to 52 (under 60)');
    expect(evaluateRecheck(input({}, { verdict: 'red_flag', score: 10, reasons: ['repo does not mention the project'] })).reasonText).toBe(
      'builder red flag: repo does not mention the project',
    );
    const dev = evaluateRecheck(input({ facts: { ...input().facts, dev: { balance: 380n } } }));
    expect(dev).toMatchObject({ status: 'flagged', reasonText: 'dev wallet sold 62% of its tokens' });
    expect(evaluateRecheck(input({ facts: { ...input().facts, dev: { balance: 500n } } })).status).toBe('active'); // exactly 50% is not more than 50%
    const cap = evaluateRecheck(input({ facts: { ...input().facts, market: { mcapUsd: 1_500, liqHype: 30 } } }));
    expect(cap).toMatchObject({ status: 'flagged', reasonText: 'market cap down 85% since listing' });
  });

  it('removed: repo gone for 7 days, history rewritten, dev sold over 90%, liquidity pulled, market cap down over 95%', () => {
    expect(evaluateRecheck(input({ repoMissingSince: T0 + 2 * DAY - 7 * DAY }, { missing: true })).reasonText).toBe('repo deleted (missing for 7 days)');
    expect(evaluateRecheck(input({}, { historyRewritten: true }))).toMatchObject({ status: 'removed', reasonText: `repo history rewritten to hide code (commit ${SHA.slice(0, 7)} is gone)` });
    expect(evaluateRecheck(input({ facts: { ...input().facts, dev: { balance: 70n } } })).reasonText).toBe('dev wallet sold 93% of its tokens');
    expect(evaluateRecheck(input({ facts: { ...input().facts, market: { mcapUsd: 9_000, liqHype: 1 } } })).reasonText).toBe('liquidity pulled from the pool');
    expect(evaluateRecheck(input({ facts: { ...input().facts, market: { mcapUsd: 400, liqHype: 10 } } })).reasonText).toBe('market cap down 96% since listing');
    // removed wins over flagged, and names only the removal reasons
    const both = evaluateRecheck(input({ nowSec: T0 + 20 * DAY, facts: { ...input().facts, dev: { balance: 50n } } }, { lastCommitAt: T0 }));
    expect(both.status).toBe('removed');
    expect(both.reasonText).toBe('dev wallet sold 95% of its tokens');
    expect(both.reasons.map((r) => r.key)).toEqual(['quiet', 'dev_sold']);
  });

  it('the thresholds come from risk.builders', () => {
    const strict = { ...cfg, devSellFlagPct: 10, mcapDropFlagPct: 5 };
    expect(evaluateRecheck(input({ cfg: strict, facts: { ...input().facts, dev: { balance: 850n } } })).reasonText).toBe(
      'market cap down 10% since listing; dev wallet sold 15% of its tokens',
    );
    expect(evaluateRecheck(input({ cfg: strict })).reasonText).toBe('market cap down 10% since listing');
  });

  it('a group that could not be read keeps what the last re-check found (unknown is never "fine")', () => {
    const prev = evaluateRecheck(input({ facts: { ...input().facts, dev: { balance: 300n } } })).reasons;
    const v = evaluateRecheck(input({ previous: prev, facts: { github: input().facts.github, market: null, dev: null } }));
    expect(v).toMatchObject({ status: 'flagged', reasonText: 'dev wallet sold 70% of its tokens' });
    // and a market cap that is unknown is never read as a drop
    expect(evaluateRecheck(input({ facts: { ...input().facts, market: { mcapUsd: null, liqHype: null } } })).status).toBe('active');
  });
});

// ---------------------------------------------------------------------------
// stored re-checks with mocked reads

const commit = (sec: number, sha = SHA): CommitInfo => ({ sha, authorDate: iso(sec), committerDate: iso(sec), authorLogin: 'dev1', authorType: 'User', message: 'work', verified: true });

function ghFacts(over: Partial<BuilderFacts> = {}, lastCommit = T0 - DAY): BuilderFacts {
  return {
    repoStatus: 200,
    repo: {
      fullName: 'acme/phoenix',
      htmlUrl: 'https://github.com/acme/phoenix',
      private: false,
      fork: false,
      archived: false,
      createdAt: iso(T0 - 300 * DAY),
      pushedAt: iso(lastCommit),
      description: 'Phoenix Cover protocol',
      homepage: null,
      defaultBranch: 'main',
      stars: 4,
      forks: 1,
      watchers: 1,
      license: 'MIT',
      sizeKb: 900,
      openIssues: 1,
      owner: { login: 'acme', type: 'Organization' },
      parent: null,
    },
    commitsStatus: 200,
    commits: { items: [commit(lastCommit), ...Array.from({ length: 29 }, (_, i) => commit(lastCommit - (i + 1) * 4 * DAY, `${i}`.padStart(40, 'b')))], lastPage: null },
    contributors: [
      { login: 'dev1', type: 'User', contributions: 20 },
      { login: 'dev2', type: 'User', contributions: 6 },
      { login: 'dev3', type: 'User', contributions: 4 },
    ],
    users: [
      { login: 'dev1', type: 'User', createdAt: iso(T0 - 900 * DAY), publicRepos: 20, followers: 10 },
      { login: 'dev2', type: 'User', createdAt: iso(T0 - 800 * DAY), publicRepos: 9, followers: 4 },
    ],
    readmeStatus: 200,
    readme: { size: 40, text: '# Phoenix Cover\nPHNX liquidation cover.' },
    treeStatus: 200,
    tree: { truncated: false, entries: [{ path: 'README.md', type: 'blob', size: 10 }, ...['index', 'pool', 'quote', 'vault', 'cli'].map((n) => ({ path: `src/${n}.ts`, type: 'blob', size: 10 }))] },
    releases: [],
    ci: { total: 1, latest: { conclusion: 'success', status: 'completed', createdAt: iso(T0), name: 'ci' } },
    compare: null,
    owner: { login: 'acme', type: 'Organization', createdAt: iso(T0 - 1000 * DAY), publicRepos: 5, followers: 3 },
    issues: [],
    languages: { TypeScript: 100 },
    failed: [],
    ...over,
  };
}

interface World {
  deps: RecheckDeps;
  gh: { facts: BuilderFacts | Error; compare: 'kept' | 'rewritten' | null };
  market: { mcapUsd: number | null; liqHype: number | null } | null;
  balance: bigint | null;
  posts: Array<{ kind: string; ref: string; payload: Record<string, unknown> }>;
  postResult: PublishResult;
}

function world(): World {
  const w: World = {
    gh: { facts: ghFacts(), compare: 'kept' },
    market: { mcapUsd: 9_000, liqHype: 50 },
    balance: 1_000n,
    posts: [],
    postResult: { posted: true, postIds: [1] },
    deps: undefined as unknown as RecheckDeps,
  };
  w.deps = {
    collect: vi.fn(async () => {
      if (w.gh.facts instanceof Error) throw w.gh.facts;
      return w.gh.facts;
    }),
    compareHistory: vi.fn(async () => w.gh.compare),
    market: vi.fn(async () => w.market),
    creatorBalance: vi.fn(async () => w.balance),
    publish: vi.fn(async (kind: string, ref: string, payload: unknown) => {
      w.posts.push({ kind, ref, payload: payload as Record<string, unknown> });
      return w.postResult;
    }) as unknown as RecheckDeps['publish'],
  };
  return w;
}

/** A stored on-chain pass with builder verdict ok, its launch, and its listing. */
function listed(token = TOKEN): void {
  db()
    .prepare(
      `insert into launches (token, creator, first_buy_out, launched_at, source, first_seen_at) values (?, ?, '1000', ?, 'chain', ?)`,
    )
    .run(token, CREATOR, T0 - DAY, T0 - DAY);
  db()
    .prepare(
      `insert into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json,
         github_url, github_source, builder_score, builder_verdict, builder_reasons, builder_facts, builder_checked_at, updated_at)
       values (?, 'Phoenix Cover', 'PHNX', ?, 'pass', 82, '[]', '{}', ?, 'https://github.com/acme/phoenix', 'api:website', 81, 'ok',
         '["3 contributors"]', ?, ?, ?)`,
    )
    .run(
      token,
      T0,
      JSON.stringify({ card: { marketCapUsd: 10_000 }, liquidity: { quoteReserve: '60000000000000000000' } }),
      JSON.stringify({
        context: { name: 'Phoenix Cover', symbol: 'PHNX', handle: 'phoenixcover', websiteLabel: null, websiteHost: null, launchedAt: T0 - DAY },
        facts: { contributors: [{ login: 'dev1', type: 'User' }, { login: 'dev2', type: 'User' }, { login: 'dev3', type: 'User' }, { login: 'dependabot[bot]', type: 'Bot' }], commits: { headSha: SHA } },
      }),
      T0,
      T0,
    );
  expect(listBuilder(token, T0)).toBe(true);
}

const decisions = (): Array<{ stage: string; action: string; reason: string; token: string }> =>
  db().prepare(`select stage, action, reason, token from decisions order by id`).all() as never;

beforeEach(() => {
  useTestDb();
  resetGithubStateForTest();
  resetRecheckStateForTest();
  setGithubTokenForTest('ghp_test_only_not_a_real_token');
  setRiskOverrideForTest(riskSchema.parse(SPEC_RISK));
});
afterEach(() => {
  setGithubTokenForTest(undefined);
  setRiskOverrideForTest(null);
  vi.useRealTimers();
});

describe('the list', () => {
  it('lists a verified builder once, with its listing baselines; never a non-pass or a non-ok', () => {
    listed();
    const row = getListed(TOKEN)!;
    expect(row).toMatchObject({
      status: 'active',
      name: 'Phoenix Cover',
      symbol: 'PHNX',
      github_url: 'https://github.com/acme/phoenix',
      onchain_score: 82,
      builder_score: 81,
      evidence: '3 contributors',
      checked_at: T0,
      listed_at: T0,
      base_head_sha: SHA,
      base_contributors: 3,
      base_mcap_usd: 10_000,
      base_liq_hype: 60,
      creator: CREATOR,
      creator_peak: '1000',
      x_url: 'https://x.com/phoenixcover',
    });
    expect(listBuilder(TOKEN, T0 + 1)).toBe(false);
    db().prepare(`update signals set builder_verdict = 'weak' where token = ?`).run(TOKEN);
    db().prepare('delete from builders_list').run();
    expect(listBuilder(TOKEN, T0)).toBe(false);
    expect(syncBuildersList(T0)).toBe(0);
  });

  it('the migration lists the verified builders already stored, and the sync fills their baselines', () => {
    listed();
    db().prepare('delete from builders_list').run();
    migrate(db());
    expect(getListed(TOKEN)).toMatchObject({ status: 'active', base_head_sha: SHA, creator: null, base_mcap_usd: null });
    syncBuildersList(T0);
    expect(getListed(TOKEN)).toMatchObject({ creator: CREATOR, base_mcap_usd: 10_000, base_contributors: 3 });
  });
});

describe('re-checks (mocked GitHub, market and dev wallet)', () => {
  it('a healthy builder stays active, refreshes its snapshot, and is due again in recheckHours', async () => {
    listed();
    const w = world();
    const o = await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + DAY);
    expect(o).toMatchObject({ status: 'active', changed: false, unknown: [], error: null });
    const row = getListed(TOKEN)!;
    expect(row).toMatchObject({ rechecked_at: T0 + DAY, next_check_at: T0 + DAY + 6 * 3600, recheck_error: null });
    expect(JSON.parse(row.snapshot_json!)).toMatchObject({ repo: 'acme/phoenix', languages: [{ name: 'TypeScript', pct: 100 }] });
    // the listed head is still the head: no compare call
    expect(w.deps.compareHistory).not.toHaveBeenCalled();
    expect(statusHistory([TOKEN]).get(TOKEN)).toBeUndefined();
  });

  it('flags, journals and posts a quiet repo; back to active when a new commit lands', async () => {
    listed();
    const w = world();
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + 15 * DAY);
    expect(getListed(TOKEN)).toMatchObject({ status: 'flagged', status_reason: 'repo went quiet: no commit for 15 days' });
    expect(decisions().at(-1)).toMatchObject({ stage: 'builders', action: 'hold', token: TOKEN, reason: 'Builders List: now flagged: repo went quiet: no commit for 15 days' });

    // The terminal's Decisions feed shows it as its own plain line.
    const feed = decisionsJson({ mode: 'all', limit: 10, before: null }).decisions;
    expect(feed[0]).toMatchObject({ kind: 'builders', label: 'Builders List', text: 'now flagged: repo went quiet: no commit for 15 days', token: TOKEN });

    expect(await postStatusChanges(w.deps, T0 + 15 * DAY)).toBe(1);
    expect(w.posts[0]).toMatchObject({
      kind: 'builders',
      payload: { token: TOKEN, from: 'active', to: 'flagged', reason: 'repo went quiet: no commit for 15 days', symbol: 'PHNX' },
    });
    expect(w.posts[0]!.ref).toMatch(new RegExp(`^builders:${TOKEN}:\\d+$`));
    // posted once only
    expect(await postStatusChanges(w.deps, T0 + 15 * DAY)).toBe(0);

    // a day later the wording changes, the status does not: no new history entry, no post
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + 16 * DAY);
    expect(getListed(TOKEN)!.status_reason).toBe('repo went quiet: no commit for 16 days');
    expect(statusHistory([TOKEN]).get(TOKEN)).toHaveLength(1);

    const fresh = ghFacts({}, T0 + 16 * DAY);
    fresh.commits!.items[0] = commit(T0 + 16 * DAY, 'd'.repeat(40));
    w.gh.facts = fresh;
    w.gh.compare = 'kept';
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + 16 * DAY + 3600);
    expect(getListed(TOKEN)).toMatchObject({ status: 'active', status_reason: null });
    expect(w.deps.compareHistory).toHaveBeenCalledWith('acme', 'phoenix', SHA, 'd'.repeat(40));
    expect(statusHistory([TOKEN]).get(TOKEN)!.map((h) => [h.from_status, h.to_status, h.reason])).toEqual([
      ['flagged', 'active', 'the earlier reasons cleared'],
      ['active', 'flagged', 'repo went quiet: no commit for 15 days'],
    ]);
  });

  it('removed is final: a later healthy re-check never brings it back, only a human reset', async () => {
    listed();
    const w = world();
    w.balance = 50n;
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + DAY);
    expect(getListed(TOKEN)).toMatchObject({ status: 'removed', status_reason: 'dev wallet sold 95% of its tokens' });
    w.balance = 1_000n;
    const o = await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + 2 * DAY);
    expect(o).toMatchObject({ status: 'removed', changed: false });
    expect(getListed(TOKEN)!.status).toBe('removed');
    resetBuilder(TOKEN, 'owner checked it', T0 + 3 * DAY);
    expect(getListed(TOKEN)).toMatchObject({ status: 'active', status_reason: 'reset by a human: owner checked it', next_check_at: T0 + 3 * DAY });
  });

  it('a removed builder is no longer re-checked', async () => {
    listed();
    setStatus(TOKEN, 'removed', 'liquidity pulled from the pool', T0);
    const w = world();
    const r = await runBuildersRecheck(w.deps, T0 + 30 * DAY);
    expect(r.checked).toBe(0);
    expect(w.deps.collect).not.toHaveBeenCalled();
  });

  it('history rewritten (the listed commit is gone) removes the builder', async () => {
    listed();
    const w = world();
    w.gh.facts = ghFacts({ commits: { items: [commit(T0 + DAY, 'c'.repeat(40))], lastPage: null } });
    w.gh.compare = 'rewritten';
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + DAY);
    expect(getListed(TOKEN)).toMatchObject({ status: 'removed', status_reason: 'repo history rewritten to hide code (commit aaaaaaa is gone)' });
  });

  it('a repo that disappears is flagged first, removed after 7 days', async () => {
    listed();
    const w = world();
    w.gh.facts = ghFacts({ repoStatus: 404, repo: null, commits: null, contributors: null, tree: null });
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + DAY);
    expect(getListed(TOKEN)).toMatchObject({ status: 'flagged', status_reason: 'repo made private or deleted', repo_missing_since: T0 + DAY });
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + 8 * DAY);
    expect(getListed(TOKEN)).toMatchObject({ status: 'removed', status_reason: 'repo deleted (missing for 7 days)' });
  });

  it('a market cap down more than 80% flags; the dev balance peak is tracked', async () => {
    listed();
    const w = world();
    w.balance = 2_000n; // bought more after the launch: the new peak
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + DAY);
    expect(getListed(TOKEN)!.creator_peak).toBe('2000');
    w.balance = 1_000n; // 50% of the peak: not more than 50%
    w.market = { mcapUsd: 1_000, liqHype: 20 };
    await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + 2 * DAY);
    expect(getListed(TOKEN)).toMatchObject({ status: 'flagged', status_reason: 'market cap down 90% since listing' });
  });

  it('GitHub unreadable: no status change from it, retried in 30 minutes, the error kept', async () => {
    listed();
    const w = world();
    w.gh.facts = new Error('socket hang up');
    const o = await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + 20 * DAY);
    expect(o).toMatchObject({ status: 'active', unknown: ['github'] });
    expect(getListed(TOKEN)).toMatchObject({ status: 'active', next_check_at: T0 + 20 * DAY + RECHECK_RULES.retrySec });
    expect(getListed(TOKEN)!.recheck_error).toMatch(/socket hang up/);
  });

  it('no GitHub token: GitHub unknown, nothing requested', async () => {
    listed();
    setGithubTokenForTest(null);
    const w = world();
    const o = await recheckBuilder(getListed(TOKEN)!, cfg, w.deps, T0 + DAY);
    expect(o.unknown).toContain('github');
    expect(w.deps.collect).not.toHaveBeenCalled();
  });
});

describe('the pass the jobs service runs', () => {
  it('at most RECHECK_RULES.perTick builders a tick, the longest waiting first', async () => {
    for (const n of [1, 2, 3]) listed(`0x00000000000000000000000000000000000b000${n}`);
    const w = world();
    const r = await runBuildersRecheck(w.deps, T0 + DAY);
    expect(r).toMatchObject({ checked: RECHECK_RULES.perTick, skipped: null });
    expect(w.deps.collect).toHaveBeenCalledTimes(RECHECK_RULES.perTick);
    const r2 = await runBuildersRecheck(w.deps, T0 + DAY);
    expect(r2.checked).toBe(1);
    expect((await runBuildersRecheck(w.deps, T0 + DAY)).checked).toBe(0);
  });

  it('skips the GitHub work while the token has few requests left this hour (the scanner comes first)', async () => {
    listed();
    const w = world();
    const fetchMock = vi.fn(async () =>
      new Response('{}', { status: 200, headers: { 'x-ratelimit-remaining': '400', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { ghGet } = await import('../../src/builder/github.js');
      await ghGet('/rate_limit_probe');
    } finally {
      vi.unstubAllGlobals();
    }
    const r = await runBuildersRecheck(w.deps, T0 + DAY);
    expect(r).toMatchObject({ checked: 0, skipped: 'github budget low (400 left this hour)' });
  });

  it('posts: deduped, stops on the hourly rate limit and retries later, never older than 24 h', async () => {
    listed();
    const w = world();
    setStatus(TOKEN, 'flagged', 'repo went quiet: no commit for 15 days', T0);
    setStatus(TOKEN, 'active', null, T0 + 60);
    setStatus(TOKEN, 'flagged', 'repo went quiet: no commit for 15 days', T0 + 120);
    w.postResult = { posted: false, postIds: [], reason: 'rate limited: 6 Builders List posts per hour' };
    expect(await postStatusChanges(w.deps, T0 + 200)).toBe(0);
    expect(w.posts).toHaveLength(1);
    w.postResult = { posted: true, postIds: [1] };
    expect(await postStatusChanges(w.deps, T0 + 300)).toBe(2);
    const hist = statusHistory([TOKEN]).get(TOKEN)!;
    // the third change repeats the first within 24 h: skipped, not posted twice
    expect(hist.map((h) => h.post_note)).toEqual(['skipped: same update posted (change 1)', 'posted', 'posted']);
    setStatus(TOKEN, 'active', null, T0 + 400);
    expect(await postStatusChanges(w.deps, T0 + 400 + 2 * DAY)).toBe(0);
    expect(statusHistory([TOKEN]).get(TOKEN)![0]!.post_note).toBe('expired: not posted within 24 h');
  });
});
