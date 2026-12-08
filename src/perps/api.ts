/**
 * Read-only client for the public Hyperliquid info API (POST /info, no keys)
 * and the public leaderboard file. Polite:
 * - every request goes through src/hl/http.ts (a minimum gap per host, back-off
 *   after a 429 or errors, a timeout);
 * - on top, a weight budget per minute: Hyperliquid allows 1200 weight a
 *   minute per IP; this process stays under WEIGHT_PER_MIN (half of it), using
 *   the documented weights (most info calls 20, a few 2, plus 1 per 60 candles
 *   or per 20 funding rows returned).
 * Never throws: failures come back as null and are logged by the caller.
 */
import { getJson } from '../hl/http.js';
import { errMsg, logger } from '../log.js';
import type { Candle } from './outcome.js';

const log = logger('perps-api');

export const INFO_URL = 'https://api.hyperliquid.xyz/info';
export const LEADERBOARD_URL = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
export const WEIGHT_PER_MIN = 600;

export interface Universe {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated?: boolean;
  isDelisted?: boolean;
}

export interface AssetCtx {
  funding: string;
  openInterest: string;
  prevDayPx: string;
  dayNtlVlm: string;
  premium: string | null;
  oraclePx: string;
  markPx: string;
  midPx?: string | null;
}

export interface RawCandle {
  t: number;
  T: number;
  s: string;
  i: string;
  o: string;
  c: string;
  h: string;
  l: string;
  v: string;
  n: number;
}

export interface FundingRow {
  coin: string;
  fundingRate: string;
  premium: string;
  time: number;
}

export interface ClearinghousePosition {
  coin: string;
  szi: string;
  leverage: { type: string; value: number };
  entryPx: string | null;
  positionValue: string;
  unrealizedPnl: string;
  liquidationPx: string | null;
  marginUsed: string;
}

export interface ClearinghouseState {
  marginSummary: { accountValue: string; totalNtlPos: string; totalMarginUsed: string };
  withdrawable: string;
  assetPositions: Array<{ type: string; position: ClearinghousePosition }>;
  time: number;
}

export function isFreshAccountState(state: ClearinghouseState | null, atMs: number): state is ClearinghouseState {
  return !!state && Number.isFinite(state.time) && Math.abs(atMs - state.time) <= 120_000 &&
    Array.isArray(state.assetPositions) && state.assetPositions.every((row) => {
      const p = row?.position;
      return !!p && typeof p.coin === 'string' && p.coin.length > 0 && typeof p.szi === 'string' &&
        /^-?\d+(?:\.\d+)?$/.test(p.szi) && Number.isFinite(Number(p.szi));
    });
}

export interface OpenOrder {
  coin: string;
  oid: number;
  side: 'A' | 'B';
  sz: string;
  limitPx: string;
  isTrigger?: boolean;
  triggerPx?: string;
  orderType?: string;
  reduceOnly?: boolean;
  isPositionTpsl?: boolean;
  timestamp: number;
}

export interface UserFill {
  coin: string;
  px: string;
  sz: string;
  side: 'A' | 'B';
  time: number;
  dir: string;
  closedPnl: string;
  oid: number;
  fee: string;
  tid: number;
  crossed: boolean;
}

export interface UserFunding {
  time: number;
  delta: { type: string; coin: string; usdc: string; szi: string; fundingRate: string };
}

// ---------------------------------------------------------------------------
// weight budget

let spent: Array<{ at: number; w: number }> = [];
let sleeper = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let clock = (): number => Date.now();

/** Tests only. */
export function setPerpsApiTestHooks(h: { sleep?: (ms: number) => Promise<void>; now?: () => number } | null): void {
  spent = [];
  sleeper = h?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  clock = h?.now ?? Date.now;
}

async function budget(w: number): Promise<void> {
  for (;;) {
    const now = clock();
    spent = spent.filter((s) => now - s.at < 60_000);
    const used = spent.reduce((a, s) => a + s.w, 0);
    if (used + w <= WEIGHT_PER_MIN || spent.length === 0) {
      spent.push({ at: now, w });
      return;
    }
    await sleeper(Math.max(250, 60_000 - (now - spent[0]!.at)));
  }
}

/** Weight already used in the last minute (for /status). */
export function weightLastMinute(): number {
  const now = clock();
  return spent.filter((s) => now - s.at < 60_000).reduce((a, s) => a + s.w, 0);
}

async function info<T>(body: Record<string, unknown>, weight: number): Promise<T | null> {
  await budget(weight);
  const r = await getJson<T>(INFO_URL, { method: 'POST', json: body });
  if (!r.ok) {
    log.warn('info request failed', { type: String(body.type), reason: r.reason });
    return null;
  }
  return r.body;
}

