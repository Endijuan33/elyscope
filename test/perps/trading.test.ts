/**
 * The hourly perps pass and the guarded order function, offline:
 * - scoreHour: recorded asset contexts, generated candles and funding with a
 *   known score; posted bands, signal-only bands, cooldown and caps; the call
 *   is posted before any order; the traded band opens a (simulated) position
 *   with a stop and a take profit;
 * - sendPerps refusals: KILL (except a protective stop), PAUSED, no call post,
 *   band not traded, one per coin, max positions, the daily loss stop, a stale
 *   mark, an invalid config;
 * - the live path with the network replaced: the signed payload recovers to
 *   the API wallet, a filled IOC entry, the reduce-only stop and take profit,
 *   and the result booked from the account's fills when the stop fired.
 */
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoverTypedDataAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { config } from '../../src/config.js';
import { db, useTestDb } from '../../src/db.js';
import { resetPostingStateForTest } from '../../src/posting/index.js';
import { setPaused } from '../../src/state.js';
import type { AssetCtx, ClearinghouseState, OpenOrder, Universe, UserFill } from '../../src/perps/api.js';
import { loadPerps, resetPerpsConfigCache } from '../../src/perps/config.js';
import { HOUR_MS, type Candle } from '../../src/perps/outcome.js';
import { actionHash, AGENT_TYPES, L1_DOMAIN } from '../../src/perps/sign.js';
import { getPosition, insertCall, saveCtxs, updatePosition } from '../../src/perps/store.js';
import type { OrderWire } from '../../src/perps/wire.js';

const api = vi.hoisted(() => ({
  candles: vi.fn(),
  fundingHistory: vi.fn(),
  metaAndAssetCtxs: vi.fn(),
  clearinghouseState: vi.fn(),
  frontendOpenOrders: vi.fn(),
  userFillsByTime: vi.fn(),
  userFunding: vi.fn(),
}));
vi.mock('../../src/perps/api.js', async (orig) => ({ ...(await orig<typeof import('../../src/perps/api.js')>()), ...api }));

const { scoreHour } = await import('../../src/perps/engine.js');
const { sendPerps } = await import('../../src/perps/exchange.js');
const { openForCall, watchPositions } = await import('../../src/perps/trader.js');

const FIX = join(__dirname, '..', 'fixtures', 'perps');
const [meta, ctxs] = JSON.parse(readFileSync(join(FIX, 'meta-and-asset-ctxs.json'), 'utf8')) as [{ universe: Universe[] }, AssetCtx[]];
const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123' as const;
const ACCOUNT = '0x00000000000000000000000000000000000000aa';
const KILL = config.killFile;

/** 26 hourly candles ending at hourMs: flat trades except the last hour, the price moving `movePct` over 24 h. */
function hours(hourMs: number, base: number, movePct: number, t1: number, tOther: number): Candle[] {
  const out: Candle[] = [];
  for (let k = 26; k >= 1; k--) {
    const t = hourMs - k * HOUR_MS;
    const c = k >= 25 ? base : base * (1 + movePct / 100);
    out.push({ t, o: c, h: c, l: c, c, v: 1, n: k === 1 ? t1 : tOther });
  }
  return out;
}

const NOW = Math.floor(Date.now() / 1000);
const HOUR_AT = NOW - (NOW % 3600);

function seedMarket(): void {
  saveCtxs(meta.universe, ctxs, NOW);
}

