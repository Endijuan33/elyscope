/**
 * The agent loop end to end in dry-run: the real send function (wrapped in a
 * spy), the real journal and paper ledger, a fake chain, a fake Montra layer
 * and a fake poster. No network, no keys, nothing sent.
 */
import { writeFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentStatus, HEARTBEAT_KEY, resetAgentCachesForTest, tick, writeHeartbeat } from '../../src/agent/loop.js';
import { config } from '../../src/config.js';
import { db, kvGet, now } from '../../src/db.js';
import { paperBalanceWei, realizedPnlWeiSince } from '../../src/ledger.js';
import type { ExitPayload, PostKind } from '../../src/posting/types.js';
import { sendTx, type Purpose } from '../../src/sender.js';
import { isKilled, setPaused } from '../../src/state.js';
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
const SIZE_FULL = (S.capWei(10) * 9_900n) / 10_000n; // 10 USD at 25, 1% under the cap

interface DecisionRow {
  token: string | null;
  stage: string;
  action: string;
  reason: string;
  onchain_score: number | null;
  builder_score: number | null;
  builder_verdict: string | null;
  github_url: string | null;
  size_wei: string | null;
  data_json: string | null;
}
const decisions = (token: string | null): DecisionRow[] =>
  (token === null
    ? db().prepare('select * from decisions where token is null order by id').all()
    : db().prepare('select * from decisions where token = ? order by id').all(token.toLowerCase())) as DecisionRow[];
const trades = (): Array<Record<string, string | number | null>> => db().prepare('select * from trades order by id').all() as never;
const positions = (): Array<Record<string, string | number | null>> => db().prepare('select * from positions order by id').all() as never;
const sendCalls = (purpose: Purpose): unknown[] => vi.mocked(sendTx).mock.calls.filter(([r]) => r.purpose === purpose);
const publishCalls = (kind: PostKind): unknown[][] => S.fakePublish.mock.calls.filter(([k]) => k === kind);
const steps = (token: string): string[] => decisions(token).map((d) => `${d.stage}:${d.action}`);

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld();
  resetAgentCachesForTest();
  S.market.add(A);
});
afterEach(() => S.cleanupWorld());

describe('paper capital', () => {
  it('records the dry-run start capital once: 100 USD at the current price, with the price source', async () => {
    await tick();
    await tick();
    const rows = db().prepare('select * from capital_events').all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'start', dry_run: 1, amount_wei: S.hype(4).toString(), usd_per_hype: 25, tx_hash: null });
    expect(rows[0]!.note).toBe('paper start capital: 100 USD at 25 USD/HYPE from test fixed price');
  });

  it('waits for a price instead of inventing one', async () => {
    S.setPrice(null);
    await tick();
    expect(db().prepare('select count(*) n from capital_events').get()).toEqual({ n: 0 });
    S.setPrice(25);
    await tick();
    expect(db().prepare('select count(*) n from capital_events').get()).toEqual({ n: 1 });
  });
});

