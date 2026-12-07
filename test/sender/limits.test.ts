/**
 * Every risk limit in config/risk.json, proven by trying to break it: each
 * case sends a transaction that violates one limit and expects sendTx() to
 * REFUSE it (with a positive control next to it that passes). Dry-run only,
 * chain and Montra reads faked, no network, no keys.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { db, now } from '../../src/db.js';
import { sendTx } from '../../src/sender.js';
import { isKilled, setPaused } from '../../src/state.js';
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
const CAP = S.capWei(10); // 10 USD at 25 USD/HYPE = 0.4 HYPE

/** A passing world: 4 HYPE paper capital, a fresh PASS + ok signal for A, its call posted. */
function okWorld(over: Parameters<typeof S.resetWorld>[0] = {}): void {
  S.resetWorld(over);
  S.market.add(A);
  S.insertCapital(S.hype(4));
  S.insertSignal(A);
  S.insertCallPost(A);
}

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  okWorld();
});
afterEach(() => S.cleanupWorld());

describe('positive control', () => {
  it('a buy inside every limit is simulated (dry-run), with the price source logged in the ledger', async () => {
    const out = await sendTx(S.buyReq(A, CAP));
    expect(out).toMatchObject({ ok: true, status: 'simulated', dryRun: true });
    expect(out.usd).toMatchObject({ usd: 25, source: 'test fixed price' });
    const row = S.sendsRows().at(-1)!;
    expect(row).toMatchObject({ purpose: 'trade_buy', status: 'simulated', dry_run: 1, usd_source: 'test fixed price' });
  });
});

describe('max per trade (maxTradeUsd in HYPE at the logged price)', () => {
  it('refuses 1 wei above the 10 USD cap and allows exactly the cap', async () => {
    const over = await sendTx(S.buyReq(A, CAP + 1n));
    expect(over).toMatchObject({ ok: false, status: 'refused' });
    expect(over.reason).toMatch(/above the cap .* \(10 USD at 25 from test fixed price\)/);
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
  });

  it('refuses a clearly oversized buy (1 HYPE = 25 USD)', async () => {
    const out = await sendTx(S.buyReq(A, S.hype(1)));
    expect(out.status).toBe('refused');
    expect(out.reason).toMatch(/above the cap/);
  });

  it('follows the price: at 50 USD/HYPE the same 0.4 HYPE is 20 USD and is refused', async () => {
    S.setPrice(50);
    expect((await sendTx(S.buyReq(A, CAP))).reason).toMatch(/above the cap/);
    expect((await sendTx(S.buyReq(A, S.capWei(10, 50)))).status).toBe('simulated');
  });

  it('refuses when the HYPE/USD price is unknown (USD limits cannot be applied)', async () => {
    S.setPrice(null);
    const out = await sendTx(S.buyReq(A, S.hype(0.1)));
    expect(out.reason).toMatch(/price unknown/);
  });
});

describe('max open positions', () => {
  it('refuses a buy when 3 positions are open, allows it with 2', async () => {
    for (const t of [S.TOKEN_B, S.TOKEN_C]) {
      S.market.add(t);
      S.insertPosition({ token: t, costWei: S.hype(0.4), tokens: S.market.quote(t, true, S.hype(0.4)) });
    }
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');

    S.market.add(S.TOKEN_D);
    S.insertPosition({ token: S.TOKEN_D, costWei: S.hype(0.4), tokens: S.market.quote(S.TOKEN_D, true, S.hype(0.4)) });
    const out = await sendTx(S.buyReq(A, CAP));
    expect(out.status).toBe('refused');
    expect(out.reason).toBe('max open positions (3) reached');
  });

  it('closed positions and live positions do not count against the dry-run limit', async () => {
    for (const t of [S.TOKEN_B, S.TOKEN_C, S.TOKEN_D]) {
      S.insertPosition({ token: t, costWei: S.hype(0.4), tokens: 1n, status: 'closed', proceedsWei: S.hype(0.4) });
      S.insertPosition({ token: t, costWei: S.hype(0.4), tokens: 1n, dryRun: 0 });
    }
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
  });
});