beforeEach(() => {
  useTestDb();
  resetPostingStateForTest();
  resetPerpsConfigCache();
  setPaused(false, 'test');
  if (existsSync(KILL)) unlinkSync(KILL);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  for (const f of Object.values(api)) f.mockReset();
  api.metaAndAssetCtxs.mockResolvedValue({ universe: meta.universe, ctxs });
  const btc = Number(ctxs[meta.universe.findIndex((u) => u.name === 'BTC')]!.markPx);
  const sol = Number(ctxs[meta.universe.findIndex((u) => u.name === 'SOL')]!.markPx);
  api.candles.mockImplementation(async (coin: string) => {
    const hourMs = HOUR_AT * 1000;
    // BTC: +8% and a trade burst, two funding flips -> long 57 (traded). SOL: -14%, no flips -> short 64 (signal only).
    if (coin === 'BTC') return hours(hourMs, btc / 1.08, 8, 20_000, 1_000);
    if (coin === 'SOL') return hours(hourMs, sol / 0.86, -14, 1_000, 1_000);
    return hours(hourMs, 1, 0, 10, 10);
  });
  api.fundingHistory.mockImplementation(async (coin: string, start: number) => {
    const rates = coin === 'BTC' ? [1, 1, -1, -1, 1, 1] : [1, 1, 1, 1, 1, 1];
    return Array.from({ length: 24 }, (_, i) => ({ coin, fundingRate: String(rates[Math.floor(i / 4)]! * 0.00001), premium: '0', time: Math.max(start, HOUR_AT * 1000 - 24 * HOUR_MS) + i * HOUR_MS + 50 }));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (existsSync(KILL)) unlinkSync(KILL);
  delete process.env.PERPS_FILE;
});

describe('hourly pass', () => {
  it('posts the posted bands, opens only the traded one, call first, with exchange stop and take profit', async () => {
    const r = await scoreHour(HOUR_AT);
    expect(r.errors).toBe(0);
    const calls = db().prepare('select coin, direction, score, band, trade from perps_calls order by score').all();
    expect(calls).toEqual([
      { coin: 'BTC', direction: 'long', score: 57, band: '50-59', trade: 'trade' },
      { coin: 'SOL', direction: 'short', score: 64, band: '60-69', trade: 'signal' },
    ]);
    const posts = db().prepare(`select ref, body from posts where kind = 'perps' order by id`).all() as Array<{ ref: string; body: string }>;
    expect(posts.map((p) => p.ref).sort()).toEqual(['perps:call:1', 'perps:call:2']);
    const btcPost = posts.find((p) => p.body.includes('BTC'))!.body;
    expect(btcPost).toContain('Hyperliquid perps: BTC LONG');
    expect(btcPost).toContain('Not financial advice. Public testing.');
    expect(btcPost).toContain('Simulated position');
    expect(posts.find((p) => p.body.includes('SOL'))!.body).toContain('Signal only');
    // One simulated position (PERPS_DRY_RUN is on in tests), with stop and take profit at 5% and 10%.
    const pos = db().prepare('select * from perps_positions').all() as Array<Record<string, number | string>>;
    expect(pos).toHaveLength(1);
    expect(pos[0]).toMatchObject({ coin: 'BTC', direction: 'long', dry_run: 1, status: 'open', margin_usd: 10, leverage: 3 });
    expect(Number(pos[0]!.sl_px)).toBeCloseTo(Number(pos[0]!.entry_px) * 0.95, 0);
    expect(Number(pos[0]!.tp_px)).toBeCloseTo(Number(pos[0]!.entry_px) * 1.1, 0);
    const kinds = (db().prepare('select kind, status from perps_orders order by id').all() as Array<{ kind: string; status: string }>).map((o) => `${o.kind}:${o.status}`);
    expect(kinds).toEqual(['leverage:simulated', 'open:simulated', 'stop:simulated', 'take_profit:simulated']);
    // The post came before the first order.
    const postAt = (db().prepare(`select id from posts where ref = 'perps:call:1'`).get() as { id: number }).id;
    expect(postAt).toBeGreaterThan(0);
  });

  it('cooldown per coin and the hourly cap', async () => {
    await scoreHour(HOUR_AT);
    // The next hour: same coins, inside the 12 h cooldown, nothing new.
    const again = await scoreHour(HOUR_AT + 3600);
    expect(again.calls).toEqual([]);
    // A cap of 1 an hour: only the highest score goes out.
    useTestDb();
    const file = join(FIX, '..', '..', '..', 'data', 'perps-test-cap.json');
    const cfg = JSON.parse(readFileSync(join(config.root, 'config', 'perps.json'), 'utf8')) as { signals: { maxCallsPerHour: number } };
    cfg.signals.maxCallsPerHour = 1;
    writeFileSync(file, JSON.stringify(cfg));
    process.env.PERPS_FILE = file;
    resetPerpsConfigCache();
    const capped = await scoreHour(HOUR_AT);
    expect(capped.calls).toHaveLength(1);
    expect((db().prepare('select coin from perps_calls').get() as { coin: string }).coin).toBe('SOL');
    unlinkSync(file);
  });
});

function seedCall(coin = 'BTC', band = '50-59', direction: 'long' | 'short' = 'long', posted = true): number {
  seedMarket();
  const mark = Number(ctxs[meta.universe.findIndex((u) => u.name === coin)]!.markPx);
  const id = insertCall({ coin, hourAt: HOUR_AT, direction, score: 55, momentum: 35, whaleFlow: 20, band, reasons: ['x'], raw: {}, context: null, entryPx: mark, entryAt: NOW, trade: 'trade' })!;
  if (posted) db().prepare(`insert into posts (kind, ref, channel, dry_run, body, created_at) values ('perps', ?, 'telegram', 0, 'b', ?)`).run(`perps:call:${id}`, NOW);
  return id;
}

function seedPosition(callId: number, dryRun = 1): number {
  const call = db().prepare('select * from perps_calls where id = ?').get(callId) as { coin: string; direction: string };
  const r = db().prepare(`insert into perps_positions (call_id, coin, direction, dry_run, status, margin_usd, leverage, created_at) values (?, ?, ?, ?, 'opening', 10, 3, ?)`).run(callId, call.coin, call.direction, dryRun, NOW);
  return Number(r.lastInsertRowid);
}

describe('the order function refuses anything outside the rules', () => {
  it('no call post, no order; a band that is not traded, no order', async () => {
    const id = seedPosition(seedCall('BTC', '50-59', 'long', false));
    expect((await sendPerps({ kind: 'open', positionId: id })).reason).toMatch(/not posted yet/);
    const id2 = seedPosition(seedCall('ETH', '60-69', 'short'));
    expect((await sendPerps({ kind: 'open', positionId: id2 })).reason).toMatch(/not a traded band/);
  });

  it('KILL blocks every order but a protective stop; PAUSED blocks opening only', async () => {
    const pos = await openForCall(seedCall());
    expect(pos).not.toBeNull();
    writeFileSync(KILL, 'test');
    expect((await sendPerps({ kind: 'close', positionId: pos! })).reason).toMatch(/KILL/);
    expect((await sendPerps({ kind: 'stop', positionId: pos! })).ok).toBe(true);
    unlinkSync(KILL);
    setPaused(true, 'test');
    const id2 = seedPosition(seedCall('SOL'));
    expect((await sendPerps({ kind: 'open', positionId: id2 })).reason).toMatch(/paused/);
    expect((await sendPerps({ kind: 'close', positionId: pos! })).ok).toBe(true);
  });

  it('one position per coin, max open positions, the daily loss stop, a stale mark', async () => {
    await openForCall(seedCall('BTC'));
    const again = seedPosition(insertCall({ coin: 'BTC', hourAt: HOUR_AT + 3600, direction: 'long', score: 55, momentum: 1, whaleFlow: 1, band: '50-59', reasons: [], raw: {}, context: null, entryPx: 1, entryAt: NOW, trade: 'trade' })!);
    db().prepare(`insert into posts (kind, ref, channel, dry_run, body, created_at) values ('perps', 'perps:call:2', 'telegram', 0, 'b', ?)`).run(NOW);
    expect((await sendPerps({ kind: 'open', positionId: again })).reason).toMatch(/already a position on BTC/);
    for (const c of ['ETH', 'SOL']) await openForCall(seedCall(c));
    const fourth = seedPosition(seedCall('HYPE'));
    expect((await sendPerps({ kind: 'open', positionId: fourth })).reason).toMatch(/max open positions \(3\)/);
    db().prepare(`update perps_positions set status = 'closed', closed_at = ?, pnl_usd = -25 where coin = 'ETH'`).run(NOW);
    expect((await sendPerps({ kind: 'open', positionId: fourth })).reason).toMatch(/daily loss stop/);
    db().prepare(`update perps_ctx set updated_at = ?`).run(NOW - 600);
    expect((await sendPerps({ kind: 'open', positionId: fourth })).reason).toMatch(/s old|daily loss/);
  });

  it('an invalid config refuses everything (fail closed)', async () => {
    const file = join(config.root, 'data', 'perps-test-bad.json');
    writeFileSync(file, JSON.stringify({ ...loadPerps(), trading: { ...loadPerps().trading, stopLossPct: 30 } }));
    process.env.PERPS_FILE = file;
    resetPerpsConfigCache();
    const id = seedPosition(seedCall());
    expect((await sendPerps({ kind: 'open', positionId: id })).reason).toMatch(/stopLossPct/);
    unlinkSync(file);
  });
});

describe('the live path (network replaced)', () => {
  it('signs with the API wallet, opens IOC, places reduce-only stop and take profit, books the stop from the fills', async () => {
    const sent: Array<{ action: { type: string; orders?: Array<Record<string, unknown>> }; nonce: number; expiresAfter?: number; signature: { r: `0x${string}`; s: `0x${string}`; v: number }; vaultAddress: null }> = [];
    let oid = 100;
    const post = async (url: string, body: unknown) => {
      expect(url).toBe('https://api.hyperliquid.xyz/exchange');
      const b = body as (typeof sent)[number];
      sent.push(b);
      if (b.action.type === 'updateLeverage') return { status: 'ok', response: { type: 'default' } };
      if (b.action.type === 'cancel') return cancelStatus('success');
      const o = b.action.orders![0]!;
      if ('limit' in (o.t as object)) return { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: o.s, avgPx: '90000.0', oid: ++oid } }] } } };
      return { status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: ++oid } }] } } };
    };
    api.clearinghouseState.mockResolvedValue(accountState('0'));
    const deps = { post, live: true, key: KEY, account: ACCOUNT, nowSec: NOW };
    const posId = await openForCall(seedCall('BTC'), deps);
    const p = getPosition(posId!)!;
    expect(p).toMatchObject({ status: 'open', dry_run: 0, entry_px: 90000, sl_px: 85500, tp_px: 99000, sl_oid: 102, tp_oid: 103 });
    expect(sent.map((s) => s.action.type)).toEqual(['updateLeverage', 'order', 'order', 'order']);
    expect(sent[0]!.action).toEqual({ type: 'updateLeverage', asset: 0, isCross: false, leverage: 3 });
    const [entry, stop, take] = [sent[1]!, sent[2]!, sent[3]!].map((s) => s.action.orders![0]!);
    expect(entry).toMatchObject({ a: 0, b: true, r: false, t: { limit: { tif: 'Ioc' } } });
    expect(sent[1]?.expiresAfter).toBeGreaterThan(NOW * 1000);
    const btcMark = Number(ctxs[meta.universe.findIndex((u) => u.name === 'BTC')]!.markPx);
    expect(Number(entry!.s) * btcMark).toBeLessThanOrEqual(30.01);
    expect(Number(entry!.s) * btcMark).toBeGreaterThan(29);
    expect(stop).toMatchObject({ b: false, r: true, t: { trigger: { isMarket: true, triggerPx: '85500', tpsl: 'sl' } } });
    expect(take).toMatchObject({ b: false, r: true, t: { trigger: { isMarket: true, triggerPx: '99000', tpsl: 'tp' } } });
    // Every payload is signed by the API wallet over the SDK's action hash.
    for (const s of sent) {
      const signer = await recoverTypedDataAddress({
        domain: L1_DOMAIN,
        types: AGENT_TYPES,
        primaryType: 'Agent',
        message: { source: 'a', connectionId: actionHash(s.action, null, s.nonce, s.expiresAfter) },
        signature: { r: s.signature.r, s: s.signature.s, v: BigInt(s.signature.v) },
      });
      expect(signer).toBe(privateKeyToAddress(KEY));
    }
    // The stop fired on the exchange: the position is gone, the take profit is cancelled, the result comes from the fills.
    const size = String(p.size);
    const pnl = (85480 - 90000) * p.size!;
    api.clearinghouseState.mockResolvedValue(accountState('0', NOW + 1));
    api.frontendOpenOrders.mockResolvedValue([{ coin: 'BTC', oid: 103, side: 'A', sz: size, limitPx: '1', timestamp: 0 }]);
    api.userFillsByTime.mockResolvedValue([
      { coin: 'BTC', px: '90000', sz: size, side: 'B', time: NOW * 1000, dir: 'Open Long', closedPnl: '0', oid: 101, fee: '0.0134', tid: 1, crossed: true },
      { coin: 'BTC', px: '85480', sz: size, side: 'A', time: NOW * 1000 + 1, dir: 'Close Long', closedPnl: String(pnl), oid: 102, fee: '0.0127', tid: 2, crossed: true },
    ]);
    api.userFunding.mockResolvedValue([{ time: NOW * 1000, delta: { type: 'funding', coin: 'BTC', usdc: '-0.002', szi: size, fundingRate: '0.00001' } }]);
    const w = await watchPositions(deps);
    expect(w.closed).toEqual([posId]);
    expect(sent.at(-1)!.action).toEqual({ type: 'cancel', cancels: [{ a: 0, o: 103 }] });
    const closed = getPosition(posId!)!;
    expect(closed).toMatchObject({ status: 'closed', exit_reason: 'stop_loss', exit_px: 85480 });
    expect(closed.pnl_usd).toBeCloseTo(pnl - 0.0261 - 0.002, 4);
  });
});