describe('the buy decision', () => {
  it('PASS + builder ok: the call is posted first, then the simulated buy, and every step is journaled', async () => {
    S.insertSignal(A);
    const r = await tick();
    expect(r).toMatchObject({ state: 'ok', dryRun: true, buys: { bought: 1 } });
    expect(S.events.map((e) => `${e.type}:${e.kind ?? e.purpose}`)).toEqual(['publish:call', 'send:trade_buy']);

    const call = publishCalls('call')[0]!;
    expect(call[1]).toBe(A);
    expect(call[2]).toMatchObject({ token: A, symbol: 'TST', builderVerdict: 'ok', builderScore: 72, onchainScore: 82, dryRun: true, sizeUsd: 9.9 });

    const t = trades()[0]!;
    expect(t).toMatchObject({ side: 'buy', status: 'simulated', dry_run: 1, amount_in: SIZE_FULL.toString(), usd_per_hype: 25, usd_source: 'test fixed price', tx_hash: null });
    expect(BigInt(t.amount_out as string)).toBe(S.market.quote(A, true, SIZE_FULL));
    expect(BigInt(t.min_out as string)).toBe((BigInt(t.quoted_out as string) * 9_850n) / 10_000n);

    const p = positions()[0]!;
    expect(p).toMatchObject({ status: 'open', dry_run: 1, cost_wei: SIZE_FULL.toString(), tokens_bought: t.amount_out, tokens_left: t.amount_out, builder_verdict: 'ok' });
    expect(p.call_post_id).toBe((db().prepare(`select id from posts where kind = 'call'`).get() as { id: number }).id);

    expect(steps(A)).toEqual(['onchain:hold', 'builder:hold', 'gate:buy', 'sizing:buy', 'post:buy', 'send:buy']);
    const d = decisions(A);
    expect(d.every((x) => x.onchain_score === 82 && x.builder_verdict === 'ok' && x.github_url === 'https://github.com/example/project')).toBe(true);
    expect(d[3]!.reason).toMatch(/price 25 USD\/HYPE from test fixed price/);
    expect(JSON.parse(d[3]!.data_json!)).toMatchObject({ priceSource: 'test fixed price', balanceFrom: 'paper ledger', cappedBy: 'limit' });
    expect(JSON.parse(d[5]!.data_json!)).toMatchObject({ to: S.ROUTER, valueWei: SIZE_FULL.toString(), status: 'simulated' });

    expect(paperBalanceWei('AGENT')).toBe(S.hype(4) - SIZE_FULL);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(1);
  });

  it('never buys before the builder check is stored, and journals the wait once', async () => {
    S.insertSignal(A, { verdict: null });
    await tick();
    S.advanceClock(40);
    await tick();
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(steps(A)).toEqual(['onchain:hold', 'builder:hold']);
    expect(decisions(A)[1]!.reason).toBe('waiting for the builder check: never buy before it is stored');

    S.insertSignal(A, { verdict: 'ok' });
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(1);
  });

  it('red_flag never buys, even with buyWithoutGithub on at 100%', async () => {
    S.setRisk({ buyWithoutGithub: true, noGithubSizePct: 100, weakBuilderSizePct: 100 });
    S.insertSignal(A, { verdict: 'red_flag' });
    await tick();
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'gate', action: 'skip', builder_verdict: 'red_flag', reason: 'builder red_flag: never buy' });
  });

  it('no GitHub skips by default; buyWithoutGithub is not enough for the real-builder gate; with that gate off it only shrinks the size to 50%', async () => {
    S.insertSignal(A, { verdict: 'none', githubUrl: null });
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'gate', action: 'skip', builder_verdict: 'none' });

    S.setRisk({ buyWithoutGithub: true });
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'gate', action: 'skip', reason: 'Not bought: repo does not name the project' });

    S.setRisk({ buyWithoutGithub: true, builders: S.RELAXED_BUILDERS });
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(1);
    expect(trades()[0]!.amount_in).toBe(((S.capWei(5) * 9_900n) / 10_000n).toString());
    const gate = decisions(A).filter((d) => d.stage === 'gate').at(-1)!;
    expect(gate.action).toBe('buy');
    expect(JSON.parse(gate.data_json!)).toMatchObject({ verdict: 'none', sizePct: 50, cut: true });
  });

  it('weak: not bought by default (no strong match stored); 75% only with the real-builder gate off', async () => {
    S.insertSignal(A, { verdict: 'weak' });
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'gate', action: 'skip', reason: 'Not bought: repo does not name the project' });
    S.setRisk({ builders: S.RELAXED_BUILDERS });
    await tick();
    expect(trades()[0]!.amount_in).toBe(((S.capWei(7.5) * 9_900n) / 10_000n).toString());
  });

  it('a builder flagged on the Builders List is never bought; the journal says why in plain words', async () => {
    S.insertSignal(A);
    db()
      .prepare(
        `insert into builders_list (token, github_url, listed_at, status, status_reason, status_at, next_check_at, updated_at)
         values (?, 'https://github.com/example/project', 1, 'flagged', 'dev wallet sold 62% of its tokens', 1, 1, 1)`,
      )
      .run(A.toLowerCase());
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(decisions(A).at(-1)).toMatchObject({
      stage: 'gate',
      action: 'skip',
      reason: 'Not bought: builder flagged on the Builders List (dev wallet sold 62% of its tokens)',
    });
  });

  it('an open position whose builder gets removed is not sold for it (never at a loss)', async () => {
    S.setRisk({ exits: { neverSellAtLoss: true, stopLossPct: null, trailingStopPct: null, liquidityBreakPct: null, timeStopHours: null } });
    S.insertSignal(A);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(1);
    db()
      .prepare(
        `insert into builders_list (token, github_url, listed_at, status, status_reason, status_at, next_check_at, updated_at)
         values (?, 'https://github.com/example/project', 1, 'removed', 'dev wallet sold 93% of its tokens', 1, 1, 1)`,
      )
      .run(A.toLowerCase());
    S.market.setPriceMultiple(A, 0.5);
    S.advanceClock(60);
    await tick();
    S.advanceClock(60);
    await tick();
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(positions()[0]).toMatchObject({ status: 'open' });
  });

  it('an on-chain REFUSED signal is not a candidate: no builder stage, no pool read, no buy', async () => {
    S.insertSignal(A, { status: 'refused', verdict: null });
    await tick();
    expect(steps(A)).toEqual([]);
    expect(S.fakePool.getPoolInfo).not.toHaveBeenCalled();
    expect(sendCalls('trade_buy')).toHaveLength(0);
  });

  it('a pass signal is evaluated even when many newer non-pass signals exist (no starvation)', async () => {
    S.insertSignal(A, { verdict: 'ok', scannedAt: now() - 120 });
    for (let i = 0; i < 80; i++) {
      S.insertSignal(`0x${(0xb000 + i).toString(16).padStart(40, '0')}`, { status: 'skip', verdict: null });
    }
    await tick();
    expect(steps(A).length).toBeGreaterThan(0);
  });

  it('pool facts are re-read: an open anti-snipe window means skip for now, then buy once it closes', async () => {
    S.market.get(A).antiSnipe = true;
    S.insertSignal(A);
    await tick();
    expect(decisions(A).at(-1)!.reason).toMatch(/^anti-snipe window open until .*: retry later$/);
    S.market.get(A).antiSnipe = false;
    S.advanceClock(31);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(1);
  });

  it('a stale signal re-runs the sell quote at the intended size and refuses when it fails', async () => {
    S.insertSignal(A, { scannedAt: now() - 600 });
    S.market.get(A).failSell = 'UnexpectedRevert(PartialFillRejected)';
    await tick();
    expect(S.fakePublish).not.toHaveBeenCalled();
    const last = decisions(A).at(-1)!;
    expect(last).toMatchObject({ stage: 'onchain', action: 'skip' });
    expect(last.reason).toMatch(/^scan 600 s old, re-check failed: sell quote failed at the intended size/);
    expect(S.fakePool.quoteSell).toHaveBeenCalledWith(expect.anything(), S.market.quote(A, true, S.capWei(10)));
  });

  it('a stale signal whose sell quote still works is bought', async () => {
    S.insertSignal(A, { scannedAt: now() - 600 });
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(1);
    expect(decisions(A)[0]!.reason).toMatch(/re-checked: sell quote ok at the intended size/);
  });

  it('a fresh signal is not re-quoted for the sell (the scan just did it)', async () => {
    S.insertSignal(A);
    await tick();
    expect(S.fakePool.quoteSell).not.toHaveBeenCalled();
  });
});