describe('max trades per day', () => {
  it('refuses the 11th buy of the day', async () => {
    for (let i = 0; i < 10; i++) S.insertSendRow({ purpose: 'trade_buy', status: 'simulated' });
    const out = await sendTx(S.buyReq(A, CAP));
    expect(out.status).toBe('refused');
    expect(out.reason).toBe('max trades per day (10) reached');
  });

  it('counts only today (Tunis day) and only buys that went through', async () => {
    for (let i = 0; i < 9; i++) S.insertSendRow({ purpose: 'trade_buy', status: 'simulated' });
    for (let i = 0; i < 5; i++) S.insertSendRow({ purpose: 'trade_buy', status: 'simulated', at: now() - 86_400 });
    for (let i = 0; i < 5; i++) S.insertSendRow({ purpose: 'trade_buy', status: 'refused' });
    for (let i = 0; i < 5; i++) S.insertSendRow({ purpose: 'trade_sell', status: 'simulated' });
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
    // That buy was the 10th today: the next one is refused.
    expect((await sendTx(S.buyReq(A, CAP))).reason).toBe('max trades per day (10) reached');
  });
});

describe('daily loss stop', () => {
  function closedToday(costHype: number, proceedsHype: number, at = now()): void {
    const id = S.insertPosition({
      token: S.TOKEN_B,
      costWei: S.hype(costHype),
      tokens: 1000n,
      status: 'closed',
      proceedsWei: S.hype(proceedsHype),
      closedAt: at,
    });
    S.insertTradeRow({ token: S.TOKEN_B, side: 'buy', amountIn: S.hype(costHype), amountOut: 1000n, positionId: id, at });
    S.insertTradeRow({ token: S.TOKEN_B, side: 'sell', amountIn: 1000n, amountOut: S.hype(proceedsHype), positionId: id, at });
  }

  it('refuses new buys after -12.50 USD realized today (limit -10 USD)', async () => {
    closedToday(1, 0.5);
    const out = await sendTx(S.buyReq(A, CAP));
    expect(out.status).toBe('refused');
    expect(out.reason).toBe('daily loss stop: realized -12.50 USD today (limit -10)');
  });

  it('allows a buy at -7.50 USD today, and a loss from yesterday does not count', async () => {
    closedToday(1, 0.7);
    closedToday(1, 0.1, now() - 86_400);
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
  });

  it('counts only realized PnL: an open position deep under water does not trigger it', async () => {
    S.market.add(S.TOKEN_B);
    S.market.setPriceMultiple(S.TOKEN_B, 0.5);
    S.insertTradeRow({ token: S.TOKEN_B, side: 'buy', amountIn: S.hype(1), amountOut: S.hype(1_000_000) });
    S.insertPosition({ token: S.TOKEN_B, costWei: S.hype(1), tokens: S.hype(1_000_000) });
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
  });
});

