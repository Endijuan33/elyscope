/**
 * SQD Network portal, dataset `hyperliquid-fills` (every HyperCore fill since
 * block 750000000, served in real time): the fills of the tracked whale
 * wallets, history and live, counted per coin and minute (perps_whale_flow,
 * source 'sqd'). Reuses the portal helper of src/copy/sqd.ts (the optional
 * SQD_API_KEY stays out of every log line).
 *
 * What the fills have: user, coin, px, sz, side (B buy, A sell), time, dir
 * (Open Long, Close Short, Long > Short ...), crossed, closedPnl, fee. What they
 * do not have: a liquidation flag (checked against the portal's schema and
 * with a filter on liquidation directions), so past liquidations cannot be read
 * from SQD; whale flow can.
 *
 * Polite: one request at a time, a pause between requests, the portal's
 * Retry-After honoured after a 429 or 529 (overloaded), with a growing back-off.
 * A stream answer may stop before toBlock: the caller continues after the last
 * block it got.
 */
import { gunzipSync } from 'node:zlib';
import { sqdUrl } from '../copy/sqd.js';
import { db } from '../db.js';
import { errMsg, logger } from '../log.js';

const log = logger('perps-sqd');

export const SQD_DATASET = 'hyperliquid-fills';
export const SQD_START_BLOCK = 750_000_000;

export interface SqdFill {
  user: string;
  coin: string;
  px: number;
  sz: number;
  side: 'A' | 'B';
  time: number;
}

export interface SqdChunk {
  fills: SqdFill[];
  /** Last block in the answer (null when the answer had none). */
  lastBlock: number | null;
  lastTime: number | null;
}

export type SqdResult = { ok: true; chunk: SqdChunk } | { ok: false; reason: string; retryAfterMs: number | null };

/** Parses the portal's JSON lines (one block per line). */
export function parseSqdLines(text: string): SqdChunk {
  const fills: SqdFill[] = [];
  let lastBlock: number | null = null;
  let lastTime: number | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let b: { header?: { number?: number; timestamp?: number }; fills?: Array<Record<string, unknown>> };
    try {
      b = JSON.parse(line) as typeof b;
    } catch {
      continue;
    }
    if (typeof b.header?.number === 'number') lastBlock = b.header.number;
    if (typeof b.header?.timestamp === 'number') lastTime = b.header.timestamp;
    for (const f of b.fills ?? []) {
      const px = Number(f.px);
      const sz = Number(f.sz);
      const user = typeof f.user === 'string' ? f.user.toLowerCase() : '';
      const coin = typeof f.coin === 'string' ? f.coin : '';
      if (!user || !coin || !(px > 0) || !(sz > 0) || (f.side !== 'A' && f.side !== 'B')) continue;
      fills.push({ user, coin, px, sz, side: f.side, time: Number(f.time) || b.header?.timestamp || 0 });
    }
  }
  return { fills, lastBlock, lastTime };
}

let blockedUntil = 0;
let failures = 0;

/** One stream request for the fills of `users` from fromBlock (to toBlock, or the head). Never throws. */
export async function streamFills(fromBlock: number, toBlock: number | null, users: string[], fetchFn: typeof fetch = fetch): Promise<SqdResult> {
  if (Date.now() < blockedUntil) return { ok: false, reason: 'backing off', retryAfterMs: blockedUntil - Date.now() };
  const body: Record<string, unknown> = {
    type: 'hyperliquidFills',
    fromBlock,
    fields: { block: { number: true, timestamp: true }, fill: { user: true, coin: true, px: true, sz: true, side: true, time: true } },
    fills: [{ user: users.map((u) => u.toLowerCase()) }],
  };
  if (toBlock !== null) body.toBlock = toBlock;
  try {
    const res = await fetchFn(sqdUrl(`/datasets/${SQD_DATASET}/stream`), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip', 'user-agent': 'elyscope-signals/0.1' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status === 429 || res.status === 529 || res.status === 503) {
      failures++;
      const ra = Number(res.headers.get('retry-after'));
      const wait = Math.min(600_000, Math.max(Number.isFinite(ra) ? ra * 1000 : 0, 10_000 * 2 ** Math.min(failures - 1, 5)));
      blockedUntil = Date.now() + wait;
      return { ok: false, reason: `portal busy (HTTP ${res.status})`, retryAfterMs: wait };
    }
    if (res.status === 204) return { ok: true, chunk: { fills: [], lastBlock: null, lastTime: null } };
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}`, retryAfterMs: null };
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    failures = 0;
    return { ok: true, chunk: parseSqdLines(text) };
  } catch (e) {
    failures++;
    blockedUntil = Date.now() + Math.min(600_000, 10_000 * 2 ** Math.min(failures - 1, 5));
    return { ok: false, reason: `network: ${errMsg(e)}`, retryAfterMs: null };
  }
}

/** The dataset head (block number), or null. */
export async function sqdHead(fetchFn: typeof fetch = fetch): Promise<number | null> {
  try {
    const res = await fetchFn(sqdUrl(`/datasets/${SQD_DATASET}/head`), { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const b = (await res.json()) as { number?: number };
    return typeof b.number === 'number' ? b.number : null;
  } catch (e) {
    log.warn('sqd head not readable', { error: errMsg(e) });
    return null;
  }
}

export interface FlowBucket {
  coin: string;
  minute: number;
  buy: number;
  sell: number;
  n: number;
}

/** Counts fills per coin and minute (seconds): what the tracked wallets bought and sold. Perp coins only. */
export function flowBuckets(fills: SqdFill[], perpCoins: ReadonlySet<string> | null): FlowBucket[] {
  const m = new Map<string, FlowBucket>();
  for (const f of fills) {
    if (perpCoins ? !perpCoins.has(f.coin) : /^[@#]/.test(f.coin)) continue;
    const minute = Math.floor(f.time / 60_000) * 60;
    const k = `${f.coin}|${minute}`;
    const b = m.get(k) ?? { coin: f.coin, minute, buy: 0, sell: 0, n: 0 };
    if (f.side === 'B') b.buy += f.px * f.sz;
    else b.sell += f.px * f.sz;
    b.n++;
    m.set(k, b);
  }
  return [...m.values()];
}

export function saveFlow(buckets: FlowBucket[], source: 'sqd' | 'ws'): void {
  if (!buckets.length) return;
  const st = db().prepare(
    `insert into perps_whale_flow (coin, minute, source, buy_ntl, sell_ntl, n) values (?, ?, ?, ?, ?, ?)
     on conflict (coin, minute, source) do update set buy_ntl = buy_ntl + excluded.buy_ntl, sell_ntl = sell_ntl + excluded.sell_ntl, n = n + excluded.n`,
  );
  db().transaction(() => {
    for (const b of buckets) st.run(b.coin, b.minute, source, b.buy, b.sell, b.n);
  })();
}

/** Net whale flow (bought minus sold, USD) of a coin between two times, from one source. Null when there is no row at all. */
export function netFlow(coin: string, fromSec: number, toSec: number, source: 'sqd' | 'ws'): number {
  const r = db().prepare('select coalesce(sum(buy_ntl - sell_ntl), 0) s from perps_whale_flow where coin = ? and minute >= ? and minute < ? and source = ?').get(coin, fromSec, toSec, source) as { s: number };
  return r.s;
}
