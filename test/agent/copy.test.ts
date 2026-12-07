/**
 * The copy-trade buy source end to end in dry-run: the real agent loop, the
 * real buy path (src/agent/buy.ts) and the real send function (wrapped in a
 * spy), a fake chain, a fake Montra pool and a fake poster. No network, no
 * keys, nothing sent. A copy candidate must take the SAME path as a signal:
 * the call first, then sendTx with every guard.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAgentCachesForTest, tick } from '../../src/agent/loop.js';
import { recordCopySignal } from '../../src/copy/store.js';
import { db, now } from '../../src/db.js';
import type { CallPayload, PostKind } from '../../src/posting/types.js';
import type { Risk } from '../../src/risk.js';
import { sendTx, type Purpose } from '../../src/sender.js';
import { collapseJournal, type JournalRow } from '../../src/web/plain.js';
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

const A = S.TOKEN_A;
const B = S.TOKEN_B;
const W1 = '0x00000000000000000000000000000000000000a1';
const W2 = '0x00000000000000000000000000000000000000b2';
const E18 = 10n ** 18n;
const COPY_ON = { enabled: true, minWallets: 1, maxAgeSec: 120, maxRunUpPct: 30, sizeUsd: 5, topN: 20 };

const sendCalls = (purpose: Purpose): unknown[] => vi.mocked(sendTx).mock.calls.filter(([r]) => r.purpose === purpose);
const publishCalls = (kind: PostKind): unknown[][] => S.fakePublish.mock.calls.filter(([k]) => k === kind);
const decisions = (token: string): Array<{ stage: string; action: string; reason: string; data_json: string | null }> =>
  db().prepare('select stage, action, reason, data_json from decisions where token = ? order by id').all(token.toLowerCase()) as never;
const steps = (token: string): string[] => decisions(token).map((d) => `${d.stage}:${d.action}`);

function rankWallet(wallet: string, rank: number): void {
  db()
    .prepare(
      `insert into smart_wallets (wallet, rank, score, pnl_hype, win_rate, closed_trips, wins, tokens, x3_entries, trades, stats_json, updated_at)
       values (?, ?, 70, 12.5, 0.7, 10, 7, 12, 3, 80, '{}', ?)`,
    )
    .run(wallet, rank, now());
}

/** A followed wallet's buy `ago` seconds back at 1e-6 HYPE per token (the fake pool's base price before its fee). */
function walletBuy(wallet: string, token: string, ago: number, tokensPerHype = 1_000_000n): void {
  recordCopySignal({
    wallet,
    token,
    txHash: `0x${(wallet.slice(-4) + token.slice(-4) + String(ago)).padStart(64, '0')}`,
    boughtAt: now() - ago,
    quoteWei: E18.toString(),
    tokenAmount: (tokensPerHype * E18).toString(),
    price: null,
  });
}

/** An on-chain pass with builder ok that is NOT a fresh signal any more (so only the copy source can buy it). */
function oldPass(token: string, over: Parameters<typeof S.insertSignal>[1] = {}): void {
  S.insertSignal(token, over);
  db().prepare('update signals set first_pass_at = ?, first_verdict_at = ?, scanned_at = ? where token = ?').run(now() - 7200, now() - 7200, now() - 7200, token.toLowerCase());
}

function setRisk(copy: Partial<typeof COPY_ON> | null, over: Parameters<typeof S.setRisk>[0] = {}): Risk {
  return S.setRisk({ ...over, ...(copy ? { copyTrade: { ...COPY_ON, ...copy } } : {}) });
}

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  resetAgentCachesForTest();
  S.market.add(A);
  S.market.add(B);
  rankWallet(W1, 1);
  rankWallet(W2, 2);
});
afterEach(() => S.cleanupWorld());

describe('copy trading off (the default)', () => {
  it('buys nothing, posts nothing and journals nothing, whatever the top wallets buy', async () => {
    setRisk(null);
    oldPass(A);
    walletBuy(W1, A, 10);
    walletBuy(W2, A, 5);
    const r = await tick();
    expect(r.copy).toEqual({ candidates: 0, evaluated: 0, bought: 0, errors: [] });
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A)).toEqual([]);

    setRisk({ enabled: false });
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A)).toEqual([]);
  });
});