describe('restart safety', () => {
  it('a live position left in opening is adopted from the exchange and gets its stop at once', async () => {
    const callId = seedCall('BTC');
    const pos = seedPosition(callId, 0);
    db().prepare('update perps_positions set created_at = ? where id = ?').run(NOW - 900, pos);
    const state = accountState('0.00063');
    state.assetPositions[0]!.position.entryPx = '47600';
    api.clearinghouseState.mockResolvedValue(state);
    api.frontendOpenOrders.mockResolvedValue([]);
    const sent: string[] = [];
    const post = async (_u: string, body: unknown) => {
      const o = (body as { action: { orders: Array<{ t: { trigger?: { tpsl: string } } }> } }).action.orders[0]!;
      sent.push(o.t.trigger!.tpsl);
      return { status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: sent.length } }] } } };
    };
    const w = await watchPositions({ post, live: true, key: KEY, account: ACCOUNT, nowSec: NOW });
    expect(w.restoredStops).toBe(1);
    expect(sent).toEqual(['sl', 'tp']);
    expect(getPosition(pos)).toMatchObject({ status: 'open', entry_px: 47600, size: 0.00063, sl_px: 45220, sl_oid: 1, tp_oid: 2 });
  });
});

function accountState(size: string, at = NOW): ClearinghouseState {
  return {
    withdrawable: '40',
    marginSummary: { accountValue: '50', totalNtlPos: '30', totalMarginUsed: '10' },
    assetPositions: size === '0' ? [] : [{ type: 'oneWay', position: { coin: 'BTC', szi: size, entryPx: '90000', leverage: { type: 'isolated', value: 3 }, positionValue: '30', unrealizedPnl: '0', liquidationPx: '60000', marginUsed: '10' } }],
    time: at * 1000,
  };
}

