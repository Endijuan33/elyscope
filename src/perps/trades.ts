/**
 * The Hyperliquid public trade stream for the scored coins, ported from
 * Glint (apps/indexer-hl/src/ws.ts): subscribe to `trades` per coin, follow
 * the top-N list as it changes, reconnect with back-off, flush in batches.
 *
 * Changed from Glint: instead of storing every trade in a database (Glint's
 * hl.trade table), trades are counted per coin and minute (trades, taker buy
 * and sell USD, the largest trade), which is what the score and the page use.
 * The score itself reads the hourly candles' trade count, which is the same
 * number (checked: a minute's websocket trades equal that minute's candle n).
 * Each trade names both wallets (buyer, seller), so the fills of the tracked
 * whales are counted here too (perps_whale_flow, source 'ws'): the fallback
 * when the SQD portal is not live.
 */
import { db } from '../db.js';
import { ReconnectingSocket } from './socket.js';
import { saveFlow, type FlowBucket } from './sqd.js';

export const HL_WS = 'wss://api.hyperliquid.xyz/ws';

interface WsTrade {
  coin: string;
  side: string;
  px: string;
  sz: string;
  time: number;
  users?: string[];
}

interface MinuteAgg {
  n: number;
  buy: number;
  sell: number;
  max: number;
}

export class TradeStream {
  private coins: string[] = [];
  private readonly agg = new Map<string, MinuteAgg>();
  private readonly flow = new Map<string, FlowBucket>();
  private flushTimer: NodeJS.Timeout | null = null;
  readonly socket: ReconnectingSocket;

  constructor(private readonly whales: () => ReadonlySet<string>) {
    this.socket = new ReconnectingSocket({
      name: 'hl-trades',
      url: HL_WS,
      subscribe: () => this.coins.map((coin) => ({ method: 'subscribe', subscription: { type: 'trades', coin } })),
      ping: { every: 30_000, payload: { method: 'ping' } },
      onMessage: (m) => {
        const msg = m as { channel?: string; data?: WsTrade[] };
        if (msg.channel === 'trades' && Array.isArray(msg.data)) this.onTrades(msg.data);
      },
    });
  }

  start(coins: string[]): void {
    this.coins = coins.slice();
    this.socket.start();
    this.flushTimer = setInterval(() => this.flush(), 5_000);
    this.flushTimer.unref();
  }

  /** Follows a new top-N list: unsubscribes the coins that left, subscribes the new ones. */
  setCoins(coins: string[]): void {
    const next = new Set(coins);
    const prev = new Set(this.coins);
    this.coins = coins.slice();
    for (const c of prev) if (!next.has(c)) this.socket.send({ method: 'unsubscribe', subscription: { type: 'trades', coin: c } });
    for (const c of next) if (!prev.has(c)) this.socket.send({ method: 'subscribe', subscription: { type: 'trades', coin: c } });
  }

  stop(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flush();
    this.socket.stop();
  }

  onTrades(trades: WsTrade[]): void {
    const whales = this.whales();
    for (const t of trades) {
      const px = Number(t.px);
      const sz = Number(t.sz);
      if (!(px > 0) || !(sz > 0) || typeof t.coin !== 'string') continue;
      const ntl = px * sz;
      const minute = Math.floor(Number(t.time) / 60_000) * 60;
      const k = `${t.coin}|${minute}`;
      const a = this.agg.get(k) ?? { n: 0, buy: 0, sell: 0, max: 0 };
      a.n++;
      // side B: the taker bought; A: the taker sold.
      if (t.side === 'B') a.buy += ntl;
      else a.sell += ntl;
      a.max = Math.max(a.max, ntl);
      this.agg.set(k, a);
      // users = [buyer, seller]
      const [buyer, seller] = Array.isArray(t.users) ? t.users.map((u) => String(u).toLowerCase()) : [];
      for (const [who, isBuy] of [[buyer, true], [seller, false]] as const) {
        if (!who || !whales.has(who)) continue;
        const f = this.flow.get(k) ?? { coin: t.coin, minute, buy: 0, sell: 0, n: 0 };
        if (isBuy) f.buy += ntl;
        else f.sell += ntl;
        f.n++;
        this.flow.set(k, f);
      }
    }
  }

  flush(): void {
    if (this.agg.size) {
      const st = db().prepare(
        `insert into perps_trade_min (coin, minute, n, buy_ntl, sell_ntl, max_ntl) values (?, ?, ?, ?, ?, ?)
         on conflict (coin, minute) do update set n = n + excluded.n, buy_ntl = buy_ntl + excluded.buy_ntl,
           sell_ntl = sell_ntl + excluded.sell_ntl, max_ntl = max(max_ntl, excluded.max_ntl)`,
      );
      const rows = [...this.agg.entries()];
      this.agg.clear();
      db().transaction(() => {
        for (const [k, a] of rows) {
          const [coin, minute] = k.split('|') as [string, string];
          st.run(coin, Number(minute), a.n, a.buy, a.sell, a.max);
        }
      })();
    }
    if (this.flow.size) {
      const rows = [...this.flow.values()];
      this.flow.clear();
      saveFlow(rows, 'ws');
    }
  }
}

/** Taker buy and sell USD of a coin in the last hour from the stream (null when the stream has no row). */
export function takerFlow(coin: string, fromSec: number, toSec: number): { buy: number; sell: number; n: number } | null {
  const r = db().prepare('select sum(buy_ntl) b, sum(sell_ntl) s, sum(n) n from perps_trade_min where coin = ? and minute >= ? and minute < ?').get(coin, fromSec, toSec) as { b: number | null; s: number | null; n: number | null };
  return r.n === null ? null : { buy: r.b ?? 0, sell: r.s ?? 0, n: r.n };
}
