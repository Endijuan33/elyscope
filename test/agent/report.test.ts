/**
 * The dry-run report: every number must match the journal. Two checks:
 *   1. a hand-built journal with known answers (window edges, live rows and
 *      duplicates excluded);
 *   2. a journal written by the real agent loop, compared with direct SQL.
 * Plus the script writes the file.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertDecision, NO_META, type Step } from '../../src/agent/journal.js';
import { resetAgentCachesForTest, tick } from '../../src/agent/loop.js';
import { buildDryrunReport, dryrunStats } from '../../src/agent/report.js';
import { db, now } from '../../src/db.js';
import { realizedPnlWeiSince } from '../../src/ledger.js';
import * as S from '../sender/support.js';

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const { fakePublicClient } = await import('../sender/support.js');
  return { ...actual, publicClient: fakePublicClient };
});
vi.mock('../../src/montra/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/core.js')>();
  const { fakeCore } = await import('../sender/support.js');
  return { ...actual, ...fakeCore };
});
vi.mock('../../src/montra/pool.js', async () => (await import('../sender/support.js')).fakePool);
vi.mock('../../src/posting/index.js', async () => ({ publish: (await import('../sender/support.js')).fakePublish }));

const DAY = 86_400;

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  resetAgentCachesForTest();
});
afterEach(() => S.cleanupWorld());

const t = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;

function decision(token: string | null, step: Step & { verdict?: string }, at = now(), dryRun = true): void {
  insertDecision(token, { ...NO_META, builderVerdict: step.verdict ?? null }, step, dryRun, at);
}

describe('hand-built journal', () => {
  function build(): void {
    const n = now();
    // signals: 5 in the window, 1 outside
    S.insertSignal(t(0xa1));
    S.insertSignal(t(0xa2));
    S.insertSignal(t(0xa3), { status: 'refused' });
    S.insertSignal(t(0xa4), { status: 'refused' });
    S.insertSignal(t(0xa5), { status: 'skip' });
    S.insertSignal(t(0xa6), { scannedAt: n - 2 * DAY });

    // gate refusals and size cuts
    const skip = (token: string, verdict: string): void => decision(token, { stage: 'gate', action: 'skip', reason: `builder ${verdict}: no buy`, verdict, data: { cut: false } });
    const cut = (token: string, verdict: string, isCut: boolean): void =>
      decision(token, { stage: 'gate', action: 'buy', reason: `builder ${verdict}`, verdict, data: { sizePct: isCut ? 50 : 100, cut: isCut } });
    skip(t(1), 'none');
    skip(t(1), 'none'); // same token twice: counted once
    skip(t(2), 'none');
    skip(t(3), 'unknown');
    skip(t(4), 'red_flag');
    skip(t(5), 'red_flag');
    skip(t(9), 'weak');
    cut(t(6), 'weak', true);
    cut(t(7), 'none', true);
    cut(t(8), 'ok', false);
    decision(t(10), { stage: 'gate', action: 'skip', reason: 'builder red_flag', verdict: 'red_flag' }, n - 2 * DAY); // outside
    decision(t(12), { stage: 'gate', action: 'skip', reason: 'builder red_flag', verdict: 'red_flag' }, n, false); // live row

    // risk refusals
    decision(t(6), { stage: 'risk', action: 'refused', reason: 'max open positions (3) reached' });
    decision(t(7), { stage: 'risk', action: 'refused', reason: 'max open positions (3) reached' });
    decision(t(6), { stage: 'risk', action: 'refused', reason: 'max open positions (3) reached' });
    decision(t(8), { stage: 'risk', action: 'refused', reason: 'daily loss stop: realized -12.50 USD today (limit -10)' });
    decision(null, { stage: 'risk', action: 'refused', reason: 'drawdown stop: -55.0%, KILL tripped' });
    decision(t(8), { stage: 'send', action: 'refused', reason: 'fresh quote failed: UnexpectedRevert' });
    decision(t(11), { stage: 'builder', action: 'hold', reason: 'waiting for the builder check: never buy before it is stored' });
    decision(t(8), { stage: 'exit', action: 'sell', reason: 'stop loss', data: { kind: 'stop_loss' } });
    decision(t(6), { stage: 'exit', action: 'sell', reason: 'take profit', data: { kind: 'take_profit' } });

    // trades and positions
    const p6 = S.insertPosition({ token: t(6), costWei: S.hype(0.3), tokens: S.hype(300) });
    const p8 = S.insertPosition({ token: t(8), costWei: S.hype(0.4), tokens: S.hype(400), status: 'closed', proceedsWei: S.hype(0.5) });
    S.insertPosition({ token: t(13), costWei: S.hype(1), tokens: 1n, status: 'closed', proceedsWei: 0n, openedAt: n - 3 * DAY, closedAt: n - 2 * DAY });
    S.insertTradeRow({ token: t(6), side: 'buy', amountIn: S.hype(0.3), amountOut: S.hype(300), positionId: p6 });
    S.insertTradeRow({ token: t(8), side: 'buy', amountIn: S.hype(0.4), amountOut: S.hype(400), positionId: p8 });
    S.insertTradeRow({ token: t(8), side: 'sell', amountIn: S.hype(400), amountOut: S.hype(0.5), positionId: p8 });
    S.insertTradeRow({ token: t(13), side: 'buy', amountIn: S.hype(1), amountOut: 1n, at: n - 3 * DAY });
    S.insertTradeRow({ token: t(14), side: 'buy', amountIn: S.hype(9), amountOut: 1n, dryRun: 0, status: 'confirmed' });
  }

  it('counts exactly what the journal holds', () => {
    build();
    const s = dryrunStats(now() - DAY, now());
    expect(s.signals).toEqual({ total: 5, pass: 2, refused: 2, skip: 1, other: 0 });
    expect(s.gate).toEqual({
      none: { refused: 2, cut: 1 },
      unknown: { refused: 1, cut: 0 },
      red_flag: { refused: 2, cut: 0 },
      weak: { refused: 1, cut: 1 },
    });
    expect(s.riskRefusals.map(({ key, count, tokens }) => ({ key, count, tokens }))).toEqual([
      { key: 'max open positions', count: 3, tokens: 2 },
      { key: 'daily loss stop', count: 1, tokens: 1 },
      { key: 'drawdown stop', count: 1, tokens: 0 },
    ]);
    expect(s.otherRefusals).toEqual([{ stage: 'send', reason: 'fresh quote failed: UnexpectedRevert', count: 1 }]);
    expect(s.waitingForBuilderTokens).toBe(1);
    expect(s.evaluatedTokens).toBe(10); // t(1)..t(9) and t(11); t(10) is outside, t(12) is live
    expect(s.buys).toEqual({ count: 2, tokens: 2, hypeWei: S.hype(0.7), usd: 17.5 });
    expect(s.sells).toEqual({ count: 1, hypeWei: S.hype(0.5) });
    expect(s.positions).toEqual({ opened: 2, closed: 1, openNow: 1 });
    expect(s.realized).toEqual({ closed: 1, pnlWei: S.hype(0.1), usd: 2.5, wins: 1, losses: 0 });
    expect(s.exits).toEqual([
      { kind: 'stop_loss', count: 1 },
      { kind: 'take_profit', count: 1 },
    ]);
    expect(s.trades).toHaveLength(3);
  });

  it('renders those numbers, with no em or en dashes', () => {
    build();
    const { markdown } = buildDryrunReport(now() - DAY, now());
    expect(markdown).toContain('| Signals seen | 5 (pass 2, refused 2, skip 1) |');
    expect(markdown).toContain('| Buys it would have made | 2 on 2 tokens, 0.7 HYPE (17.50 USD) |');
    expect(markdown).toContain('| Simulated realized PnL | 0.1 HYPE (2.50 USD) on 1 closed: 1 won, 0 lost |');
    expect(markdown).toContain('| max open positions | 3 | 2 | max open positions (3) reached |');
    expect(markdown).toContain('| red_flag | 2 | 0 |');
    expect(markdown).toContain('| weak | 1 | 1 |');
    expect(markdown).not.toMatch(/[–—]/);
  });

  it('says unknown, not 0, when a USD price is missing from the journal', () => {
    build();
    db().prepare(`update trades set usd_per_hype = null where side = 'sell'`).run();
    const s = dryrunStats(now() - DAY, now());
    expect(s.realized.usd).toBeNull();
    expect(buildDryrunReport(now() - DAY, now()).markdown).toContain('| Simulated realized PnL | 0.1 HYPE (unknown) on 1 closed');
  });
});

describe('journal written by the agent loop', () => {
  it('the report matches direct SQL over what the loop wrote', async () => {
    const tokens = [S.TOKEN_A, S.TOKEN_B, S.TOKEN_C, S.TOKEN_D, S.TOKEN_E];
    for (const tk of tokens) S.market.add(tk);
    // The verdict sizes on their own (the real-builder gate would refuse the weak builder).
    S.setRisk({ builders: S.RELAXED_BUILDERS });
    S.insertSignal(S.TOKEN_A, { verdict: 'ok' });
    S.insertSignal(S.TOKEN_B, { verdict: 'red_flag' });
    S.insertSignal(S.TOKEN_C, { verdict: 'none', githubUrl: null });
    S.insertSignal(S.TOKEN_D, { verdict: 'weak' });
    S.insertSignal(S.TOKEN_E, { verdict: null });
    S.insertSignal(t(0xf1), { status: 'refused', verdict: null });
    await tick();
    S.market.setPriceMultiple(S.TOKEN_A, 0.5);
    S.advanceClock(60);
    await tick();
    S.advanceClock(60);
    await tick();

    const from = now() - DAY;
    const to = now();
    const s = dryrunStats(from, to);
    const one = <T>(sql: string, ...p: unknown[]): T => db().prepare(sql).get(...p) as T;

    expect(s.signals.total).toBe(one<{ n: number }>('select count(*) n from signals where scanned_at between ? and ?', from, to).n);
    expect(s.signals).toMatchObject({ total: 6, pass: 5, refused: 1 });
    expect(s.buys.count).toBe(one<{ n: number }>(`select count(*) n from trades where dry_run = 1 and side = 'buy' and status = 'simulated'`).n);
    expect(s.buys.count).toBe(2);
    expect(s.sells.count).toBe(1);
    expect(s.realized.pnlWei).toBe(realizedPnlWeiSince(from, true));
    expect(s.realized.pnlWei < 0n).toBe(true);
    expect(s.realized).toMatchObject({ closed: 1, wins: 0, losses: 1 });
    expect(s.gate).toEqual({
      none: { refused: 1, cut: 0 },
      unknown: { refused: 0, cut: 0 },
      red_flag: { refused: 1, cut: 0 },
      weak: { refused: 0, cut: 1 },
    });
    expect(s.waitingForBuilderTokens).toBe(1);
    expect(s.evaluatedTokens).toBe(one<{ n: number }>('select count(distinct token) n from decisions where dry_run = 1 and token is not null').n);
    // The on-chain refused signal is not a buy candidate, so 5 of the 6 are evaluated.
    expect(s.evaluatedTokens).toBe(5);
    expect(s.exits).toEqual([{ kind: 'stop_loss', count: 1 }]);
    expect(s.positions).toEqual({ opened: 2, closed: 1, openNow: 1 });
  });
});

describe('scripts/dryrun-report.ts', () => {
  it('writes the markdown file from the journal', () => {
    vi.useRealTimers();
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const dir = mkdtempSync(join(tmpdir(), 'elyscope-report-'));
    const out = join(dir, 'report.md');
    try {
      const r = spawnSync(join(root, 'node_modules', '.bin', 'tsx'), ['scripts/dryrun-report.ts', '--hours', '24', '--out', out], {
        cwd: root,
        env: { ...process.env, DB_PATH: ':memory:' },
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(out)).toBe(true);
      const md = readFileSync(out, 'utf8');
      expect(md).toContain('# Elyscope dry-run report');
      expect(md).toContain('| Signals seen | 0 (pass 0, refused 0, skip 0) |');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