describe('total drawdown stop', () => {
  it('trips KILL at -50% of capital and refuses; after that even a sell is refused', async () => {
    // 4 HYPE capital, 3 HYPE spent on B, B now worth about 0.29 HYPE: equity 1.29 HYPE = -67.6%.
    S.market.add(S.TOKEN_B, { rateE6: S.BASE_RATE_E6 * 10n });
    S.insertTradeRow({ token: S.TOKEN_B, side: 'buy', amountIn: S.hype(3), amountOut: S.hype(3_000_000) });
    S.insertPosition({ token: S.TOKEN_B, costWei: S.hype(3), tokens: S.hype(3_000_000) });
    expect(isKilled()).toBe(false);

    const out = await sendTx(S.buyReq(A, CAP));
    expect(out.status).toBe('refused');
    expect(out.reason).toMatch(/^drawdown stop: -67\.\d%, KILL tripped$/);
    expect(existsSync(config.killFile)).toBe(true);

    const sell = await sendTx(S.sellReq(S.TOKEN_B, S.hype(1_000_000)));
    expect(sell.reason).toBe('KILL file present: no transaction may be sent');
  });

  it('does not trip at -40%', async () => {
    // 1.6 HYPE spent, the position now quotes at almost nothing: equity about 2.4 HYPE = -40%.
    S.market.add(S.TOKEN_B, { rateE6: S.BASE_RATE_E6 * 1_000_000n });
    S.insertTradeRow({ token: S.TOKEN_B, side: 'buy', amountIn: S.hype(1.6), amountOut: S.hype(1_000) });
    S.insertPosition({ token: S.TOKEN_B, costWei: S.hype(1.6), tokens: S.hype(1_000) });
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
    expect(isKilled()).toBe(false);
  });

  it('refuses (fail closed) when equity is unknown because an open position cannot be quoted', async () => {
    S.market.add(S.TOKEN_B, { failSell: 'UnexpectedRevert' });
    S.insertPosition({ token: S.TOKEN_B, costWei: S.hype(0.4), tokens: S.hype(1) });
    const out = await sendTx(S.buyReq(A, CAP));
    expect(out.reason).toMatch(/^equity unknown \(position \d+/);
    expect(isKilled()).toBe(false);
  });

  it('refuses when no capital is recorded', async () => {
    db().prepare('delete from capital_events').run();
    expect((await sendTx(S.buyReq(A, CAP))).reason).toBe('no capital recorded in capital_events');
  });
});

describe('minimum gas reserve (protects the ability to exit: only calls that spend HYPE must keep it)', () => {
  it('(1) refuses a buy that would leave less than 0.1 HYPE (paper wallet 0.45 HYPE, buy 0.4)', async () => {
    db().prepare('delete from capital_events').run();
    S.insertCapital(S.hype(0.45));
    const out = await sendTx(S.buyReq(A, CAP));
    expect(out.status).toBe('refused');
    expect(out.reason).toMatch(/minus value and gas would fall under the 0\.1 HYPE reserve/);
  });

  it('allows the same buy with 0.51 HYPE (0.1098 left after value and gas)', async () => {
    db().prepare('delete from capital_events').run();
    S.insertCapital(S.hype(0.51));
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
  });

  it('(2) allows a sell and its approval with the balance under the reserve but enough for the gas', async () => {
    db().prepare('delete from capital_events').run();
    S.insertCapital(S.hype(0.05)); // under the 0.1 reserve, far above 0.0002 HYPE of gas
    S.market.add(S.TOKEN_B);
    for (const req of [S.approveReq(S.TOKEN_B), S.sellReq(S.TOKEN_B, S.hype(1000))]) {
      const out = await sendTx(req);
      expect(out.status).toBe('simulated');
      expect(out.note ?? '').not.toMatch(/reserve|cannot pay the gas/);
    }
  });

  it('a buy is refused at the reserve even when it could pay its gas', async () => {
    db().prepare('delete from capital_events').run();
    S.insertCapital(S.hype(0.15));
    expect((await sendTx(S.buyReq(A, S.hype(0.1)))).reason).toMatch(/under the 0\.1 HYPE reserve/);
  });

  it('dry-run only notes a sell whose gas the paper wallet could not pay (live refuses it: test/sender/live-guard.test.ts)', async () => {
    db().prepare('delete from capital_events').run();
    S.market.add(S.TOKEN_B);
    const out = await sendTx(S.sellReq(S.TOKEN_B, S.hype(1000)));
    expect(out.status).toBe('simulated');
    expect(out.note).toMatch(/live would refuse: balance 0 HYPE cannot pay the gas/);
  });
});

describe('slippage cap (minAmountOut from a fresh quoteExactIn)', () => {
  const quoted = (): bigint => S.market.quote(A, true, CAP);

  it('refuses a buy whose minAmountOut allows 2% slippage (cap 1.5%)', async () => {
    const out = await sendTx(S.buyReq(A, CAP, { min: (quoted() * 98n) / 100n }));
    expect(out.reason).toBe('minAmountOut is looser than the 1.5% slippage cap');
  });

  it('refuses a minAmountOut above the fresh quote (the swap would revert)', async () => {
    expect((await sendTx(S.buyReq(A, CAP, { min: quoted() + 1n }))).reason).toMatch(/above the fresh quote/);
  });

  it('allows exactly the 1.5% floor', async () => {
    expect((await sendTx(S.buyReq(A, CAP, { min: (quoted() * 9_850n) / 10_000n }))).status).toBe('simulated');
  });

  it('applies to sells', async () => {
    S.market.add(S.TOKEN_B);
    const q = S.market.quote(S.TOKEN_B, false, S.hype(1000));
    expect((await sendTx(S.sellReq(S.TOKEN_B, S.hype(1000), { min: (q * 97n) / 100n }))).reason).toMatch(/slippage cap/);
    expect((await sendTx(S.sellReq(S.TOKEN_B, S.hype(1000)))).status).toBe('simulated');
  });

  it('refuses when the fresh quote fails', async () => {
    S.market.get(A).failBuy = 'UnexpectedRevert(PartialFillRejected)';
    expect((await sendTx(S.buyReq(A, CAP, { min: 1n }))).reason).toMatch(/^fresh quote failed/);
  });
});

describe('the call is posted before the buy', () => {
  it('refuses a buy with no call post', async () => {
    db().prepare('delete from posts').run();
    const out = await sendTx(S.buyReq(A, CAP));
    expect(out.reason).toBe('no call post recorded yet: the call goes out first');
  });

  it('refuses when the only call is older than callMaxAgeSec or for another token', async () => {
    db().prepare('delete from posts').run();
    S.insertCallPost(A, now() - 601);
    S.insertCallPost(S.TOKEN_B);
    expect((await sendTx(S.buyReq(A, CAP))).reason).toMatch(/no call post/);
  });
});

describe('PAUSED (soft stop)', () => {
  it('blocks buys but not sells or the approval a sell needs', async () => {
    setPaused(true, 'test');
    S.market.add(S.TOKEN_B);
    const buy = await sendTx(S.buyReq(A, CAP));
    expect(buy.reason).toBe('PAUSED: no new buys, buybacks, settlements or launches');
    expect((await sendTx(S.approveReq(S.TOKEN_B))).status).toBe('simulated');
    expect((await sendTx(S.sellReq(S.TOKEN_B, S.hype(1000)))).status).toBe('simulated');
    setPaused(false, 'test');
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
  });
});

describe('KILL (hard stop)', () => {
  it('blocks everything: buys, sells, approvals and the self test', async () => {
    writeFileSync(config.killFile, 'test\n');
    S.market.add(S.TOKEN_B);
    const outs = [
      await sendTx(S.buyReq(A, CAP)),
      await sendTx(S.sellReq(S.TOKEN_B, S.hype(1000))),
      await sendTx(S.approveReq(S.TOKEN_B)),
      await sendTx(S.selfTestReq()),
    ];
    for (const o of outs) expect(o).toMatchObject({ ok: false, status: 'refused', reason: 'KILL file present: no transaction may be sent' });
    expect(S.sendsRows().every((r) => r.status === 'refused')).toBe(true);
    // Nothing was even quoted or simulated.
    expect(S.fakeCore.quoteExactIn).not.toHaveBeenCalled();
    expect(S.fakePublicClient.call).not.toHaveBeenCalled();
  });

  it('a KILL file created while running takes effect on the next send', async () => {
    expect((await sendTx(S.buyReq(A, CAP))).status).toBe('simulated');
    writeFileSync(config.killFile, 'test\n');
    expect((await sendTx(S.sellReq(A, 1000n))).status).toBe('refused');
  });
});
