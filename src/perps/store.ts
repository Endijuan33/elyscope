/**
 * SQLite access for the perps tables (src/db.ts PERPS_TABLES). Small typed
 * helpers; every writer is idempotent where it can be.
 */
import { db, now } from '../db.js';
import type { AssetCtx, Universe } from './api.js';
import type { Outcome } from './outcome.js';
import type { Direction } from './score.js';

export interface CtxRow {
  coin: string;
  asset: number;
  sz_decimals: number;
  max_leverage: number | null;
  mark_px: number | null;
  oracle_px: number | null;
  mid_px: number | null;
  open_interest: number | null;
  prev_day_px: number | null;
  day_ntl_vlm: number | null;
  funding: number | null;
  premium: number | null;
  updated_at: number;
}

export interface CallRow {
  id: number;
  coin: string;
  hour_at: number;
  direction: Direction;
  score: number;
  momentum: number;
  whale_flow: number;
  band: string;
  reasons: string;
  raw_json: string;
  context_json: string | null;
  entry_px: number;
  entry_at: number;
  trade: 'signal' | 'trade';
  price_1h: number | null;
  price_4h: number | null;
  price_24h: number | null;
  move_1h: number | null;
  move_4h: number | null;
  move_24h: number | null;
  max_fav: number | null;
  max_adv: number | null;
  hit: number | null;
  outcome_at: number | null;
  done: number;
}

