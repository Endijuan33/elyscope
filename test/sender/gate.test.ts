/**
 * The signal gate inside sendTx(): on-chain PASS, minimum score, the builder
 * verdict stored, red_flag never, none / unknown only with buyWithoutGithub
 * and at noGithubSizePct, weak at weakBuilderSizePct. Each case tries to buy
 * and must be refused by the send function itself.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/db.js';
import { sendTx } from '../../src/sender.js';
import * as S from './support.js';

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const { fakePublicClient } = await import('./support.js');
  return { ...actual, publicClient: fakePublicClient };
});
vi.mock('../../src/montra/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/core.js')>();
  const { fakeCore } = await import('./support.js');
  return { ...actual, ...fakeCore };
});

const A = S.TOKEN_A;
const FULL = S.capWei(10); // 0.4 HYPE
const HALF = S.capWei(5); // 0.2 HYPE
const WEAK = S.capWei(7.5); // 0.3 HYPE

function world(verdict: string | null, risk: Parameters<typeof S.riskWith>[0] = {}, signal: Partial<S.SignalFixture> = {}): void {
  S.resetWorld({ risk });
  S.market.add(A);
  S.insertCapital(S.hype(4));
  S.insertSignal(A, { verdict, ...signal });
  S.insertCallPost(A);
}

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
});
afterEach(() => S.cleanupWorld());

describe('never buys before the builder check is stored', () => {
  it('refuses while builder_verdict is NULL', async () => {
    world(null);
    const out = await sendTx(S.buyReq(A, S.hype(0.01)));
    expect(out.reason).toBe('builder check not stored yet: never buy before it finishes');
  });

  it('refuses an empty verdict and an unrecognized one', async () => {
    world('');
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toMatch(/builder check not stored yet/);
    world('great');
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe('unknown builder verdict great');
  });
});

describe('red_flag never buys', () => {
  it('refuses with the default settings', async () => {
    world('red_flag');
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe('builder red_flag: never buy');
  });

  it('refuses even with buyWithoutGithub on and every size setting at 100%', async () => {
    world('red_flag', { buyWithoutGithub: true, noGithubSizePct: 100, weakBuilderSizePct: 100 });
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe('builder red_flag: never buy');
  });
});

describe('no GitHub (none / unknown)', () => {
  for (const v of ['none', 'unknown']) {
    it(`${v}: refused by default (buyWithoutGithub off)`, async () => {
      world(v);
      expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe(`builder verdict ${v}: buyWithoutGithub is off`);
    });

    it(`${v}: with buyWithoutGithub on, only the size shrinks to noGithubSizePct (50%)`, async () => {
      world(v, { buyWithoutGithub: true });
      expect((await sendTx(S.buyReq(A, FULL))).reason).toMatch(/above the cap .*\(5 USD at 25/);
      expect((await sendTx(S.buyReq(A, HALF + 1n))).reason).toMatch(/above the cap/);
      expect((await sendTx(S.buyReq(A, HALF))).status).toBe('simulated');
    });
  }
});

describe('weak and ok', () => {
  it('weak: capped at weakBuilderSizePct (75%)', async () => {
    world('weak');
    expect((await sendTx(S.buyReq(A, FULL))).reason).toMatch(/above the cap .*\(7.5 USD/);
    expect((await sendTx(S.buyReq(A, WEAK))).status).toBe('simulated');
  });

  it('ok: full size', async () => {
    world('ok');
    expect((await sendTx(S.buyReq(A, FULL))).status).toBe('simulated');
  });

  it('weak at weakBuilderSizePct 0 (owner rule 2026-12-07: only ok buys): refused at any size, ok still buys', async () => {
    world('weak', { weakBuilderSizePct: 0 });
    expect((await sendTx(S.buyReq(A, 1n))).reason).toBe('builder weak: size is 0%, no buy');
    world('ok', { weakBuilderSizePct: 0 });
    expect((await sendTx(S.buyReq(A, FULL))).status).toBe('simulated');
  });

  it('the real config/risk.json buys only ok: none, unknown and weak are refused', async () => {
    const { riskSchema } = await import('../../src/risk.js');
    const { readFileSync } = await import('node:fs');
    const real = riskSchema.parse(JSON.parse(readFileSync(new URL('../../config/risk.json', import.meta.url), 'utf8')));
    expect(real.buyWithoutGithub).toBe(false);
    expect(real.weakBuilderSizePct).toBe(0);
    const over = { buyWithoutGithub: real.buyWithoutGithub, noGithubSizePct: real.noGithubSizePct, weakBuilderSizePct: real.weakBuilderSizePct };
    for (const v of ['none', 'unknown', 'weak', 'red_flag']) {
      world(v, over);
      expect((await sendTx(S.buyReq(A, S.hype(0.01)))).status, v).toBe('refused');
    }
    world('ok', over);
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).status).toBe('simulated');
  });
});

describe('on-chain gate', () => {
  it('refuses a token with no stored signal', async () => {
    world('ok');
    db().prepare('delete from signals').run();
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe('no stored signal for this token');
  });

  it('refuses an on-chain REFUSED or SKIP signal even with builder ok', async () => {
    world('ok', {}, { status: 'refused' });
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe('on-chain status is refused, not pass');
    world('ok', {}, { status: 'skip' });
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe('on-chain status is skip, not pass');
  });

  it('refuses a score under minOnchainScore and allows exactly the minimum', async () => {
    world('ok', {}, { score: 69 });
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).reason).toBe('on-chain score 69 below the minimum 70');
    world('ok', {}, { score: 70 });
    expect((await sendTx(S.buyReq(A, S.hype(0.01)))).status).toBe('simulated');
  });
});