describe('risk limits before the call', () => {
  it('max open positions: refused before anything is posted', async () => {
    for (const t of [B, S.TOKEN_C, S.TOKEN_D]) {
      S.market.add(t);
      S.insertPosition({ token: t, costWei: S.hype(0.4), tokens: S.market.quote(t, true, S.hype(0.4)) });
    }
    S.insertSignal(A);
    await tick();
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'risk', action: 'refused', reason: 'max open positions (3) reached' });
  });

  it('a call the poster refuses means no buy', async () => {
    S.posting.refuse.set('call', 'rate limited');
    S.insertSignal(A);
    await tick();
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'post', action: 'refused', reason: 'call not posted (rate limited): no buy without the call' });
  });

  it('a refusal by the send function is journaled at the risk stage with its own reason', async () => {
    S.insertSignal(A);
    S.fakePool.quoteBuy.mockImplementationOnce(async (_info, hypeIn) => ({ ok: true, amountOut: (S.market.quote(A, true, hypeIn) * 97n) / 100n }));
    await tick();
    expect(publishCalls('call')).toHaveLength(1);
    expect(sendCalls('trade_buy')).toHaveLength(1);
    expect(positions()).toHaveLength(0);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'risk', action: 'refused', reason: 'minAmountOut is looser than the 1.5% slippage cap' });
    // Next loop: the call already went out, it is reused, and the buy goes through.
    S.advanceClock(31);
    await tick();
    expect(publishCalls('call')).toHaveLength(1);
    expect(positions()).toHaveLength(1);
  });

  it('drawdown stop: the loop trips KILL at -50% of capital, alerts, and buys nothing', async () => {
    S.setRisk({ exits: { stopLossPct: -99 } });
    await tick();
    S.market.add(B, { rateE6: S.BASE_RATE_E6 * 10n });
    S.insertTradeRow({ token: B, side: 'buy', amountIn: S.hype(3), amountOut: S.hype(3_000_000) });
    S.insertPosition({ token: B, costWei: S.hype(3), tokens: S.hype(3_000_000) });
    S.insertSignal(A);
    const r = await tick();
    expect(r.state).toBe('killed');
    expect(isKilled()).toBe(true);
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(publishCalls('alert')).toHaveLength(1);
    expect(decisions(null).at(-1)!.reason).toMatch(/^drawdown stop: -67\.\d%, KILL tripped$/);
  });
});