describe('copy trading on', () => {
  it('a fresh top-wallet buy of an on-chain pass: the call goes out first, then the same sendTx trade_buy, sized at copyTrade.sizeUsd', async () => {
    setRisk({});
    oldPass(A);
    walletBuy(W1, A, 30);
    const r = await tick();
    expect(r.buys?.bought).toBe(0); // not a fresh signal: the signal source does not buy it
    expect(r.copy).toMatchObject({ candidates: 1, evaluated: 1, bought: 1, errors: [] });
    expect(S.events.map((e) => `${e.type}:${e.kind ?? e.purpose}`)).toEqual(['publish:call', 'send:trade_buy']);

    const call = publishCalls('call')[0]![2] as CallPayload;
    expect(call).toMatchObject({ token: A, copyWallets: 1, builderVerdict: 'ok', dryRun: true, sizeUsd: 4.95 });

    const send = vi.mocked(sendTx).mock.calls[0]![0];
    expect(send).toMatchObject({ role: 'AGENT', purpose: 'trade_buy', ref: A });
    expect(send.value).toBe((S.capWei(5) * 9_900n) / 10_000n);
    const sends = S.sendsRows();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ purpose: 'trade_buy', status: 'simulated', dry_run: 1 });

    expect(steps(A)).toEqual(['copy:hold', 'onchain:hold', 'builder:hold', 'gate:buy', 'sizing:buy', 'post:buy', 'send:buy']);
    const first = decisions(A)[0]!;
    expect(first.reason).toMatch(/^Copy buy: following 1 top wallet \(0x0000\.\.00a1\); newest buy 30 s ago, price 2\.0% above their entry$/);
    expect(JSON.parse(first.data_json!)).toMatchObject({ wallets: [W1] });
    expect(decisions(A)[4]!.reason).toMatch(/100% of the 5 USD copy size/);

    const pos = db().prepare('select id from positions where token = ?').get(A) as { id: number };
    expect(db().prepare('select * from copy_buys').all()).toEqual([
      { position_id: pos.id, token: A, wallets_json: JSON.stringify([W1]), n_wallets: 1, at: now(), dry_run: 1 },
    ]);

    // The journal on the site says it plainly.
    const rows = db().prepare('select * from decisions where token = ? order by id desc').all(A) as JournalRow[];
    const line = collapseJournal(rows)[0]!;
    expect(line.kind).toBe('bought');
    expect(line.text).toMatch(/^Copy buy, following 1 top wallet: test buy, nothing sent: /);

    // One buy per token: the next loop does nothing more.
    walletBuy(W2, A, 1);
    S.advanceClock(40);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(1);
  });

  it('minWallets 2: one wallet is not enough, two distinct wallets are', async () => {
    setRisk({ minWallets: 2 });
    oldPass(A);
    walletBuy(W1, A, 30);
    let r = await tick();
    expect(r.copy?.candidates).toBe(0);
    expect(sendCalls('trade_buy')).toHaveLength(0);
    walletBuy(W2, A, 5);
    r = await tick();
    expect(r.copy?.bought).toBe(1);
    expect((publishCalls('call')[0]![2] as CallPayload).copyWallets).toBe(2);
  });

  it('a buy older than maxAgeSec, or by a wallet outside the top list, is not followed', async () => {
    setRisk({ topN: 1 });
    oldPass(A);
    oldPass(B);
    walletBuy(W1, A, 121);
    walletBuy(W2, B, 5); // rank 2, outside topN 1
    const r = await tick();
    expect(r.copy?.candidates).toBe(0);
    expect(sendCalls('trade_buy')).toHaveLength(0);
  });

  it('never copies a builder red flag or a token without a stored on-chain pass', async () => {
    setRisk({});
    oldPass(A, { verdict: 'red_flag' });
    oldPass(B, { status: 'refused' });
    walletBuy(W1, A, 10);
    walletBuy(W1, B, 10);
    await tick();
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A).map((d) => d.reason)).toEqual(['Copy skip: builder red flag: never copied']);
    expect(decisions(B).map((d) => d.reason)).toEqual(['Copy skip: on-chain refused: only on-chain passes are copied']);
  });

  it('the price ran more than maxRunUpPct above the wallet entry: no copy', async () => {
    setRisk({ maxRunUpPct: 30 });
    oldPass(A);
    S.market.setPriceMultiple(A, 1.5);
    walletBuy(W1, A, 10);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A)[0]!.reason).toMatch(/^Copy skip: price is 53\.1% above the top wallets' entry \(limit 30%\)$/);
  });

  it('the same builder gate as a signal: a weak builder at weakBuilderSizePct 0 is not bought', async () => {
    setRisk({}, { weakBuilderSizePct: 0 });
    oldPass(A, { verdict: 'weak' });
    walletBuy(W1, A, 10);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(steps(A)).toEqual(['copy:hold', 'onchain:hold', 'builder:hold', 'gate:skip']);
  });

  it('the same risk limits: max open positions refuses before any call, and sendTx is never asked', async () => {
    setRisk({}, { maxOpenPositions: 1 });
    S.insertPosition({ token: B, costWei: S.hype(0.2), tokens: 1000n });
    oldPass(A);
    walletBuy(W1, A, 10);
    await tick();
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    const last = decisions(A).at(-1)!;
    expect(last).toMatchObject({ stage: 'risk', action: 'refused', reason: 'max open positions (1) reached' });
  });

  it('copyTrade.sizeUsd never goes above maxTradeUsd', async () => {
    setRisk({ sizeUsd: 50 }, { maxTradeUsd: 10 });
    oldPass(A);
    walletBuy(W1, A, 10);
    await tick();
    expect(vi.mocked(sendTx).mock.calls[0]![0].value).toBe((S.capWei(10) * 9_900n) / 10_000n);
  });
});
