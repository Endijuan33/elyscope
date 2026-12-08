/**
 * The perps data feeds and messages, offline, on recorded responses:
 * liquidation stream parsers (OKX recorded; Binance and Bybit in their
 * documented message shape), the SQD fills parser, the trade stream counts,
 * the whale liquidation map from a recorded clearinghouseState, the Telegram
 * format, the /perps mute and the broadcast skipping muted chats, and that the
 * signing and the exchange endpoint live in the order function only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { db, useTestDb } from '../../src/db.js';
import { ROOT } from '../../src/env.js';
import { formatPerpsCall, formatPerpsClose, PERPS_FOOTER } from '../../src/perps/format.js';
import { baseOfSymbol, hlCoinFor, liqTotals, parseBinance, parseBybit, parseOkx, saveLiqs } from '../../src/perps/liquidations.js';
import { flowBuckets, netFlow, parseSqdLines, saveFlow } from '../../src/perps/sqd.js';
import { TradeStream } from '../../src/perps/trades.js';
import { liqMap } from '../../src/perps/whales.js';
import { PERPS_MUTED, PERPS_UNMUTED, PUBLIC_HELP, runPublicCommand, WELCOME } from '../../src/posting/commands.js';
import { drainBroadcasts, enqueueBroadcast } from '../../src/posting/broadcast.js';
import { recordPost } from '../../src/posting/store.js';
import { subscribe } from '../../src/posting/subscribers.js';

const FIX = join(__dirname, '..', 'fixtures', 'perps');
const fix = (f: string): unknown => JSON.parse(readFileSync(join(FIX, f), 'utf8'));
const HL = new Set(['BTC', 'ETH', 'SOL', 'SHIB', 'kPEPE', 'HYPE']);

beforeEach(() => {
  useTestDb();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

describe('liquidation streams', () => {
  it('maps exchange symbols to Hyperliquid coins', () => {
    expect(baseOfSymbol('BTCUSDT')).toBe('BTC');
    expect(baseOfSymbol('ETHUSDC')).toBe('ETH');
    expect(baseOfSymbol('BTCUSD_PERP')).toBeNull();
    expect(hlCoinFor('1000PEPE', HL)).toBe('kPEPE');
    expect(hlCoinFor('DOGE', HL)).toBeNull();
  });

  it('OKX (recorded): contracts x contract value x price, the liquidated side, old replays dropped', () => {
    const msgs = fix('okx-liquidations.json') as unknown[];
    const ctVal = new Map([['SHIB-USDT-SWAP', 1_000_000]]);
    const liqs = msgs.flatMap((m) => parseOkx(m, HL, ctVal, 0));
    expect(liqs[0]).toMatchObject({ exchange: 'okx', coin: 'SHIB', side: 'long' });
    expect(liqs[0]!.usd).toBeCloseTo(78.3 * 1_000_000 * 0.00000329, 6);
    expect(msgs.flatMap((m) => parseOkx(m, HL, ctVal, Date.now()))).toEqual([]);
  });

  it('Binance forceOrder (documented shape): SELL means a long was liquidated', () => {
    const m = { e: 'forceOrder', E: 1, o: { s: 'BTCUSDT', S: 'SELL', o: 'LIMIT', q: '0.014', p: '47000', ap: '47100', X: 'FILLED', l: '0.014', z: '0.014', T: 1796700000000 } };
    expect(parseBinance(m, HL)).toEqual([{ exchange: 'binance', coin: 'BTC', time: 1796700000000, side: 'long', usd: 0.014 * 47100 }]);
  });

  it('Bybit allLiquidation (documented shape): Buy means a long was liquidated', () => {
    const m = { topic: 'allLiquidation.1000PEPEUSDT', type: 'snapshot', ts: 1, data: [{ T: 1796700000000, s: '1000PEPEUSDT', S: 'Sell', v: '1000', p: '0.01' }] };
    expect(parseBybit(m, HL)).toEqual([{ exchange: 'bybit', coin: 'kPEPE', time: 1796700000000, side: 'short', usd: 10 }]);
  });

  it('stores minute buckets and sums only the exchanges asked for', () => {
    saveLiqs([
      { exchange: 'okx', coin: 'BTC', time: 1796700000000, side: 'long', usd: 100 },
      { exchange: 'okx', coin: 'BTC', time: 1796700001000, side: 'long', usd: 50 },
      { exchange: 'bybit', coin: 'BTC', time: 1796700002000, side: 'short', usd: 70 },
    ]);
    expect(liqTotals('BTC', 1796699000, 1796701000, ['okx', 'bybit'])).toEqual({ long: 150, short: 70 });
    expect(liqTotals('BTC', 1796699000, 1796701000, ['okx'])).toEqual({ long: 150, short: 0 });
  });
});

describe('whale fills (SQD portal) and the trade stream', () => {
  it('parses the recorded SQD JSON lines and counts buys and sells per coin and minute', () => {
    const chunk = parseSqdLines(readFileSync(join(FIX, 'sqd-fills.jsonl'), 'utf8'));
    expect(chunk.lastBlock).toBeGreaterThan(1_249_000_000);
    expect(chunk.fills.length).toBeGreaterThan(0);
    expect(chunk.fills.every((f) => f.coin === 'BTC' && f.px > 0 && f.sz > 0)).toBe(true);
    const b = flowBuckets(chunk.fills, new Set(['BTC']));
    const buy = chunk.fills.filter((f) => f.side === 'B').reduce((s, f) => s + f.px * f.sz, 0);
    expect(b.reduce((s, x) => s + x.buy, 0)).toBeCloseTo(buy, 6);
    saveFlow(b, 'sqd');
    const sell = chunk.fills.filter((f) => f.side === 'A').reduce((s, f) => s + f.px * f.sz, 0);
    expect(netFlow('BTC', 0, 2e9, 'sqd')).toBeCloseTo(buy - sell, 4);
    expect(flowBuckets(chunk.fills, new Set(['ETH']))).toEqual([]);
  });

  it('counts the recorded trade stream per minute and the tracked wallets (buyer, seller) as whale flow', () => {
    const msg = fix('hl-ws-trades.json') as { data: Array<{ users: string[]; px: string; sz: string; side: string }> };
    const whale = msg.data[0]!.users[0]!.toLowerCase();
    const s = new TradeStream(() => new Set([whale]));
    s.onTrades(msg.data as never);
    s.flush();
    const r = db().prepare('select sum(n) n, sum(buy_ntl + sell_ntl) v from perps_trade_min').get() as { n: number; v: number };
    expect(r.n).toBe(msg.data.length);
    expect(r.v).toBeCloseTo(msg.data.reduce((a, t) => a + Number(t.px) * Number(t.sz), 0), 4);
    const bought = msg.data.filter((t) => t.users[0]!.toLowerCase() === whale).reduce((a, t) => a + Number(t.px) * Number(t.sz), 0);
    const sold = msg.data.filter((t) => t.users[1]!.toLowerCase() === whale).reduce((a, t) => a + Number(t.px) * Number(t.sz), 0);
    expect(netFlow('BTC', 0, 2e9, 'ws')).toBeCloseTo(bought - sold, 4);
  });
});

describe('liquidation map from real positions', () => {
  it('sums the recorded positions that liquidate near the price, per side and per 1% band', () => {
    const st = fix('clearinghouse-state.json') as { assetPositions: Array<{ position: { coin: string; szi: string; entryPx: string; liquidationPx: string | null; positionValue: string; leverage: { value: number } } }> };
    const now = 1_796_700_000;
    db().prepare('insert into perps_whales (address, account_usd, rank, checked_at, updated_at) values (?, 1, 1, ?, ?)').run('0xw', now, now);
    for (const a of st.assetPositions) {
      const p = a.position;
      db().prepare('insert into perps_whale_pos (address, coin, size, entry_px, liq_px, leverage, ntl_usd, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)').run('0xw', p.coin, Number(p.szi), Number(p.entryPx), p.liquidationPx === null ? null : Number(p.liquidationPx), p.leverage.value, Number(p.positionValue), now);
    }
    const btc = st.assetPositions.find((a) => a.position.coin === 'BTC')!.position;
    // Put the mark 2.5% under the recorded short's liquidation price: it is inside 5% above.
    const mark = Number(btc.liquidationPx) / 1.025;
    const m = liqMap('BTC', mark, { enabled: true, topWallets: 1, minAccountUsd: 1, minPositionUsd: 1, nearLiqPct: 5, refreshMinutes: 20, leaderboardHours: 12 }, 3600, now)!;
    expect(Number(btc.szi)).toBeLessThan(0);
    expect(m.above).toBeCloseTo(Number(btc.positionValue), 2);
    expect(m.below).toBe(0);
    expect(m.bands).toEqual([{ fromPct: 2, toPct: 3, usd: Math.round(Number(btc.positionValue)) }]);
    // Nothing tracked recently: unknown (null), never a 0 map.
    expect(liqMap('BTC', mark, { enabled: true, topWallets: 1, minAccountUsd: 1, minPositionUsd: 1, nearLiqPct: 5, refreshMinutes: 20, leaderboardHours: 12 }, 60, now + 7200)).toBeNull();
  });
});

describe('Telegram', () => {
  const call = { coin: 'ETH', direction: 'short' as const, score: 64, entry_px: 1453.39, reasons: JSON.stringify(['Price down 6.1% over 24 h', 'Funding +0.0013% an hour (longs pay shorts)']), context_json: null };

  it('a perps call: clearly separate title, side, entry, the reasons, the footer, no dashes', () => {
    const m = formatPerpsCall(call, { trade: null }, { siteUrl: 'https://elyscope.fun' });
    expect(m.telegram).toContain('Hyperliquid perps: ETH SHORT');
    expect(m.telegram).toContain('Entry $1,453.4');
    expect(m.telegram).toContain('Price down 6.1% over 24 h');
    expect(m.telegram).toContain('Signal only');
    expect(m.telegram).toContain(PERPS_FOOTER);
    expect(PERPS_FOOTER).toBe('Not financial advice. Public testing.');
    expect(m.telegram).not.toMatch(/[–—]/);
    expect(m.x).toBeNull();
    const t = formatPerpsCall({ ...call, direction: 'long', coin: 'BTC', entry_px: 90000 }, { trade: { marginUsd: 10, leverage: 3, stopPx: 85500, takePx: 99000, dryRun: false } }, { siteUrl: 'https://elyscope.fun' });
    expect(t.telegram).toContain('$10.00 margin at 3x isolated, stop $85,500, take profit $99,000');
  });

  it('a close: reason, entry, exit and the result after fees and funding; unknown stays unknown', () => {
    const p = { id: 1, call_id: 1, coin: 'BTC', direction: 'long' as const, dry_run: 0, status: 'closed' as const, margin_usd: 10, leverage: 3, size: 0.00033, entry_px: 90000, opened_at: 1, sl_px: 85500, tp_px: 99000, sl_oid: 1, tp_oid: 2, exit_px: 85480, exit_reason: 'stop_loss', closed_at: 2, fees_usd: 0.03, funding_usd: 0.002, pnl_usd: -1.52, note: null, created_at: 1 };
    expect(formatPerpsClose(p, { siteUrl: 'https://elyscope.fun' }).telegram).toContain('Reason: stop loss');
    expect(formatPerpsClose(p, { siteUrl: 'https://elyscope.fun' }).telegram).toContain('Result: -$1.52 after fees and funding on $10.00 margin (-15.2%)');
    expect(formatPerpsClose({ ...p, pnl_usd: null }, { siteUrl: 'https://elyscope.fun' }).telegram).toContain('Result: unknown');
  });

  it('/perps off and /perps on, mentioned in /start and /help; muted chats get no perps post, everything else still', async () => {
    expect(WELCOME).toContain('/perps off');
    expect(PUBLIC_HELP).toContain('/perps off');
    subscribe(11);
    subscribe(22);
    expect(runPublicCommand('perps', 11, false, ['off']).reply).toBe(PERPS_MUTED);
    expect(runPublicCommand('perps', 11, false, ['off']).ok).toBe(true);
    expect(runPublicCommand('perps', 33, false, ['off']).ok).toBe(false);
    expect(runPublicCommand('perps', 11, false, []).ok).toBe(false);

    const sent: string[] = [];
    const orig = config.postDryRun;
    Object.assign(config, { postDryRun: false });
    try {
      const perpsPost = recordPost('perps', 'perps:call:1', 'telegram', false, null, 'perps body');
      const sigPost = recordPost('signal', '0x00000000000000000000000000000000000000a1', 'telegram', false, null, 'signal body');
      enqueueBroadcast(perpsPost!);
      enqueueBroadcast(sigPost!);
      const mod = await import('../../src/posting/telegram.js');
      vi.spyOn(mod, 'botConfigured').mockReturnValue(true);
      await drainBroadcasts({ send: async (chat, html) => void sent.push(`${chat}:${html}`), sleep: async () => undefined, nowMs: () => Date.now() });
    } finally {
      Object.assign(config, { postDryRun: orig });
    }
    expect(sent.filter((s) => s.endsWith('perps body'))).toEqual(['22:perps body']);
    expect(sent.filter((s) => s.endsWith('signal body')).sort()).toEqual(['11:signal body', '22:signal body']);
    expect(runPublicCommand('perps', 11, false, ['on']).reply).toBe(PERPS_UNMUTED);
  });
});

describe('static: Hyperliquid orders are signed and sent in one place', () => {
  const files = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
  const all = [...files('src'), ...files('scripts')];
  const code = (f: string): string => readFileSync(join(ROOT, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const where = (re: RegExp): string[] => all.filter((f) => re.test(code(f)));

  it('signL1Action is called only by the order function; the /exchange endpoint appears only there', () => {
    expect(where(/\bsignL1Action\s*\(/)).toEqual(['src/perps/exchange.ts', 'src/perps/sign.ts'].filter((f) => /\bsignL1Action\s*\(/.test(code(f))).sort());
    expect(where(/\bsignL1Action\b/).sort()).toEqual(['src/perps/exchange.ts', 'src/perps/sign.ts']);
    expect(where(/api\.hyperliquid\.xyz\/exchange/)).toEqual(['src/perps/exchange.ts']);
    expect(where(/heldPrivateKey\('PERPS'\)/)).toEqual(['src/perps/exchange.ts']);
  });

  it('only the perps unit and the perps script hold the PERPS key, and nothing else', () => {
    const scripts = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(Object.entries(scripts).filter(([, c]) => /ELYSCOPE_KEY_ROLES=[^\s]*PERPS/.test(c))).toEqual([['perps', 'ELYSCOPE_KEY_ROLES=PERPS tsx src/services/perps.ts']]);
    const units = join(ROOT, 'deploy', 'systemd');
    for (const f of readdirSync(units)) {
      const roles = /^Environment=ELYSCOPE_KEY_ROLES=(.*)$/m.exec(readFileSync(join(units, f), 'utf8'))?.[1] ?? '';
      if (f === 'elyscope-perps.service') expect(roles).toBe('PERPS');
      else expect(roles, f).not.toMatch(/PERPS/);
    }
  });
});

describe('liquidation streams, recorded messages', () => {
  it('Binance forceOrder (recorded, market stream path) and Bybit allLiquidation (recorded)', () => {
    const b = parseBinance(fix('binance-force-order.json'), new Set(['STRK']));
    expect(b).toEqual([{ exchange: 'binance', coin: 'STRK', time: 1796721067181, side: 'long', usd: 2727.7 * 0.05516 }]);
    const y = (fix('bybit-liquidations.json') as unknown[]).flatMap((m) => parseBybit(m, new Set(['DOGE', 'SOL', 'BTC'])));
    expect(y.map((l) => [l.coin, l.side])).toEqual([['DOGE', 'short'], ['SOL', 'short'], ['BTC', 'short']]);
    expect(y[2]!.usd).toBeCloseTo(0.099 * 48117.1, 6);
  });
});