describe('exits', () => {
  async function buyA(): Promise<bigint> {
    S.insertSignal(A);
    await tick();
    return BigInt(positions()[0]!.tokens_bought as string);
  }

  it('take profit: 50% at 2x, the rest on the trail; PnL realized only on close; the paper ledger stays exact', async () => {
    const bought = await buyA();
    S.market.setPriceMultiple(A, 2.2);
    S.advanceClock(60);
    await tick();
    let p = positions()[0]!;
    expect(p.status).toBe('open');
    expect(BigInt(p.tokens_left as string)).toBe(bought - bought / 2n);
    expect(JSON.parse(p.tp_done as string)).toEqual([2]);
    expect(realizedPnlWeiSince(0, true)).toBe(0n);
    const first = publishCalls('exit')[0]![2] as ExitPayload;
    expect(first).toMatchObject({ reason: 'take profit 2x (50%)', pnlHype: null, pnlPct: null, dryRun: true });

    S.market.setPriceMultiple(A, 1.6);
    S.advanceClock(60);
    await tick();
    p = positions()[0]!;
    expect(p).toMatchObject({ status: 'closed', exit_reason: 'trailing stop', tokens_left: '0' });
    const exits = publishCalls('exit');
    expect(exits).toHaveLength(2);
    expect(exits[0]![1]).not.toBe(exits[1]![1]);

    const sells = trades().filter((t) => t.side === 'sell');
    expect(sells).toHaveLength(2);
    const proceeds = sells.reduce((a, t) => a + BigInt(t.amount_out as string), 0n);
    expect(BigInt(p.proceeds_wei as string)).toBe(proceeds);
    const pnl = proceeds - SIZE_FULL;
    expect(pnl > 0n).toBe(true);
    expect(realizedPnlWeiSince(0, true)).toBe(pnl);
    expect(paperBalanceWei('AGENT')).toBe(S.hype(4) + pnl);
    expect((exits[1]![2] as ExitPayload).pnlHype).not.toBeNull();
    // Each sale was preceded by an approval (the paper wallet's on-chain allowance stays 0).
    expect(S.events.filter((e) => e.type === 'send').map((e) => e.purpose)).toEqual(['trade_buy', 'approve', 'trade_sell', 'approve', 'trade_sell']);
  });

  it('stop loss at -35%: approve, sell, exit post, realized loss', async () => {
    await buyA();
    S.market.setPriceMultiple(A, 0.6);
    await tick();
    const p = positions()[0]!;
    expect(p).toMatchObject({ status: 'closed', exit_reason: 'stop loss -35%' });
    expect(realizedPnlWeiSince(0, true) < 0n).toBe(true);
    const post = publishCalls('exit')[0]![2] as ExitPayload;
    expect(post.reason).toBe('stop loss -35%');
    expect(post.pnlPct).toBeLessThan(-35);
    expect(decisions(A).at(-1)).toMatchObject({ stage: 'exit', action: 'sell' });
  });

  it('neverSellAtLoss: the stop loss fires, but nothing is sold under the entry price', async () => {
    S.setRisk({ exits: { neverSellAtLoss: true } });
    await buyA();
    S.market.setPriceMultiple(A, 0.6);
    await tick();
    expect(positions()[0]!.status).toBe('open');
    expect(publishCalls('exit')).toHaveLength(0);
    expect(decisions(A).some((d) => d.stage === 'exit' && d.action === 'sell')).toBe(false);
    // Above entry the same position can still be sold (here by the time stop).
    S.market.setPriceMultiple(A, 1.2);
    S.advanceClock(48 * 3600);
    await tick();
    expect(positions()[0]).toMatchObject({ status: 'closed', exit_reason: 'time stop 48h' });
  });

  it('liquidity break: a fall of more than 30% in the sell quote between two loops sells everything', async () => {
    await buyA();
    S.market.setPriceMultiple(A, 1.5);
    S.advanceClock(10);
    await tick();
    expect(positions()[0]!.status).toBe('open');
    S.market.setPriceMultiple(A, 1.0);
    S.advanceClock(10);
    await tick();
    expect(positions()[0]).toMatchObject({ status: 'closed', exit_reason: 'liquidity break' });
  });

  it('time stop: everything is sold after 48 h', async () => {
    await buyA();
    S.advanceClock(48 * 3600);
    await tick();
    expect(positions()[0]).toMatchObject({ status: 'closed', exit_reason: 'time stop 48h' });
  });

  it('no approval when the allowance already covers the sale', async () => {
    await buyA();
    S.fakePool.tokenAllowance.mockResolvedValue(10n ** 40n);
    S.market.setPriceMultiple(A, 0.5);
    await tick();
    expect(sendCalls('approve')).toHaveLength(0);
    expect(sendCalls('trade_sell')).toHaveLength(1);
    S.fakePool.tokenAllowance.mockResolvedValue(0n);
  });

  it('an RPC failure on the sell quote: hold, journaled once, nothing recorded as 0; the time stop still sells once quotes return', async () => {
    await buyA();
    S.market.get(A).rpcDown = 'fetch failed';
    S.market.setPriceMultiple(A, 0.4); // would be a stop loss, but the price is unknown
    await tick();
    S.advanceClock(10);
    await tick();
    expect(sendCalls('trade_sell')).toHaveLength(0);
    const holds = decisions(A).filter((d) => d.stage === 'exit');
    expect(holds).toHaveLength(1);
    expect(holds[0]!.reason).toBe('sell quote unknown (fetch failed): holding, no exit decision from an unknown value');
    expect(positions()[0]).toMatchObject({ status: 'open', peak_value_wei: null });

    // 48 h later the time stop decides even without a price, but the sale needs a fresh quote first.
    S.advanceClock(48 * 3600);
    await tick();
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(decisions(A).at(-1)!.reason).toMatch(/^time stop 48h: sell quote unknown \(fetch failed\): retry next loop$/);
    S.market.get(A).rpcDown = null;
    S.market.setPriceMultiple(A, 1); // back near entry: no stop loss, only the time stop is due
    S.advanceClock(10);
    await tick();
    expect(positions()[0]).toMatchObject({ status: 'closed', exit_reason: 'time stop 48h' });
  });

  it('a pool refusal on a held position is a liquidity break: it sells what the pool absorbs and finishes in later loops', async () => {
    const bought = await buyA();
    S.market.get(A).maxSellTokens = bought / 3n;
    await tick();
    let p = positions()[0]!;
    expect(p.status).toBe('open');
    expect(BigInt(p.tokens_left as string)).toBe(bought - bought / 4n); // 1/1 and 1/2 refused, 1/4 taken
    const first = publishCalls('exit')[0]![2] as ExitPayload;
    expect(first.reason).toMatch(/^liquidity break \(part: the pool took /);
    expect(first.pnlHype).toBeNull();

    // The pool recovers: the rest is sold as part of the same exit, not held.
    S.market.get(A).maxSellTokens = null;
    S.advanceClock(10);
    await tick();
    p = positions()[0]!;
    expect(p).toMatchObject({ status: 'closed', exit_reason: 'liquidity break', tokens_left: '0' });
    const exits = publishCalls('exit');
    expect(exits).toHaveLength(2);
    expect((exits[1]![2] as ExitPayload).pnlHype).not.toBeNull();
    const sold = trades().filter((t) => t.side === 'sell').reduce((a, t) => a + BigInt(t.amount_in as string), 0n);
    expect(sold).toBe(bought);
  });

  it('a pool that refuses even 1/16 of the position: refused and journaled, nothing sold, retried later', async () => {
    const bought = await buyA();
    S.market.get(A).maxSellTokens = bought / 100n;
    await tick();
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(decisions(A).at(-1)!.reason).toMatch(/^liquidity break: the pool refuses even 1\/16 of what is left/);
  });

  it('nothing sellable yet: hold', async () => {
    await buyA();
    S.market.get(A).notSellableYet = true;
    await tick();
    expect(sendCalls('trade_sell')).toHaveLength(0);
    expect(decisions(A).at(-1)!.reason).toMatch(/^nothing is sellable yet/);
  });
});

describe('PAUSED and KILL', () => {
  it('PAUSED: no new buys and no call posts, but exits still run', async () => {
    S.insertSignal(A);
    await tick();
    S.market.setPriceMultiple(A, 0.5);
    S.market.add(B);
    S.insertSignal(B);
    setPaused(true, 'test');
    vi.mocked(sendTx).mockClear();
    S.fakePublish.mockClear();
    const r = await tick();
    expect(r.state).toBe('paused');
    expect(sendCalls('trade_buy')).toHaveLength(0);
    expect(publishCalls('call')).toHaveLength(0);
    expect(sendCalls('approve')).toHaveLength(1);
    expect(sendCalls('trade_sell')).toHaveLength(1);
    expect(publishCalls('exit')).toHaveLength(1);
    expect(positions()[0]).toMatchObject({ status: 'closed', exit_reason: 'stop loss -35%' });
  });

  it('KILL: the loop idles and sends nothing, not even a stop loss', async () => {
    S.insertSignal(A);
    await tick();
    S.market.setPriceMultiple(A, 0.5);
    S.market.add(B);
    S.insertSignal(B);
    writeFileSync(config.killFile, 'test\n');
    vi.mocked(sendTx).mockClear();
    S.fakePublish.mockClear();
    const r = await tick();
    expect(r.state).toBe('killed');
    expect(sendTx).not.toHaveBeenCalled();
    expect(S.fakePublish).not.toHaveBeenCalled();
    expect(positions()[0]!.status).toBe('open');
  });
});

describe('robustness and status', () => {
  it('an error inside one decision does not stop the loop: the next token is still bought', async () => {
    S.market.add(B);
    S.insertSignal(A, { scannedAt: now() - 1 });
    S.insertSignal(B);
    S.fakePool.buildBuy.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    const r = await tick();
    expect(r.state).toBe('ok');
    expect(positions().map((p) => p.token)).toEqual([A]);
  });

  it('heartbeat for the web terminal: real mode, flags, open positions and the last error (short, one line)', async () => {
    S.insertSignal(A);
    const r = await tick();
    expect(r.lastError).toBeNull();
    const hb = writeHeartbeat(r.lastError);
    expect(hb).toEqual({ at: now(), live: false, paused: false, killed: false, open: 1, parked: 0, lastError: null });
    expect(JSON.parse(kvGet(HEARTBEAT_KEY)!)).toEqual(hb);

    S.market.add(B);
    S.insertSignal(B);
    S.fakePool.buildBuy.mockImplementationOnce(() => {
      throw new Error(`boom\nsecond line ${'x'.repeat(400)}`);
    });
    const r2 = await tick();
    expect(r2.lastError).toMatch(/^buy decision for 0xbbbb[0-9a-f]+: boom/);
    const hb2 = writeHeartbeat(r2.lastError);
    expect(hb2.lastError!.length).toBeLessThanOrEqual(200);
    expect(hb2.lastError).not.toMatch(/\n/);

    setPaused(true, 'test');
    writeFileSync(config.killFile, 'test\n');
    expect(writeHeartbeat(null)).toMatchObject({ live: false, paused: true, killed: true, lastError: null });
  });

  it('one status line: mode, KILL, PAUSED, balance, positions, buys, realized, capital, price', async () => {
    S.insertSignal(A);
    await tick();
    const s = await agentStatus();
    expect(s.line).toMatch(
      /^dry-run \| KILL no \| PAUSED no \| balance 3\.6\d+ HYPE \(\d+\.\d\d USD\) \| open 1\/3 \| parked 0 \| buys today 1\/10 \| realized today 0 HYPE \| capital 4 HYPE \| price 25 USD\/HYPE from test fixed price$/,
    );
    expect(s.line).not.toMatch(/[–—]/);
  });
});
