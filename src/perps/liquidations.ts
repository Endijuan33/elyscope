/**
 * Live liquidations from the exchanges' own public streams (no keys), counted
 * per Hyperliquid coin, exchange, minute and the side that was liquidated:
 * - Binance USD-M futures: wss://fstream.binance.com/market/ws/!forceOrder@arr (every
 *   symbol; Binance sends at most the latest liquidation per symbol per second,
 *   so its totals are a lower bound);
 * - Bybit v5 linear: allLiquidation.<SYMBOL> for the scored coins;
 * - OKX v5 public: liquidation-orders, instType SWAP (sizes in contracts,
 *   converted with each instrument's contract value).
 * Hyperliquid itself publishes no liquidation flag in its public trades (and
 * the SQD fills dataset has none either), so Hyperliquid liquidation risk comes
 * from the real positions in whales.ts instead.
 *
 * Informational: these numbers are shown and recorded with every call and
 * every scored hour, but they are not part of the score, because there is no
 * history to backtest them on (recording started with this service).
 */
import { db } from '../db.js';
import { errMsg, logger } from '../log.js';
import { ReconnectingSocket } from './socket.js';

const log = logger('perps-liqs');

export type Exchange = 'binance' | 'bybit' | 'okx';
export const EXCHANGES: Exchange[] = ['binance', 'bybit', 'okx'];
export const EXCHANGE_LABEL: Record<Exchange, string> = { binance: 'Binance', bybit: 'Bybit', okx: 'OKX' };

export interface Liq {
  exchange: Exchange;
  coin: string;
  /** ms */
  time: number;
  /** The side of the position that was liquidated. */
  side: 'long' | 'short';
  usd: number;
}

/**
 * The Hyperliquid coin for an exchange base asset, or null when Hyperliquid
 * has no such perp. "1000PEPE" maps to Hyperliquid's "kPEPE".
 */
export function hlCoinFor(base: string, hlCoins: ReadonlySet<string>): string | null {
  if (hlCoins.has(base)) return base;
  const m = /^1000(.+)$/.exec(base);
  if (m && hlCoins.has(`k${m[1]}`)) return `k${m[1]}`;
  return null;
}

/** "BTCUSDT" -> "BTC" (USDT and USDC margined only). */
export function baseOfSymbol(symbol: string): string | null {
  const m = /^([A-Z0-9]+?)(USDT|USDC)$/.exec(symbol);
  return m ? m[1]! : null;
}

/** Binance forceOrder: o.S is the liquidation order's side, SELL = a long was liquidated. */
export function parseBinance(msg: unknown, hlCoins: ReadonlySet<string>): Liq[] {
  const list = Array.isArray(msg) ? msg : [msg];
  const out: Liq[] = [];
  for (const m of list as Array<{ e?: string; o?: Record<string, string | number> }>) {
    if (m?.e !== 'forceOrder' || !m.o) continue;
    const base = baseOfSymbol(String(m.o.s ?? ''));
    const coin = base ? hlCoinFor(base, hlCoins) : null;
    const qty = Number(m.o.z ?? m.o.q);
    const px = Number(m.o.ap ?? m.o.p);
    if (!coin || !(qty > 0) || !(px > 0)) continue;
    out.push({ exchange: 'binance', coin, time: Number(m.o.T) || Date.now(), side: m.o.S === 'SELL' ? 'long' : 'short', usd: qty * px });
  }
  return out;
}

/** Bybit allLiquidation: S "Buy" means a long position was liquidated (Bybit docs). */
export function parseBybit(msg: unknown, hlCoins: ReadonlySet<string>): Liq[] {
  const m = msg as { topic?: string; data?: Array<{ T?: number; s?: string; S?: string; v?: string; p?: string }> };
  if (!m?.topic?.startsWith('allLiquidation.') || !Array.isArray(m.data)) return [];
  const out: Liq[] = [];
  for (const d of m.data) {
    const base = baseOfSymbol(String(d.s ?? ''));
    const coin = base ? hlCoinFor(base, hlCoins) : null;
    const qty = Number(d.v);
    const px = Number(d.p);
    if (!coin || !(qty > 0) || !(px > 0)) continue;
    out.push({ exchange: 'bybit', coin, time: Number(d.T) || Date.now(), side: d.S === 'Buy' ? 'long' : 'short', usd: qty * px });
  }
  return out;
}

/** OKX liquidation-orders: posSide is the liquidated side, sz in contracts of ctVal base coins. */
export function parseOkx(msg: unknown, hlCoins: ReadonlySet<string>, ctVal: ReadonlyMap<string, number>, sinceMs: number): Liq[] {
  const m = msg as { arg?: { channel?: string }; data?: Array<{ instId?: string; details?: Array<{ posSide?: string; side?: string; sz?: string; bkPx?: string; ts?: string }> }> };
  if (m?.arg?.channel !== 'liquidation-orders' || !Array.isArray(m.data)) return [];
  const out: Liq[] = [];
  for (const d of m.data) {
    const im = /^([A-Z0-9]+)-(USDT|USDC)-SWAP$/.exec(String(d.instId ?? ''));
    const coin = im ? hlCoinFor(im[1]!, hlCoins) : null;
    const cv = ctVal.get(String(d.instId));
    if (!coin || !cv) continue;
    for (const x of d.details ?? []) {
      const t = Number(x.ts);
      // On subscribe OKX replays older liquidations: only new ones count.
      if (!(t >= sinceMs)) continue;
      const sz = Number(x.sz);
      const px = Number(x.bkPx);
      if (!(sz > 0) || !(px > 0)) continue;
      const side = x.posSide === 'long' || x.posSide === 'short' ? x.posSide : x.side === 'sell' ? 'long' : 'short';
      out.push({ exchange: 'okx', coin, time: t, side, usd: sz * cv * px });
    }
  }
  return out;
}

