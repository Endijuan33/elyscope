/**
 * Late confirmation end to end with the real agent loop in dry-run (the real
 * send function, journal and paper ledger; a fake chain, Montra layer and
 * poster): a pass the project confirms hours after its launch is bought within
 * 5 minutes of the confirmation, never on the old pass, never after the window,
 * and never when the fresh on-chain re-check at the confirmation failed.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAgentCachesForTest, tick } from '../../src/agent/loop.js';
import { confirmToken, confirmWindow, resetConfirmStateForTest, type ConfirmDeps } from '../../src/builder/confirm.js';
import type { BuilderResult } from '../../src/builder/index.js';
import { db, now } from '../../src/db.js';
import { CHECK_ORDER, type Checks } from '../../src/scan/checks.js';
import type { ScanOutcome } from '../../src/scan/scanner.js';
import { sendTx, type Purpose } from '../../src/sender.js';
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
vi.mock('../../src/sender.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/sender.js')>();
  const { events } = await import('../sender/support.js');
  return {
    ...actual,
    sendTx: vi.fn(async (req: Parameters<typeof actual.sendTx>[0]) => {
      events.push({ type: 'send', purpose: req.purpose, ref: req.ref });
      return actual.sendTx(req);
    }),
  };
});

const W = confirmWindow({ confirmWindowHours: 6, confirmEveryMin: 10 });
const HOUR = 3600;
const OWNER = { ownerLogin: 'team', ownerType: 'org', ownerCreatedAt: '2022-01-01T00:00:00Z', fork: false, forkOk: true, larp: null };
const UNCONFIRMED = JSON.stringify({ evidence: { strongMatch: false, strongWhy: [], tokenLink: 'claimed', claimed: ['the repo links the project website'], ...OWNER } });

const sendCalls = (purpose: Purpose, ref?: string): unknown[] =>
  vi.mocked(sendTx).mock.calls.filter(([r]) => r.purpose === purpose && (ref === undefined || r.ref === ref.toLowerCase()));
const lastDecision = (token: string) =>
  db().prepare('select stage, action, reason from decisions where token = ? order by id desc limit 1').get(token.toLowerCase()) as
    | { stage: string; action: string; reason: string }
    | undefined;

/** An unconfirmed ok pass, first scanned and checked `ageSec` ago, launched 10 minutes before that. */
function unconfirmedPass(token: string, ageSec: number): void {
  const t = now() - ageSec;
  S.market.add(token as `0x${string}`);
  db().prepare(`insert into launches (token, launched_at, source, first_seen_at) values (?, ?, 'chain', ?)`).run(token.toLowerCase(), t - 600, t - 600);
  S.insertSignal(token, { scannedAt: t, facts: UNCONFIRMED, builderScore: 74 });
  db().prepare('update signals set builder_checked_at = ?, first_verdict_at = ?, first_pass_at = ? where token = ?').run(t + 20, t + 20, t, token.toLowerCase());
}

const ACK: BuilderResult = {
  outcome: {
    verdict: 'ok',
    score: 76,
    reasons: ['the repo names the token address', '4 contributors'],
    githubUrl: 'https://github.com/example/project',
    githubSource: 'api:github',
    githubOthers: [],
    retryable: false,
  },
  facts: { evidence: { strongMatch: true, strongWhy: ['the repo names the token address'], tokenLink: 'acknowledged', claimed: [], ...OWNER } },
};

const PASS_CHECKS = Object.fromEntries(CHECK_ORDER.map((n) => [n, { pass: true, quality: 1, value: null, reason: `${n} ok` }])) as Checks;
const scan = (token: string, status: 'pass' | 'refused'): ScanOutcome => ({
  token,
  name: 'Test Token',
  symbol: 'TST',
  status,
  score: status === 'pass' ? 84 : 50,
  reasons: status === 'pass' ? ['41 holders'] : ['market cap 2.6x the launch (above 2x) 1h after launch'],
  summary: '',
  mode: 'full',
  checks: PASS_CHECKS,
  changed: true,
  previousStatus: 'pass',
  builder: null,
  raw: { pool: { hookKnown: true } },
});
const deps = (status: 'pass' | 'refused'): ConfirmDeps => ({ builder: async () => ACK, onchain: async (token) => scan(token, status) });

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  resetAgentCachesForTest();
  resetConfirmStateForTest();
});
afterEach(() => S.cleanupWorld());

describe('late confirmation and the agent', () => {
  it('a fresh unconfirmed pass is not bought, and the journal says plainly that the project has not confirmed it', async () => {
    unconfirmedPass(S.TOKEN_B, 30);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(lastDecision(S.TOKEN_B)).toEqual({
      stage: 'gate',
      action: 'skip',
      reason: 'Not bought: the project has not confirmed this token yet (neither its repo nor its website names it); checked again for 6 hours after launch',
    });
  });

  it('confirmed 2 hours after the pass: never bought on the old pass, bought within 5 minutes of the confirmation', async () => {
    unconfirmedPass(S.TOKEN_A, 2 * HOUR);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(lastDecision(S.TOKEN_A)).toBeUndefined(); // an old pass is not even a candidate

    expect((await confirmToken(S.TOKEN_A, W, deps('pass'), now())).result).toBe('confirmed');
    S.advanceClock(60);
    const r = await tick();
    expect(r.buys).toMatchObject({ bought: 1 });
    expect(sendCalls('trade_buy', S.TOKEN_A)).toHaveLength(1);
    // The call still goes out first, and the same gates ran (real builder, full size).
    expect(S.events.filter((e) => e.ref?.toLowerCase() === S.TOKEN_A.toLowerCase()).map((e) => `${e.type}:${e.kind ?? e.purpose}`)).toEqual(['publish:call', 'send:trade_buy']);
    const gate = db().prepare(`select reason from decisions where token = ? and stage = 'gate' order by id desc limit 1`).get(S.TOKEN_A.toLowerCase()) as { reason: string };
    expect(gate.reason).toMatch(/^builder ok: full size; verified real builder: score 76, the repo names the token address/);
  });

  it('no buy once the 5 minutes after the confirmation are over', async () => {
    unconfirmedPass(S.TOKEN_C, 2 * HOUR);
    expect((await confirmToken(S.TOKEN_C, W, deps('pass'), now())).result).toBe('confirmed');
    S.advanceClock(301);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
  });

  it('no buy when the fresh on-chain re-check at the confirmation fails', async () => {
    unconfirmedPass(S.TOKEN_D, 2 * HOUR);
    expect((await confirmToken(S.TOKEN_D, W, deps('refused'), now())).result).toBe('onchain_failed');
    await tick();
    S.advanceClock(60);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(S.fakePublish).not.toHaveBeenCalled();
  });
});