// ---------------------------------------------------------------------------
// calls

export async function metaAndAssetCtxs(): Promise<{ universe: Universe[]; ctxs: AssetCtx[] } | null> {
  const r = await info<[{ universe: Universe[] }, AssetCtx[]]>({ type: 'metaAndAssetCtxs' }, 20);
  if (!Array.isArray(r) || !Array.isArray(r[0]?.universe) || !Array.isArray(r[1])) return null;
  return { universe: r[0].universe, ctxs: r[1] };
}

export function toCandle(c: RawCandle): Candle | null {
  const x = { t: Number(c.t), o: Number(c.o), h: Number(c.h), l: Number(c.l), c: Number(c.c), v: Number(c.v), n: Number(c.n) };
  return Number.isFinite(x.t) && x.c > 0 && x.h > 0 && x.l > 0 ? x : null;
}

export async function candles(coin: string, interval: '1m' | '5m' | '15m' | '1h', startTime: number, endTime: number): Promise<Candle[] | null> {
  const ms = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000 }[interval];
  const expected = Math.max(1, Math.ceil((endTime - startTime) / ms));
  const r = await info<RawCandle[]>({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } }, 20 + Math.ceil(expected / 60));
  if (!Array.isArray(r)) return null;
  return r.map(toCandle).filter((c): c is Candle => c !== null).sort((a, b) => a.t - b.t);
}

export async function fundingHistory(coin: string, startTime: number, endTime?: number): Promise<FundingRow[] | null> {
  const body: Record<string, unknown> = { type: 'fundingHistory', coin, startTime };
  if (endTime !== undefined) body.endTime = endTime;
  const hours = Math.ceil(((endTime ?? clock()) - startTime) / 3_600_000);
  const r = await info<FundingRow[]>(body, 20 + Math.ceil(Math.min(500, Math.max(0, hours)) / 20));
  return Array.isArray(r) ? r : null;
}

export async function clearinghouseState(user: string): Promise<ClearinghouseState | null> {
  const r = await info<ClearinghouseState>({ type: 'clearinghouseState', user }, 2);
  return r && Array.isArray(r.assetPositions) ? r : null;
}

export async function frontendOpenOrders(user: string): Promise<OpenOrder[] | null> {
  const r = await info<OpenOrder[]>({ type: 'frontendOpenOrders', user }, 20);
  return Array.isArray(r) ? r : null;
}

export async function userFillsByTime(user: string, startTime: number): Promise<UserFill[] | null> {
  const r = await info<UserFill[]>({ type: 'userFillsByTime', user, startTime, aggregateByTime: true }, 20 + 5);
  return Array.isArray(r) ? r : null;
}

export async function userFunding(user: string, startTime: number): Promise<UserFunding[] | null> {
  const r = await info<UserFunding[]>({ type: 'userFunding', user, startTime }, 20 + 5);
  return Array.isArray(r) ? r : null;
}

export interface LeaderRow {
  address: string;
  accountUsd: number;
  weekVolume: number;
}

/**
 * The public leaderboard (about 40 MB of JSON): only the rows with a big
 * account that traded in the last week are kept, largest first.
 */
export async function leaderboard(minAccountUsd: number, limit: number): Promise<LeaderRow[] | null> {
  try {
    await budget(20);
    const res = await fetch(LEADERBOARD_URL, { headers: { accept: 'application/json', 'user-agent': 'elyscope-signals/0.1' }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) {
      log.warn('leaderboard failed', { status: res.status });
      return null;
    }
    const body = (await res.json()) as { leaderboardRows?: Array<{ ethAddress: string; accountValue: string; windowPerformances: Array<[string, { vlm: string }]> }> };
    const rows = Array.isArray(body.leaderboardRows) ? body.leaderboardRows : [];
    const out: LeaderRow[] = [];
    for (const r of rows) {
      const accountUsd = Number(r.accountValue);
      const week = Array.isArray(r.windowPerformances) ? r.windowPerformances.find((w) => w[0] === 'week') : undefined;
      const weekVolume = Number(week?.[1]?.vlm);
      if (!/^0x[0-9a-fA-F]{40}$/.test(r.ethAddress) || !(accountUsd >= minAccountUsd) || !(weekVolume > 0)) continue;
      out.push({ address: r.ethAddress.toLowerCase(), accountUsd, weekVolume });
    }
    out.sort((a, b) => b.accountUsd - a.accountUsd);
    return out.slice(0, limit);
  } catch (e) {
    log.warn('leaderboard failed', { error: errMsg(e) });
    return null;
  }
}
