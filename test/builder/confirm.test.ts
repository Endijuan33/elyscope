/**
 * Late confirmation (src/builder/confirm.ts, owner decision 2026-12-08): the
 * re-check schedule and its window end, what one re-check stores, the buy
 * window counted from the confirmation, and no buy when the fresh on-chain
 * re-check fails. The builder check and the on-chain scan are injected: no
 * network, no keys.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { candidateSignals } from '../../src/agent/signals.js';
import {
  CONFIRM_RULES,
  confirmDue,
  confirmToken,
  confirmWindow,
  resetConfirmStateForTest,
  runConfirmPass,
  type ConfirmDeps,
} from '../../src/builder/confirm.js';
import { ghGet, resetGithubStateForTest, setGithubTokenForTest, withGithubFreshness } from '../../src/builder/github.js';
import type { BuilderResult } from '../../src/builder/index.js';
import { getListed } from '../../src/builder/list.js';
import { db, migrate, useTestDb } from '../../src/db.js';
import { buildersConfig, loadRisk } from '../../src/risk.js';
import { CHECK_ORDER, type Checks } from '../../src/scan/checks.js';
import type { ScanOutcome } from '../../src/scan/scanner.js';

const NOW = Date.parse('2026-12-08T12:00:00Z') / 1000;
const MIN = 60;
const HOUR = 3600;
const W = confirmWindow({ confirmWindowHours: 6, confirmEveryMin: 10 });
const TOKEN = '0x00000000000000000000000000000000000c0f01';

const OWNER = { ownerLogin: 'team', ownerType: 'org', ownerCreatedAt: '2022-01-01T00:00:00Z', fork: false, forkOk: true, larp: null };
const UNCONFIRMED = JSON.stringify({
  evidence: { strongMatch: false, strongWhy: [], tokenLink: 'claimed', claimed: ['the repo links the project website'], ...OWNER },
  attempts: 1,
});
const CONFIRMED = JSON.stringify({
  evidence: { strongMatch: true, strongWhy: ['the repo names the token address'], tokenLink: 'acknowledged', claimed: [], ...OWNER },
  attempts: 1,
});

interface Seed {
  launchedAt?: number;
  passAt?: number;
  checkedAt?: number;
  verdict?: string;
  facts?: string;
  status?: string;
  state?: string | null;
  confirmCheckedAt?: number | null;
}

function seed(token: string, o: Seed = {}): void {
  const launchedAt = o.launchedAt ?? NOW - 2 * HOUR;
  const passAt = o.passAt ?? launchedAt + 10 * MIN;
  db().prepare(`insert into launches (token, launched_at, source, first_seen_at) values (?, ?, 'chain', ?)`).run(token, launchedAt, launchedAt);
  db()
    .prepare(
      `insert into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json,
         github_url, github_source, builder_score, builder_verdict, builder_reasons, builder_facts, builder_checked_at, updated_at,
         confirm_state, confirm_checked_at)
       values (?, 'Project', 'PRJ', ?, ?, 82, '["39 holders"]', '{}', '{"marker":"first scan"}', 'https://github.com/team/project', 'api:github', 74, ?,
         '["not confirmed: neither the repo nor its website names this token"]', ?, ?, ?, ?, ?)`,
    )
    .run(token, passAt, o.status ?? 'pass', o.verdict ?? 'ok', o.facts ?? UNCONFIRMED, o.checkedAt ?? passAt + 30, passAt, o.state ?? null, o.confirmCheckedAt ?? null);
}

const row = (token: string = TOKEN) =>
  db().prepare('select * from signals where token = ?').get(token) as Record<string, unknown> & {
    scanned_at: number;
    onchain_score: number;
    builder_checked_at: number;
    builder_facts: string;
    raw_json: string;
    confirmed_at: number | null;
    confirm_state: string | null;
    confirm_checks: number | null;
    confirm_note: string | null;
  };

function builderResult(link: 'acknowledged' | 'claimed' | 'conflict', over: Partial<BuilderResult['outcome']> = {}): BuilderResult {
  const ack = link === 'acknowledged';
  return {
    outcome: {
      verdict: 'ok',
      score: 76,
      reasons: ack ? ['the repo names the token address', '3 contributors'] : ['not confirmed: neither the repo nor its website names this token'],
      githubUrl: 'https://github.com/team/project',
      githubSource: 'api:github',
      githubOthers: [],
      retryable: false,
      ...over,
    },
    facts: {
      evidence: { strongMatch: ack, strongWhy: ack ? ['the repo names the token address'] : [], tokenLink: link, claimed: [], ...OWNER },
      context: { name: 'Project', symbol: 'PRJ' },
    },
  };
}

const PASS_CHECKS = Object.fromEntries(CHECK_ORDER.map((n) => [n, { pass: true, quality: 1, value: null, reason: `${n} ok` }])) as Checks;

function scanResult(status: 'pass' | 'refused' | 'skip', reasons?: string[]): ScanOutcome {
  return {
    token: TOKEN,
    name: 'Project',
    symbol: 'PRJ',
    status,
    score: status === 'pass' ? 84 : 55,
    reasons: reasons ?? (status === 'pass' ? ['41 holders', 'market cap 1.6x the launch'] : ['market cap 2.4x the launch (above 2x) 1h after launch']),
    summary: '',
    mode: 'full',
    checks: PASS_CHECKS,
    changed: true,
    previousStatus: 'pass',
    builder: null,
    raw: { marker: 'fresh scan', pool: { hookKnown: true } },
  };
}

function deps(builder: BuilderResult | (() => Promise<BuilderResult>), onchain?: ScanOutcome) {
  const d = {
    builder: vi.fn(async () => (typeof builder === 'function' ? builder() : builder)),
    onchain: vi.fn(async () => {
      if (!onchain) throw new Error('the on-chain re-check must not run here');
      return onchain;
    }),
  };
  return d as typeof d & ConfirmDeps;
}

beforeEach(() => {
  useTestDb();
  resetConfirmStateForTest();
});

describe('the shipped settings', () => {
  it('re-checks for 6 hours after the launch, every 10 minutes', () => {
    const c = buildersConfig(loadRisk());
    expect({ hours: c.confirmWindowHours, everyMin: c.confirmEveryMin }).toEqual({ hours: 6, everyMin: 10 });
    expect(confirmWindow(c)).toEqual({ windowSec: 6 * HOUR, everySec: 10 * MIN });
  });
});

describe('re-check scheduling', () => {
  it('an unconfirmed ok pass is due 10 minutes after its last check, not before', () => {
    seed(TOKEN, { checkedAt: NOW - 11 * MIN });
    expect(confirmDue(NOW, W, 5).map((d) => d.token)).toEqual([TOKEN]);
    expect(confirmDue(NOW - 2 * MIN, W, 5)).toEqual([]);
    // After a re-check the next one counts from it.
    db().prepare('update signals set confirm_state = ?, confirm_checked_at = ? where token = ?').run('waiting', NOW - 4 * MIN, TOKEN);
    expect(confirmDue(NOW, W, 5)).toEqual([]);
    expect(confirmDue(NOW + 6 * MIN, W, 5).map((d) => d.token)).toEqual([TOKEN]);
  });

  it('the window ends 6 hours after the launch: no re-check, so no confirmation and no buy after it', () => {
    const launchedAt = NOW - 6 * HOUR + 5 * MIN;
    seed(TOKEN, { launchedAt, checkedAt: NOW - 30 * MIN });
    expect(confirmDue(NOW, W, 5).map((d) => d.token)).toEqual([TOKEN]);
    expect(confirmDue(launchedAt + 6 * HOUR, W, 5).map((d) => d.token)).toEqual([TOKEN]);
    expect(confirmDue(launchedAt + 6 * HOUR + 1, W, 5)).toEqual([]);
    expect(confirmDue(NOW, { ...W, windowSec: 0 }, 5)).toEqual([]);
  });

  it('only unconfirmed ok passes still waiting: never a confirmed, weak, refused or settled token', () => {
    const t = (n: number): string => `0x00000000000000000000000000000000000c0f${String(n).padStart(2, '0')}`;
    seed(t(10), { checkedAt: NOW - HOUR });
    seed(t(11), { checkedAt: NOW - HOUR, facts: CONFIRMED });
    seed(t(12), { checkedAt: NOW - HOUR, verdict: 'weak' });
    seed(t(13), { checkedAt: NOW - HOUR, status: 'refused' });
    seed(t(14), { checkedAt: NOW - HOUR, state: 'onchain_failed' });
    seed(t(15), { checkedAt: NOW - HOUR, state: 'confirmed' });
    seed(t(16), { checkedAt: NOW - HOUR, facts: 'not json' });
    seed(t(17), { checkedAt: NOW - 2 * HOUR, state: 'waiting', confirmCheckedAt: NOW - 20 * MIN });
    expect(confirmDue(NOW, W, 10).map((d) => d.token)).toEqual([t(10), t(17)]);
    // least recently checked first, and at most `limit`
    expect(confirmDue(NOW, W, 1).map((d) => d.token)).toEqual([t(10)]);
  });

  it('the pass re-checks at most CONFIRM_RULES.perPass tokens and never one outside the window', async () => {
    const t = (n: number): string => `0x00000000000000000000000000000000000c0e${String(n).padStart(2, '0')}`;
    for (let i = 1; i <= 3; i++) seed(t(i), { checkedAt: NOW - HOUR - i });
    seed(t(9), { launchedAt: NOW - 7 * HOUR, checkedAt: NOW - HOUR });
    const d = deps(builderResult('claimed'));
    const r = await runConfirmPass(d, NOW);
    expect(r).toMatchObject({ checked: CONFIRM_RULES.perPass, confirmed: 0, skipped: null });
    expect(d.builder.mock.calls.map((c) => (c as unknown[])[0])).toEqual([t(3), t(2)]);
    expect(row(t(9)).confirm_checks).toBeNull();
  });
});

describe('GitHub answers during a re-check', () => {
  it('a README cached 2 minutes ago is revalidated (If-None-Match, a free 304), not reused for 6 hours', async () => {
    setGithubTokenForTest('test-token');
    resetGithubStateForTest();
    const path = '/repos/team/project/readme';
    db()
      .prepare('insert into github_cache (url, etag, status, body, fetched_at) values (?, ?, 200, ?, ?)')
      .run(path, '"v1"', JSON.stringify({ size: 5, text: 'hello' }), Math.floor(Date.now() / 1000) - 120);
    const fetchMock = vi.fn(async () => new Response(null, { status: 304, headers: { 'x-ratelimit-remaining': '4999' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect((await ghGet(path)).cache).toBe('fresh');
      expect(fetchMock).not.toHaveBeenCalled();
      const r = await withGithubFreshness(CONFIRM_RULES.githubFreshSec, () => ghGet<{ text: string }>(path));
      expect(r).toMatchObject({ cache: 'revalidated', body: { text: 'hello' } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const init = (fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1];
      expect(init.headers['if-none-match']).toBe('"v1"');
    } finally {
      vi.unstubAllGlobals();
      setGithubTokenForTest(undefined);
    }
  });
});

describe('the database migration', () => {
  it('adds the confirmation columns empty, and never lists a token its project has not confirmed (it lists a confirmed one)', () => {
    const OTHER = '0x00000000000000000000000000000000000c0f99';
    seed(TOKEN);
    seed(OTHER, { facts: CONFIRMED });
    migrate(db()); // runs at every start: the backfill of the Builders List
    expect(getListed(TOKEN)).toBeUndefined();
    expect(getListed(OTHER)?.status).toBe('active');
    expect(row()).toMatchObject({ confirmed_at: null, confirm_state: null, confirm_checked_at: null, confirm_checks: null, confirm_note: null });
  });
});

describe('one re-check', () => {
  it('still not confirmed: only the note changes, the stored check stays as it was', async () => {
    seed(TOKEN, { checkedAt: NOW - 11 * MIN });
    const before = row();
    const o = await confirmToken(TOKEN, W, deps(builderResult('claimed')), NOW);
    expect(o.result).toBe('waiting');
    const after = row();
    expect(after).toMatchObject({ confirm_state: 'waiting', confirm_checks: 1, confirmed_at: null, builder_checked_at: before.builder_checked_at, builder_facts: before.builder_facts });
    expect(after.confirm_note).toMatch(/^not confirmed by the project yet .*tried again in 10 min$/);
  });

  it('a check that could not finish (GitHub down) keeps waiting and stores nothing', async () => {
    seed(TOKEN, { checkedAt: NOW - 11 * MIN });
    const before = row();
    const o = await confirmToken(TOKEN, W, deps(builderResult('claimed', { verdict: 'unknown', score: null, retryable: true, reasons: ['github rate limited (HTTP 429)'] })), NOW);
    expect(o.result).toBe('waiting');
    expect(row()).toMatchObject({ builder_facts: before.builder_facts, confirm_state: 'waiting' });
    expect(row().confirm_note).toMatch(/could not finish \(github rate limited/);
  });

  it('a red flag found later is stored and ends the re-checks', async () => {
    seed(TOKEN, { checkedAt: NOW - 11 * MIN });
    const flag = builderResult('conflict', { verdict: 'red_flag', score: 15, reasons: ["copycat: the project's own website names a different token contract (0xaaaa...aaaa)"] });
    const o = await confirmToken(TOKEN, W, deps(flag), NOW);
    expect(o.result).toBe('red_flag');
    expect(row()).toMatchObject({ builder_verdict: 'red_flag', confirm_state: 'red_flag', confirmed_at: null });
    expect(confirmDue(NOW + HOUR, W, 5)).toEqual([]);
  });

  it('confirmed + fresh on-chain pass: the buy window opens at the confirmation, for 5 minutes, never from the old pass', async () => {
    seed(TOKEN, { launchedAt: NOW - 2 * HOUR, checkedAt: NOW - 11 * MIN });
    // Before: the pass is almost 2 hours old, not a buy candidate.
    expect(candidateSignals(NOW, true, 300).map((s) => s.token)).not.toContain(TOKEN);

    const d = deps(builderResult('acknowledged'), scanResult('pass'));
    const o = await confirmToken(TOKEN, W, d, NOW);
    expect(o.result).toBe('confirmed');
    expect(d.onchain).toHaveBeenCalledWith(TOKEN, NOW);
    const r = row();
    // The fresh scan is the stored scan now; the builder result is the confirmed one.
    expect(r).toMatchObject({ confirmed_at: NOW, confirm_state: 'confirmed', scanned_at: NOW, onchain_score: 84, builder_checked_at: NOW, builder_verdict: 'ok' });
    expect(JSON.parse(r.raw_json)).toMatchObject({ marker: 'fresh scan', lateConfirm: true });
    expect(JSON.parse(r.builder_facts).evidence).toMatchObject({ strongMatch: true, tokenLink: 'acknowledged' });
    expect(r.confirm_note).toMatch(/^confirmed by the project \(the repo names the token address\); fresh on-chain re-check passed, score 84$/);
    // A confirmed builder enters the Builders List.
    expect(getListed(TOKEN)?.status).toBe('active');

    expect(candidateSignals(NOW, true, 300).map((s) => s.token)).toContain(TOKEN);
    expect(candidateSignals(NOW + 300, true, 300).map((s) => s.token)).toContain(TOKEN);
    expect(candidateSignals(NOW + 301, true, 300).map((s) => s.token)).not.toContain(TOKEN);
    // Set once: nothing re-checks it again.
    expect(confirmDue(NOW + HOUR, W, 5)).toEqual([]);
  });

  it('confirmed, but the fresh on-chain re-check refuses it: no buy window, the stored pass stays as it was', async () => {
    seed(TOKEN, { checkedAt: NOW - 11 * MIN });
    const before = row();
    const runsBefore = (db().prepare('select count(*) n from scan_runs where token = ?').get(TOKEN) as { n: number }).n;
    const o = await confirmToken(TOKEN, W, deps(builderResult('acknowledged'), scanResult('refused')), NOW);
    expect(o.result).toBe('onchain_failed');
    const r = row();
    expect(r).toMatchObject({ confirmed_at: null, confirm_state: 'onchain_failed', scanned_at: before.scanned_at, onchain_score: 82, raw_json: before.raw_json });
    expect(r.confirm_note).toMatch(/^confirmed by the project, but the fresh on-chain re-check refused it \(market cap 2\.4x .*\): no buy$/);
    // The project did confirm: that is stored. The refused re-check is kept in the audit.
    expect(JSON.parse(r.builder_facts).evidence.tokenLink).toBe('acknowledged');
    expect((db().prepare('select count(*) n from scan_runs where token = ?').get(TOKEN) as { n: number }).n).toBe(runsBefore + 1);
    expect(candidateSignals(NOW, true, 300).map((s) => s.token)).not.toContain(TOKEN);
    expect(confirmDue(NOW + HOUR, W, 5)).toEqual([]);
  });

  it('confirmed, but the fresh on-chain re-check is undecided (an unknown input): nothing stored, tried again', async () => {
    seed(TOKEN, { checkedAt: NOW - 11 * MIN });
    const before = row();
    const o = await confirmToken(TOKEN, W, deps(builderResult('acknowledged'), scanResult('skip', ['pool not readable'])), NOW);
    expect(o.result).toBe('waiting');
    expect(row()).toMatchObject({ confirmed_at: null, confirm_state: 'waiting', builder_facts: before.builder_facts, scanned_at: before.scanned_at });
    expect(row().confirm_note).toMatch(/not decided yet \(pool not readable\)/);
    expect(candidateSignals(NOW, true, 300).map((s) => s.token)).not.toContain(TOKEN);
    expect(confirmDue(NOW + 10 * MIN, W, 5).map((d) => d.token)).toEqual([TOKEN]);
  });

  it('a token that is no longer an unconfirmed pass is skipped without any read', async () => {
    seed(TOKEN, { checkedAt: NOW - 11 * MIN, facts: CONFIRMED });
    const d = deps(builderResult('acknowledged'), scanResult('pass'));
    expect((await confirmToken(TOKEN, W, d, NOW)).result).toBe('skipped');
    expect(d.builder).not.toHaveBeenCalled();
  });
});