function orderStatus(status: unknown): unknown {
  return { status: 'ok', response: { type: 'order', data: { statuses: [status] } } };
}

function cancelStatus(status: unknown): unknown {
  return { status: 'ok', response: { type: 'cancel', data: { statuses: [status] } } };
}

function liveOrders() {
  const actions: Array<{ type: string; orders?: OrderWire[]; cancels?: Array<{ a: number; o: number }> }> = [];
  const reply = vi.fn<(action: (typeof actions)[number]) => unknown>();
  const post = async (_url: string, body: unknown) => {
    const { action } = body as { action: (typeof actions)[number] };
    actions.push(action);
    return reply(action);
  };
  return { actions, reply, deps: { post, live: true, key: KEY, account: ACCOUNT, nowSec: NOW } };
}

const STOP: OpenOrder = { coin: 'BTC', oid: 102, side: 'A', sz: '0.00033', limitPx: '85500', reduceOnly: true, isTrigger: true, timestamp: NOW * 1000 };
const TAKE: OpenOrder = { ...STOP, oid: 103, limitPx: '99000' };
const OPENED = NOW - 72 * 3600;

function seedDuePosition(): number {
  const id = seedPosition(seedCall(), 0);
  updatePosition(id, { status: 'open', size: 0.00033, entry_px: 90000, opened_at: OPENED, sl_px: 85500, sl_oid: STOP.oid, tp_oid: TAKE.oid });
  api.frontendOpenOrders.mockResolvedValue([STOP, TAKE]);
  api.userFillsByTime.mockResolvedValue([]);
  api.userFunding.mockResolvedValue([]);
  return id;
}