export interface PositionRow {
  id: number;
  call_id: number;
  coin: string;
  direction: Direction;
  dry_run: number;
  status: 'opening' | 'open' | 'closed' | 'failed';
  margin_usd: number;
  leverage: number;
  size: number | null;
  remaining_size?: number | null;
  entry_px: number | null;
  opened_at: number | null;
  sl_px: number | null;
  tp_px: number | null;
  sl_oid: number | null;
  tp_oid: number | null;
  exit_px: number | null;
  exit_reason: string | null;
  closed_at: number | null;
  fees_usd: number | null;
  funding_usd: number | null;
  pnl_usd: number | null;
  note: string | null;
  created_at: number;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Stores the latest asset contexts (main perp dex, delisted coins left out). */
export function saveCtxs(universe: Universe[], ctxs: AssetCtx[], at = now()): number {
  const st = db().prepare(
    `insert into perps_ctx (coin, asset, sz_decimals, max_leverage, mark_px, oracle_px, mid_px, open_interest, prev_day_px, day_ntl_vlm, funding, premium, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (coin) do update set asset = excluded.asset, sz_decimals = excluded.sz_decimals, max_leverage = excluded.max_leverage,
       mark_px = excluded.mark_px, oracle_px = excluded.oracle_px, mid_px = excluded.mid_px, open_interest = excluded.open_interest,
       prev_day_px = excluded.prev_day_px, day_ntl_vlm = excluded.day_ntl_vlm, funding = excluded.funding, premium = excluded.premium,
       updated_at = excluded.updated_at`,
  );
  let n = 0;
  db().transaction(() => {
    universe.forEach((u, i) => {
      const c = ctxs[i];
      if (!c || u.isDelisted) return;
      st.run(u.name, i, u.szDecimals, u.maxLeverage ?? null, num(c.markPx), num(c.oraclePx), num(c.midPx), num(c.openInterest), num(c.prevDayPx), num(c.dayNtlVlm), num(c.funding), num(c.premium), at);
      n++;
    });
    // Delisted or gone: drop, so they are never scored or traded.
    const live = new Set(universe.filter((u, i) => !u.isDelisted && ctxs[i]).map((u) => u.name));
    for (const r of db().prepare('select coin from perps_ctx').all() as Array<{ coin: string }>) {
      if (!live.has(r.coin)) db().prepare('delete from perps_ctx where coin = ?').run(r.coin);
    }
  })();
  return n;
}

export function getCtx(coin: string): CtxRow | undefined {
  return db().prepare('select * from perps_ctx where coin = ?').get(coin) as CtxRow | undefined;
}

/** The top N coins by 24 h notional volume with a known volume. */
export function topCoins(n: number): string[] {
  return (db().prepare('select coin from perps_ctx where day_ntl_vlm is not null order by day_ntl_vlm desc limit ?').all(n) as Array<{ coin: string }>).map((r) => r.coin);
}

export function saveFunding(coin: string, rows: Array<{ time: number; rate: number; premium: number | null }>): void {
  const st = db().prepare('insert or ignore into perps_funding (coin, time, rate, premium) values (?, ?, ?, ?)');
  db().transaction(() => {
    for (const r of rows) if (Number.isFinite(r.rate)) st.run(coin, r.time, r.rate, r.premium);
  })();
}

export function fundingBetween(coin: string, fromMs: number, toMs: number): Array<{ time: number; rate: number }> {
  return db().prepare('select time, rate from perps_funding where coin = ? and time > ? and time <= ? order by time').all(coin, fromMs, toMs) as Array<{ time: number; rate: number }>;
}

export function lastFundingTime(coin: string): number | null {
  const r = db().prepare('select max(time) t from perps_funding where coin = ?').get(coin) as { t: number | null };
  return r.t;
}

// ---------------------------------------------------------------------------
// calls

export interface NewCall {
  coin: string;
  hourAt: number;
  direction: Direction;
  score: number;
  momentum: number;
  whaleFlow: number;
  band: string;
  reasons: string[];
  raw: unknown;
  context: unknown;
  entryPx: number;
  entryAt: number;
  trade: 'signal' | 'trade';
}

/** Inserts a call once per coin and hour. Null when that coin hour already has one. */
export function insertCall(c: NewCall): number | null {
  const r = db()
    .prepare(
      `insert into perps_calls (coin, hour_at, direction, score, momentum, whale_flow, band, reasons, raw_json, context_json, entry_px, entry_at, trade)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (coin, hour_at) do nothing`,
    )
    .run(c.coin, c.hourAt, c.direction, c.score, c.momentum, c.whaleFlow, c.band, JSON.stringify(c.reasons), JSON.stringify(c.raw), c.context === null ? null : JSON.stringify(c.context), c.entryPx, c.entryAt, c.trade);
  return r.changes === 1 ? Number(r.lastInsertRowid) : null;
}

export function getCall(id: number): CallRow | undefined {
  return db().prepare('select * from perps_calls where id = ?').get(id) as CallRow | undefined;
}

export function lastCallAt(coin: string): number | null {
  return (db().prepare('select max(entry_at) t from perps_calls where coin = ?').get(coin) as { t: number | null }).t;
}

export function callsSince(sinceSec: number): number {
  return (db().prepare('select count(*) n from perps_calls where entry_at > ?').get(sinceSec) as { n: number }).n;
}

export function openCalls(): CallRow[] {
  return db().prepare('select * from perps_calls where done = 0 order by entry_at').all() as CallRow[];
}

export function saveOutcome(id: number, o: Outcome, at = now()): void {
  db()
    .prepare(
      `update perps_calls set price_1h = ?, price_4h = ?, price_24h = ?, move_1h = ?, move_4h = ?, move_24h = ?, max_fav = ?, max_adv = ?,
         hit = ?, done = ?, outcome_at = ? where id = ?`,
    )
    .run(o.price1h, o.price4h, o.price24h, o.move1hPct, o.move4hPct, o.move24hPct, o.maxFavPct, o.maxAdvPct, o.hit === null ? null : o.hit ? 1 : 0, o.done ? 1 : 0, at, id);
}

// ---------------------------------------------------------------------------
// positions

export function openPositions(dryRun?: boolean): PositionRow[] {
  return db()
    .prepare(`select * from perps_positions where status in ('opening', 'open') ${dryRun === undefined ? '' : 'and dry_run = ?'} order by id`)
    .all(...(dryRun === undefined ? [] : [dryRun ? 1 : 0])) as PositionRow[];
}

export function getPosition(id: number): PositionRow | undefined {
  return db().prepare('select * from perps_positions where id = ?').get(id) as PositionRow | undefined;
}

export function positionForCall(callId: number): PositionRow | undefined {
  return db().prepare('select * from perps_positions where call_id = ?').get(callId) as PositionRow | undefined;
}

export interface IocAttempt {
  at: number;
  status: 'sent' | 'unknown' | 'ok';
  expires_at_ms: number | null;
  filled_sz: number | null;
}

export function latestIocAttempt(positionId: number, kind: 'open' | 'close'): IocAttempt | undefined {
  return db().prepare(
    `select at, status, expires_at_ms, filled_sz from perps_orders
     where position_id = ? and kind = ? and dry_run = 0 and status in ('sent', 'unknown', 'ok') order by id desc limit 1`,
  ).get(positionId, kind) as IocAttempt | undefined;
}

/** Realized result (USD) of positions closed since `sinceSec` in this mode. */
export function realizedSince(sinceSec: number, dryRun: boolean): number | null {
  const r = db().prepare(`select coalesce(sum(pnl_usd), 0) s, count(*) - count(pnl_usd) unknown
    from perps_positions where status = 'closed' and closed_at >= ? and dry_run = ?`).get(sinceSec, dryRun ? 1 : 0) as { s: number; unknown: number };
  return r.unknown ? null : r.s;
}

export function updatePosition(id: number, fields: Partial<Omit<PositionRow, 'id'>>): void {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  for (const k of keys) if (!/^[a-z_0-9]+$/.test(k)) throw new Error('bad column');
  db()
    .prepare(`update perps_positions set ${keys.map((k) => `${k} = ?`).join(', ')} where id = ?`)
    .run(...keys.map((k) => (fields as Record<string, unknown>)[k] as never), id);
}

export function kvPerps(): { heartbeat: number | null; lastHour: number | null; lastError: string | null } {
  const g = (k: string): string | undefined => (db().prepare('select v from kv where k = ?').get(k) as { v: string } | undefined)?.v;
  const hb = g('perps:heartbeat');
  const lh = g('perps:last_hour');
  return { heartbeat: hb ? Number(hb) : null, lastHour: lh ? Number(lh) : null, lastError: g('perps:last_error') ?? null };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The total of closed positions per mode (for the website and /status). Results not known yet are counted apart, never as 0. */
export function perpsTotals(dryRun: boolean): { closed: number; wins: number; losses: number; unknown: number; pnlUsd: number | null } {
  const r = db()
    .prepare(
      `select count(*) n, sum(case when pnl_usd > 0 then 1 else 0 end) w, sum(case when pnl_usd <= 0 then 1 else 0 end) l,
         sum(case when pnl_usd is null then 1 else 0 end) u, sum(pnl_usd) s
       from perps_positions where status = 'closed' and dry_run = ?`,
    )
    .get(dryRun ? 1 : 0) as { n: number; w: number | null; l: number | null; u: number | null; s: number | null };
  return { closed: r.n, wins: r.w ?? 0, losses: r.l ?? 0, unknown: r.u ?? 0, pnlUsd: r.s === null ? null : round2(r.s) };
}