export function saveLiqs(liqs: Liq[]): void {
  if (!liqs.length) return;
  const st = db().prepare(
    `insert into perps_liqs (exchange, coin, minute, side, ntl_usd, n) values (?, ?, ?, ?, ?, 1)
     on conflict (exchange, coin, minute, side) do update set ntl_usd = ntl_usd + excluded.ntl_usd, n = n + 1`,
  );
  db().transaction(() => {
    for (const l of liqs) st.run(l.exchange, l.coin, Math.floor(l.time / 60_000) * 60, l.side, l.usd);
  })();
}

/** USD liquidated per side for a coin between two times (seconds), from the given exchanges. */
export function liqTotals(coin: string, fromSec: number, toSec: number, exchanges: Exchange[]): { long: number; short: number } {
  if (!exchanges.length) return { long: 0, short: 0 };
  const rows = db()
    .prepare(`select side, sum(ntl_usd) s from perps_liqs where coin = ? and minute >= ? and minute < ? and exchange in (${exchanges.map(() => '?').join(',')}) group by side`)
    .all(coin, fromSec, toSec, ...exchanges) as Array<{ side: string; s: number }>;
  return { long: rows.find((r) => r.side === 'long')?.s ?? 0, short: rows.find((r) => r.side === 'short')?.s ?? 0 };
}

export function pruneLiqs(keepDays: number, nowSec: number): void {
  db().prepare('delete from perps_liqs where minute < ?').run(nowSec - keepDays * 86400);
}

/** The three streams, wired to the store. */
export class LiquidationStreams {
  readonly sockets = new Map<Exchange, ReconnectingSocket>();
  private coins: string[] = [];
  private okxCtVal = new Map<string, number>();
  private readonly startedAt = Date.now();

  constructor(private readonly hlCoins: () => ReadonlySet<string>) {}

  async start(bybitCoins: string[]): Promise<void> {
    this.coins = bybitCoins;
    await this.loadOkxInstruments();
    const binance = new ReconnectingSocket({
      name: 'binance',
      url: 'wss://fstream.binance.com/market/ws/!forceOrder@arr',
      subscribe: () => [],
      ping: null,
      onMessage: (m) => saveLiqs(parseBinance(m, this.hlCoins())),
    });
    const bybit = new ReconnectingSocket({
      name: 'bybit',
      url: 'wss://stream.bybit.com/v5/public/linear',
      // Bybit takes at most 10 topics per subscribe message.
      subscribe: () => chunk(this.bybitSymbols(), 10).map((args) => ({ op: 'subscribe', args })),
      ping: { every: 20_000, payload: { op: 'ping' } },
      onMessage: (m) => saveLiqs(parseBybit(m, this.hlCoins())),
    });
    const okx = new ReconnectingSocket({
      name: 'okx',
      url: 'wss://ws.okx.com:443/ws/v5/public',
      subscribe: () => [{ op: 'subscribe', args: [{ channel: 'liquidation-orders', instType: 'SWAP' }] }],
      ping: { every: 25_000, payload: 'ping' },
      onMessage: (m) => saveLiqs(parseOkx(m, this.hlCoins(), this.okxCtVal, Math.max(this.startedAt, Date.now() - 120_000))),
    });
    this.sockets.set('binance', binance);
    this.sockets.set('bybit', bybit);
    this.sockets.set('okx', okx);
    for (const s of this.sockets.values()) s.start();
  }

  setCoins(coins: string[]): void {
    const changed = coins.join(',') !== this.coins.join(',');
    this.coins = coins;
    if (changed) this.sockets.get('bybit')?.resubscribe();
  }

  stop(): void {
    for (const s of this.sockets.values()) s.stop();
  }

  /** The exchanges connected without a break for the whole last `ms`. */
  covered(ms: number): Exchange[] {
    return EXCHANGES.filter((e) => this.sockets.get(e)?.coveredFor(ms));
  }

  private bybitSymbols(): string[] {
    return this.coins.map((c) => `allLiquidation.${c.startsWith('k') && /^k[A-Z]/.test(c) ? `1000${c.slice(1)}` : c}USDT`);
  }

  private async loadOkxInstruments(): Promise<void> {
    try {
      const res = await fetch('https://www.okx.com/api/v5/public/instruments?instType=SWAP', { signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'elyscope-signals/0.1' } });
      const body = (await res.json()) as { data?: Array<{ instId: string; ctVal: string; ctValCcy: string }> };
      for (const d of body.data ?? []) {
        const cv = Number(d.ctVal);
        if (cv > 0 && d.instId.startsWith(`${d.ctValCcy}-`)) this.okxCtVal.set(d.instId, cv);
      }
      log.info('okx instruments', { swaps: this.okxCtVal.size });
    } catch (e) {
      log.warn('okx instruments not readable: OKX liquidations skipped until the next start', { error: errMsg(e) });
    }
  }
}

function chunk<T>(a: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
}