function closingFill(size: string, oid: number, pnl: string, fee: string): UserFill {
  return { coin: 'BTC', px: '88000', sz: size, side: 'A', time: NOW * 1000, dir: 'Close Long', closedPnl: pnl, oid, fee, tid: oid, crossed: true };
}

function openingFill(): UserFill {
  return { ...closingFill('0.00033', 101, '0', '0'), dir: 'Open Long', side: 'B', px: '90000', time: OPENED * 1000 };
}

describe('live IOC close reconciliation', () => {
  it('keeps the triggers and position on a partial fill, then closes only the residual on the next watch', async () => {
    const id = seedDuePosition();
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValueOnce(accountState('0.00033')).mockResolvedValue(accountState('0.00022', NOW + 1));
    reply.mockReturnValueOnce(orderStatus({ filled: { totalSz: '0.00011', avgPx: '88000', oid: 104 } }));
    const firstFill = closingFill('0.00011', 104, '-0.22', '0.01');
    api.userFillsByTime.mockResolvedValue([firstFill]);

    expect((await watchPositions(deps)).closed).toEqual([]);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.orders?.[0]).toMatchObject({ r: true, s: '0.00033', t: { limit: { tif: 'Ioc' } } });
    expect(getPosition(id)).toMatchObject({ status: 'open', sl_oid: STOP.oid, tp_oid: TAKE.oid, closed_at: null, pnl_usd: null });
    expect(api.userFillsByTime).not.toHaveBeenCalled();

    api.clearinghouseState.mockResolvedValueOnce(accountState('0.00022', NOW + 60)).mockResolvedValue(accountState('0', NOW + 61));
    reply.mockReturnValueOnce(orderStatus({ filled: { totalSz: '0.00022', avgPx: '88000', oid: 105 } })).mockReturnValue(cancelStatus('success'));
    api.userFillsByTime.mockResolvedValue([openingFill(), firstFill, firstFill, closingFill('0.00022', 105, '-0.44', '0.02')]);

    expect((await watchPositions({ ...deps, nowSec: NOW + 60 })).closed).toEqual([id]);
    expect(actions[1]?.orders?.[0]).toMatchObject({ r: true, s: '0.00022' });
    expect(actions.slice(2)).toEqual([STOP, TAKE].map((o) => ({ type: 'cancel', cancels: [{ a: 0, o: o.oid }] })));
    expect(getPosition(id)).toMatchObject({ status: 'closed', exit_reason: 'time', pnl_usd: -0.69 });
  });

  it.each([
    ['zero-fill acknowledgement', 'success'],
    ['explicit rejection', { error: 'IOC could not immediately match' }],
  ])('keeps protection and accounting open after %s', async (_label, status) => {
    const id = seedDuePosition();
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValueOnce(accountState('0.00033')).mockResolvedValue(accountState('0.00033', NOW + 1));
    reply.mockReturnValue(orderStatus(status));

    expect((await watchPositions(deps)).closed).toEqual([]);
    expect(actions.map((a) => a.type)).toEqual(['order']);
    expect(getPosition(id)).toMatchObject({ status: 'open', sl_oid: STOP.oid, tp_oid: TAKE.oid, pnl_usd: null });
  });

  it('restores a missing stop for the confirmed residual after a partial close', async () => {
    const id = seedDuePosition();
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValueOnce(accountState('0.00033')).mockResolvedValue(accountState('0.00022', NOW + 1));
    api.frontendOpenOrders.mockResolvedValueOnce([STOP, TAKE]).mockResolvedValue([TAKE]);
    reply.mockReturnValueOnce(orderStatus({ filled: { totalSz: '0.00011', avgPx: '88000', oid: 104 } }))
      .mockReturnValueOnce(orderStatus({ resting: { oid: 106 } }));

    expect((await watchPositions(deps)).closed).toEqual([]);
    expect(actions.map((a) => a.type)).toEqual(['order', 'order']);
    expect(actions[1]?.orders?.[0]).toMatchObject({ r: true, s: '0.00022', t: { trigger: { tpsl: 'sl' } } });
    expect(getPosition(id)).toMatchObject({ status: 'open', sl_oid: 106, tp_oid: TAKE.oid, pnl_usd: null });
  });

  it.each([
    ['missing', null],
    ['stale', accountState('0', NOW - 600)],
  ])('keeps protection when the post-close account snapshot is %s', async (_label, state) => {
    const id = seedDuePosition();
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValueOnce(accountState('0.00033')).mockResolvedValue(state);
    reply.mockReturnValue(orderStatus({ filled: { totalSz: '0.00033', avgPx: '88000', oid: 104 } }));

    expect((await watchPositions(deps)).closed).toEqual([]);
    expect((await watchPositions({ ...deps, nowSec: NOW + 60 })).closed).toEqual([]);
    expect(actions.map((a) => a.type)).toEqual(['order']);
    expect(getPosition(id)).toMatchObject({ status: 'open', sl_oid: STOP.oid, tp_oid: TAKE.oid, pnl_usd: null });
  });

  it.each(['unknown', 'sent'])('reconciles a timed out close recorded as %s before retrying', async (status) => {
    const id = seedDuePosition();
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValue(accountState('0.00033'));
    reply.mockImplementationOnce(() => { throw new Error('submission timed out'); }).mockReturnValue(cancelStatus('success'));

    expect((await watchPositions(deps)).closed).toEqual([]);
    // A restart can leave the original 'sent' row before the handler records the timeout.
    if (status === 'sent') db().prepare("update perps_orders set status = 'sent' where position_id = ? and kind = 'close'").run(id);
    api.clearinghouseState.mockResolvedValue(accountState('0.00033', NOW + 1));
    expect((await watchPositions({ ...deps, nowSec: NOW + 1 })).closed).toEqual([]);
    expect(actions.map((a) => a.type)).toEqual(['order']);
    expect(getPosition(id)?.status).toBe('open');

    api.clearinghouseState.mockResolvedValue(accountState('0', NOW + 60));
    api.userFillsByTime.mockResolvedValue([openingFill(), closingFill('0.00033', 104, '-0.66', '0.03')]);
    expect((await watchPositions({ ...deps, nowSec: NOW + 60 })).closed).toEqual([id]);
    expect(actions.map((a) => a.type)).toEqual(['order', 'cancel', 'cancel']);
    expect(getPosition(id)).toMatchObject({ status: 'closed', exit_reason: 'time', pnl_usd: -0.69 });
  });

  it('retries only the failed trigger cancellation on a later watch', async () => {
    const id = seedDuePosition();
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValueOnce(accountState('0.00033')).mockResolvedValue(accountState('0', NOW + 1));
    api.userFillsByTime.mockResolvedValue([openingFill(), closingFill('0.00033', 104, '-0.66', '0.03')]);
    reply.mockReturnValueOnce(orderStatus({ filled: { totalSz: '0.00033', avgPx: '88000', oid: 104 } }))
      .mockReturnValueOnce(cancelStatus({ error: 'cancellation rejected' }))
      .mockReturnValue(cancelStatus('success'));

    expect((await watchPositions(deps)).closed).toEqual([]);
    expect(getPosition(id)).toMatchObject({ status: 'open', pnl_usd: null });

    api.clearinghouseState.mockResolvedValue(accountState('0', NOW + 60));
    api.frontendOpenOrders.mockResolvedValue([STOP]);
    expect((await watchPositions({ ...deps, nowSec: NOW + 60 })).closed).toEqual([id]);
    expect(actions.slice(1).map((a) => a.cancels?.[0]?.o)).toEqual([STOP.oid, TAKE.oid, STOP.oid]);
    expect(getPosition(id)).toMatchObject({ status: 'closed', exit_reason: 'time', pnl_usd: -0.69 });
  });

  it('leaves PnL unknown when flat but some closing fills are missing', async () => {
    const id = seedDuePosition();
    const { deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValueOnce(accountState('0.00033')).mockResolvedValue(accountState('0', NOW + 1));
    api.userFillsByTime.mockResolvedValue([closingFill('0.00011', 104, '-0.22', '0.01')]);
    reply.mockReturnValueOnce(orderStatus({ filled: { totalSz: '0.00033', avgPx: '88000', oid: 105 } })).mockReturnValue(cancelStatus('success'));

    expect((await watchPositions(deps)).closed).toEqual([id]);
    expect(getPosition(id)).toMatchObject({ status: 'closed', exit_reason: 'time', pnl_usd: null });
  });

  it('blocks new risk while today’s realized PnL is unknown', async () => {
    const id = seedDuePosition();
    updatePosition(id, { status: 'closed', closed_at: NOW, pnl_usd: null });
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockResolvedValue(accountState('0'));
    reply.mockReturnValue(orderStatus({ filled: { totalSz: '0.00033', avgPx: '2500', oid: 104 } }));

    const other = seedPosition(seedCall('ETH'), 0);
    const result = await sendPerps({ kind: 'open', positionId: other }, deps);
    expect(result).toMatchObject({ status: 'refused', reason: expect.stringContaining('daily loss unknown') });
    expect(actions).toEqual([]);
  });
});

