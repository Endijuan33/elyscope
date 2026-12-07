/**
 * /builders.json from the persistent Builders List: statuses with their
 * reasons, the last re-check, the status history, the repo snapshot (repo text
 * re-cleaned: untrusted), the counters per status, and the plain journal lines
 * for status changes and real-builder refusals.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { listBuilder, setStatus } from '../../src/builder/list.js';
import { db, useTestDb } from '../../src/db.js';
import { buildersJson, decisionsJson } from '../../src/web/data.js';
import { plainReason } from '../../src/web/plain.js';

const A = '0x00000000000000000000000000000000000b0001';
const B = '0x00000000000000000000000000000000000b0002';
const T0 = 1_796_000_000;

function signal(token: string, name: string, snapshot: Record<string, unknown> | null): void {
  db()
    .prepare(
      `insert into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json,
         github_url, builder_score, builder_verdict, builder_reasons, builder_facts, builder_checked_at, updated_at)
       values (?, ?, ?, ?, 'pass', 82, '[]', '{}', '{}', ?, 81, 'ok', '["3 contributors, accounts up to 2 years older than the repo"]', ?, ?, ?)`,
    )
    .run(token, name, name.toUpperCase(), T0, `https://github.com/acme/${name}`, JSON.stringify({ snapshot }), T0, T0);
}

const snapshot = {
  repo: 'acme/alpha',
  at: T0,
  languages: [{ name: 'TypeScript', pct: 90 }],
  top: [
    { name: 'src', dir: true },
    { name: 'README.md', dir: false },
  ],
  topMore: 0,
  sizeKb: 1200,
  readme: 'Alpha: a launch scanner. Visit https://evil.example/x for <script>',
  commits: [{ message: 'fix the scanner', date: '2026-11-30T10:00:00Z', author: 'dev1' }],
  commitsTotal: { n: 40, exact: true },
  lastCommitAt: T0 - 3600,
  stars: 2,
  forks: 0,
  openIssues: 1,
  license: 'MIT',
  latestRelease: { tag: 'v0.2.0', at: '2026-11-20T00:00:00Z' },
  ci: { conclusion: 'failure', status: 'completed', name: 'ci', at: '2026-11-30T10:00:00Z' },
};

beforeEach(() => {
  useTestDb();
  signal(A, 'alpha', snapshot);
  signal(B, 'beta', null);
  listBuilder(A, T0);
  listBuilder(B, T0);
});

describe('/builders.json from the Builders List', () => {
  it('every listed builder with its status, reason, last re-check, history and repo snapshot', () => {
    setStatus(B, 'flagged', 'repo went quiet: no commit for 15 days', T0 + 100);
    db().prepare('update builders_list set rechecked_at = ? where token = ?').run(T0 + 100, B);
    const j = buildersJson();
    expect(j.counters).toMatchObject({ buildersVerified: 2, active: 1, flagged: 1, removed: 0 });
    // active first, then flagged, then removed
    expect(j.builders.map((b) => [b.token, b.status])).toEqual([
      [A, 'active'],
      [B, 'flagged'],
    ]);
    const b = j.builders[1]!;
    expect(b).toMatchObject({
      status: 'flagged',
      statusReason: 'repo went quiet: no commit for 15 days',
      statusAt: T0 + 100,
      lastRecheckedAt: T0 + 100,
      builderScore: 81,
      evidence: '3 contributors, accounts up to 2 years older than the repo',
      githubUrl: 'https://github.com/acme/beta',
      repo: null,
    });
    expect(b.history).toEqual([{ at: T0 + 100, from: 'active', to: 'flagged', reason: 'repo went quiet: no commit for 15 days' }]);
    const a = j.builders[0]!;
    expect(a).toMatchObject({ status: 'active', statusReason: null, lastRecheckedAt: 'unknown', history: [] });
    expect(a.repo).toMatchObject({
      repo: 'acme/alpha',
      languages: [{ name: 'TypeScript', pct: 90 }],
      top: [
        { name: 'src', dir: true },
        { name: 'README.md', dir: false },
      ],
      commitsTotal: { n: 40, exact: true },
      license: 'MIT',
      latestRelease: { tag: 'v0.2.0' },
      ci: 'CI failing',
      commits: [{ message: 'fix the scanner', author: 'dev1' }],
    });
    // repo text is re-cleaned on the way out: no link survives
    expect(a.repo!.readme).toBe('Alpha: a launch scanner. Visit [link] for <script>');
    expect(JSON.stringify(j)).not.toContain('https://evil.example');
  });

  it('a removed builder stays on the list (public), with no next re-check', () => {
    setStatus(A, 'removed', 'liquidity pulled from the pool', T0 + 5);
    const a = buildersJson().builders.find((x) => x.token === A)!;
    expect(a).toMatchObject({ status: 'removed', statusReason: 'liquidity pulled from the pool', nextCheckAt: null });
  });
});

describe('plain journal lines', () => {
  it('a status change is its own line in the Decisions feed', () => {
    setStatus(A, 'flagged', 'dev wallet sold 62% of its tokens', T0 + 10);
    setStatus(A, 'active', null, T0 + 20);
    const feed = decisionsJson({ mode: 'all', limit: 10, before: null }).decisions;
    expect(feed.map((d) => [d.kind, d.label, d.text])).toEqual([
      ['builders', 'Builders List', 'now active: the earlier reasons cleared'],
      ['builders', 'Builders List', 'now flagged: dev wallet sold 62% of its tokens'],
    ]);
  });

  it('real-builder refusals read in plain words', () => {
    expect(plainReason('Not bought: repo does not name the project')).toBe('repo does not name the project');
    expect(plainReason('Not bought: builder flagged on the Builders List (builder red flag: repo missing)')).toBe(
      'builder flagged on the Builders List (builder red flag: repo missing)',
    );
    expect(plainReason('builder ok: full size; verified real builder: score 82, the repo names the token address')).toBe('full size');
  });
});
