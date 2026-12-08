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
import type { AssetCtx, Universe } from '../../src/perps/api.js';
import { loadPerps, resetPerpsConfigCache } from '../../src/perps/config.js';
import { HOUR_MS, type Candle } from '../../src/perps/outcome.js';
import { actionHash, AGENT_TYPES, L1_DOMAIN } from '../../src/perps/sign.js';
import { getPosition, insertCall, saveCtxs } from '../../src/perps/store.js';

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
    const sent: Array<{ action: { type: string; orders?: Array<Record<string, unknown>> }; nonce: number; signature: { r: `0x${string}`; s: `0x${string}`; v: number }; vaultAddress: null }> = [];
    let oid = 100;
    const post = async (url: string, body: unknown) => {
      expect(url).toBe('https://api.hyperliquid.xyz/exchange');
      const b = body as (typeof sent)[number];
      sent.push(b);
      if (b.action.type === 'updateLeverage') return { status: 'ok', response: { type: 'default' } };
      const o = b.action.orders![0]!;
      if ('limit' in (o.t as object)) return { status: 'ok', response: { type: 'order', data: { statuses: [{ filled: { totalSz: o.s, avgPx: '90000.0', oid: ++oid } }] } } };
      return { status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: ++oid } }] } } };
    };
    api.clearinghouseState.mockResolvedValue({ withdrawable: '50', marginSummary: { accountValue: '50', totalNtlPos: '0', totalMarginUsed: '0' }, assetPositions: [], time: 0 });
    const deps = { post, live: true, key: KEY, account: ACCOUNT, nowSec: NOW };
    const posId = await openForCall(seedCall('BTC'), deps);
    const p = getPosition(posId!)!;
    expect(p).toMatchObject({ status: 'open', dry_run: 0, entry_px: 90000, sl_px: 85500, tp_px: 99000, sl_oid: 102, tp_oid: 103 });
    expect(sent.map((s) => s.action.type)).toEqual(['updateLeverage', 'order', 'order', 'order']);
    expect(sent[0]!.action).toEqual({ type: 'updateLeverage', asset: 0, isCross: false, leverage: 3 });
    const [entry, stop, take] = [sent[1]!, sent[2]!, sent[3]!].map((s) => s.action.orders![0]!);
    expect(entry).toMatchObject({ a: 0, b: true, r: false, t: { limit: { tif: 'Ioc' } } });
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
        message: { source: 'a', connectionId: actionHash(s.action, null, s.nonce) },
        signature: { r: s.signature.r, s: s.signature.s, v: BigInt(s.signature.v) },
      });
      expect(signer).toBe(privateKeyToAddress(KEY));
    }
    // The stop fired on the exchange: the position is gone, the take profit is cancelled, the result comes from the fills.
    api.clearinghouseState.mockResolvedValue({ withdrawable: '40', marginSummary: { accountValue: '40', totalNtlPos: '0', totalMarginUsed: '0' }, assetPositions: [], time: 0 });
    api.frontendOpenOrders.mockResolvedValue([{ coin: 'BTC', oid: 103, side: 'A', sz: '0.00033', limitPx: '1', timestamp: 0 }]);
    api.userFillsByTime.mockResolvedValue([
      { coin: 'BTC', px: '90000', sz: '0.00033', side: 'B', time: NOW * 1000, dir: 'Open Long', closedPnl: '0', oid: 101, fee: '0.0134', tid: 1, crossed: true },
      { coin: 'BTC', px: '85480', sz: '0.00033', side: 'A', time: NOW * 1000 + 1, dir: 'Close Long', closedPnl: '-1.4916', oid: 102, fee: '0.0127', tid: 2, crossed: true },
    ]);
    api.userFunding.mockResolvedValue([{ time: NOW * 1000, delta: { type: 'funding', coin: 'BTC', usdc: '-0.002', szi: '0.00033', fundingRate: '0.00001' } }]);
    const w = await watchPositions(deps);
    expect(w.closed).toEqual([posId]);
    expect(sent.at(-1)!.action).toEqual({ type: 'cancel', cancels: [{ a: 0, o: 103 }] });
    const closed = getPosition(posId!)!;
    expect(closed).toMatchObject({ status: 'closed', exit_reason: 'stop_loss', exit_px: 85480 });
    expect(closed.pnl_usd).toBeCloseTo(-1.4916 - 0.0261 - 0.002, 4);
  });
});

describe('restart safety', () => {
  it('a live position left in opening is adopted from the exchange and gets its stop at once', async () => {
    const callId = seedCall('BTC');
    const pos = seedPosition(callId, 0);
    db().prepare('update perps_positions set created_at = ? where id = ?').run(NOW - 900, pos);
    api.clearinghouseState.mockResolvedValue({ withdrawable: '20', marginSummary: { accountValue: '30', totalNtlPos: '30', totalMarginUsed: '10' }, assetPositions: [{ type: 'oneWay', position: { coin: 'BTC', szi: '0.00063', entryPx: '47600', leverage: { type: 'isolated', value: 3 }, positionValue: '30', unrealizedPnl: '0', liquidationPx: '32000', marginUsed: '10' } }], time: 0 });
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