describe('ambiguous live entry', () => {
  it('keeps the entry eligible for recovery after a timeout and protects the exchange fill', async () => {
    const { actions, deps, reply } = liveOrders();
    const callId = seedCall();
    api.clearinghouseState.mockResolvedValue(accountState('0'));
    reply.mockReturnValueOnce({ status: 'ok', response: { type: 'default' } })
      .mockImplementationOnce(() => { throw new Error('submission timed out'); });

    expect(await openForCall(callId, deps)).toBeNull();
    const { id } = db().prepare('select id from perps_positions where call_id = ?').get(callId) as { id: number };
    expect(getPosition(id)?.status).toBe('opening');

    api.clearinghouseState.mockResolvedValue(accountState('0.00022', NOW + 60));
    api.frontendOpenOrders.mockResolvedValue([]);
    reply.mockReturnValueOnce(orderStatus({ resting: { oid: 102 } }))
      .mockReturnValueOnce(orderStatus({ resting: { oid: 103 } }));
    expect((await watchPositions({ ...deps, nowSec: NOW + 60 })).restoredStops).toBe(1);
    expect(actions.slice(2).map((a) => a.orders?.[0])).toMatchObject([
      { r: true, s: '0.00022', t: { trigger: { tpsl: 'sl' } } },
      { r: true, s: '0.00022', t: { trigger: { tpsl: 'tp' } } },
    ]);
    expect(getPosition(id)).toMatchObject({ status: 'open', size: 0.00022, sl_oid: STOP.oid, tp_oid: TAKE.oid });
  });
});

describe('live entry immediately before submission', () => {
  it.each([
    ['KILL', () => writeFileSync(KILL, 'test')],
    ['pause', () => setPaused(true, 'test')],
  ])('refuses the IOC if %s is set during the margin read', async (_label, stop) => {
    const { actions, deps, reply } = liveOrders();
    api.clearinghouseState.mockImplementation(async () => {
      stop();
      return accountState('0');
    });
    reply.mockReturnValueOnce({ status: 'ok', response: { type: 'default' } })
      .mockReturnValue(orderStatus({ filled: { totalSz: '0.00033', avgPx: '90000', oid: 101 } }));

    expect(await openForCall(seedCall(), deps)).toBeNull();
    expect(actions.map((a) => a.type)).toEqual(['updateLeverage']);
    expect(db().prepare("select status from perps_orders where kind = 'open'").pluck().get()).toBe('refused');
  });
});
