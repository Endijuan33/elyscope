/**
 * THE perps order function: the only code in this repo that signs or sends a
 * Hyperliquid /exchange action (src/sender.ts stays the only one for Elysium).
 * A test asserts that the exchange URL, signL1Action and the PERPS key appear
 * nowhere else.
 *
 * Callers never pass a price, a size or a raw action: they name what they
 * want (open the position of a call, place its stop, close it ...) and this
 * function builds the action itself from the stored rows, config/perps.json
 * and the latest mark price. Every attempt is written to perps_orders (refused,
 * simulated, sent, ok, error, unknown) before anything leaves the machine.
 *
 * Checks, the first failure refuses:
 *   1. config/perps.json loads and validates (fail closed).
 *   2. KILL file: blocks every action except placing a protective stop (a
 *      reduce-only trigger that only shrinks a position). KILL does NOT
 *      flatten: positions keep their exchange-side stop and take profit, which
 *      still fire on the exchange. Only a human removes KILL.
 *   3. PAUSED: blocks opening (and the leverage set before it). Stops, take
 *      profits, closes and cancels stay allowed, so positions can be managed.
 *   4. open: trading.enabled, the call exists, is recent and was POSTED first
 *      (the "perps:call:<id>" Telegram row), its side and band are in
 *      trading.trade, no open position on that coin, open positions below
 *      maxOpenPositions, the daily loss stop, margin = marginUsd and leverage =
 *      trading.leverage exactly (isolated), a fresh mark price (at most 2
 *      minutes old), the IOC limit price within maxSlippagePct of the mark,
 *      a notional of at least the exchange minimum ($10), and in live mode the
 *      account's withdrawable USDC covering the margin.
 *   5. stop / take_profit: reduce-only trigger orders (market when triggered)
 *      for the position's own size and side, at the entry -/+ the configured
 *      distance.
 *   6. close: reduce-only IOC for the position's size; cancel: only the stop
 *      and take profit order ids this function placed for that position.
 *   7. Live only if PERPS_DRY_RUN=false at startup AND PERPS_DRY_RUN=false in
 *      .env right now, the PERPS key is held, the account address is set and
 *      KILL is absent (or the stop exception). Otherwise the action is
 *      recorded as 'simulated': a fill at the mark, nothing is sent.
 *
 * Signing: an API wallet (agent key, role PERPS) approved by the perps
 * account. It can place and cancel orders for that account; it cannot
 * withdraw or transfer. The key is read from the held roles (src/env.ts), never
 * logged, never stored, never returned.
 */
import { readFileSync } from 'node:fs';
import { config } from '../config.js';
import { db, now, toJson } from '../db.js';
import { ENV_PATH, heldPrivateKey } from '../env.js';
import { errMsg, logger } from '../log.js';
import { isKilled, isPaused } from '../state.js';
import { clearinghouseState, isFreshAccountState } from './api.js';
import { bandTraded, loadPerps, type PerpsConfig } from './config.js';
import { signL1Action } from './sign.js';
import { getCall, getCtx, getPosition, openPositions, realizedSince, type CtxRow, type PositionRow } from './store.js';
import { cancelAction, limitOrderWire, orderAction, roundPerpPrice, roundSizeDown, triggerOrderWire, updateLeverageAction } from './wire.js';

const log = logger('perps-exchange');

export const EXCHANGE_URL = 'https://api.hyperliquid.xyz/exchange';
/** Hyperliquid's minimum order value. */
export const MIN_NOTIONAL_USD = 10;
/** A mark price older than this is not traded on. */
export const MAX_MARK_AGE_SEC = 120;
/** A call older than this does not open a position any more. */
export const MAX_CALL_AGE_SEC = 900;
/** Worst fill accepted for a triggered stop or take profit, beyond the trigger price (they must fill). */
export const TRIGGER_SLIPPAGE_PCT = 5;
/** Keep a timed-out IOC from executing after the watcher reconciles and retries. */
export const IOC_LIFETIME_MS = 30_000;

export type PerpsRequest =
  | { kind: 'leverage'; positionId: number }
  | { kind: 'open'; positionId: number }
  | { kind: 'stop'; positionId: number }
  | { kind: 'take_profit'; positionId: number }
  | { kind: 'close'; positionId: number }
  | { kind: 'cancel'; positionId: number; oid: number };

export interface PerpsResult {
  ok: boolean;
  status: 'refused' | 'simulated' | 'ok' | 'error' | 'unknown';
  dryRun: boolean;
  reason?: string;
  orderRowId: number | null;
  oid?: number | null;
  avgPx?: number | null;
  filledSz?: number | null;
}

// ---------------------------------------------------------------------------
// live switch

/** Live only if PERPS_DRY_RUN=false at startup AND in .env right now, the key and account are set, and no KILL. */
export function perpsLiveAllowedNow(opts: { ignoreKill?: boolean } = {}): boolean {
  if (config.perps.dryRun) return false;
  if (!opts.ignoreKill && isKilled()) return false;
  if (!heldPrivateKey('PERPS') || !config.perps.account) return false;
  try {
    const m = readFileSync(ENV_PATH, 'utf8').match(/^\s*PERPS_DRY_RUN\s*=\s*["']?([A-Za-z]+)/m);
    return !!m && m[1]!.toLowerCase() === 'false';
  } catch {
    return false;
  }
}

/** What /status shows for the order mode (written to kv by the service). */
export function perpsModeText(): string {
  if (config.perps.dryRun) return 'simulated (PERPS_DRY_RUN is not false)';
  if (!config.perps.account) return 'simulated (PERPS_ACCOUNT_ADDRESS not set)';
  if (!heldPrivateKey('PERPS')) return 'simulated (no PERPS key in this process)';
  if (isKilled()) return 'KILL set: no new orders, exchange stops stay in place';
  return perpsLiveAllowedNow() ? 'LIVE' : 'simulated (PERPS_DRY_RUN in .env is not false)';
}

// ---------------------------------------------------------------------------
// ledger

function record(kind: string, positionId: number | null, coin: string | null, dryRun: boolean, status: string, reason: string | null, request: unknown, response: unknown = null, fill: { oid?: number | null; avgPx?: number | null; filledSz?: number | null } = {}, expiresAt: number | null = null): number {
  const r = db()
    .prepare(
      `insert into perps_orders (at, kind, position_id, coin, dry_run, status, reason, request_json, response_json, oid, avg_px, filled_sz, expires_at_ms)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(now(), kind, positionId, coin, dryRun ? 1 : 0, status, reason, request === null ? null : toJson(request), response === null ? null : toJson(response), fill.oid ?? null, fill.avgPx ?? null, fill.filledSz ?? null, expiresAt);
  return Number(r.lastInsertRowid);
}

function updateOrder(id: number, status: string, reason: string | null, response: unknown, fill: { oid?: number | null; avgPx?: number | null; filledSz?: number | null } = {}): void {
  db()
    .prepare('update perps_orders set status = ?, reason = ?, response_json = ?, oid = ?, avg_px = ?, filled_sz = ? where id = ?')
    .run(status, reason, response === null ? null : toJson(response), fill.oid ?? null, fill.avgPx ?? null, fill.filledSz ?? null, id);
}

// ---------------------------------------------------------------------------
// building and checking

interface Built {
  action: unknown;
  /** What a simulated fill looks like (dry run). */
  sim: { oid: number | null; avgPx: number | null; filledSz: number | null };
}

type Verdict = { ok: true; built: Built } | { ok: false; reason: string };
const no = (reason: string): Verdict => ({ ok: false, reason });

function freshCtx(coin: string, nowSec: number): CtxRow | string {
  const c = getCtx(coin);
  if (!c) return `no market data for ${coin}`;
  if (c.mark_px === null || !(c.mark_px > 0)) return `mark price of ${coin} unknown`;
  if (nowSec - c.updated_at > MAX_MARK_AGE_SEC) return `mark price of ${coin} is ${nowSec - c.updated_at} s old`;
  return c;
}

function dayStartSec(nowSec: number): number {
  return nowSec - (nowSec % 86400);
}

/** Expected protective prices of a position from its entry. */
export function protectivePrices(direction: 'long' | 'short', entry: number, cfg: PerpsConfig['trading'], szDecimals: number): { stop: number; take: number } {
  const s = direction === 'long' ? 1 : -1;
  return {
    stop: roundPerpPrice(entry * (1 - (s * cfg.stopLossPct) / 100), szDecimals),
    take: roundPerpPrice(entry * (1 + (s * cfg.takeProfitPct) / 100), szDecimals),
  };
}

let simOid = 0;

function check(req: PerpsRequest, pos: PositionRow, cfg: PerpsConfig, dryRun: boolean, nowSec: number): Verdict {
  const t = cfg.trading;
  const isBuy = pos.direction === 'long';
  const sizeLeft = pos.remaining_size ?? pos.size ?? 0;
  switch (req.kind) {
    case 'leverage':
    case 'open': {
      if (!t.enabled) return no('trading is switched off in config/perps.json');
      if (pos.status !== 'opening') return no(`position is ${pos.status}, not opening`);
      if (pos.margin_usd !== t.marginUsd) return no(`margin ${pos.margin_usd} is not the configured ${t.marginUsd}`);
      if (pos.leverage !== t.leverage) return no(`leverage ${pos.leverage} is not the configured ${t.leverage}`);
      const call = getCall(pos.call_id);
      if (!call) return no('no stored call for this position');
      if (call.coin !== pos.coin || call.direction !== pos.direction) return no('position does not match its call');
      if (!bandTraded(cfg, call.direction, call.band)) return no(`${call.direction} ${call.band} is not a traded band`);
      if (nowSec - call.entry_at > MAX_CALL_AGE_SEC) return no('the call is too old to open now');
      // A live order needs a real (not printed) post of its call; a simulated one any post.
      const posted = db()
        .prepare(`select id from posts where kind = 'perps' and ref = ? and channel = 'telegram' ${dryRun ? '' : 'and dry_run = 0'} limit 1`)
        .get(`perps:call:${call.id}`);
      if (!posted) return no(dryRun ? 'the call was not posted yet: the call goes out first' : 'no live post of the call: the call must go out before the order');
      const ctx = freshCtx(pos.coin, nowSec);
      if (typeof ctx === 'string') return no(ctx);
      if (req.kind === 'leverage') {
        if (ctx.max_leverage !== null && t.leverage > ctx.max_leverage) return no(`${pos.coin} allows at most ${ctx.max_leverage}x`);
        return { ok: true, built: { action: updateLeverageAction(ctx.asset, false, t.leverage), sim: { oid: null, avgPx: null, filledSz: null } } };
      }
      const others = openPositions(dryRun).filter((p) => p.id !== pos.id && (!dryRun || p.status !== 'opening'));
      if (others.some((p) => p.coin === pos.coin)) return no(`already a position on ${pos.coin}`);
      if (others.length >= t.maxOpenPositions) return no(`max open positions (${t.maxOpenPositions}) reached`);
      const lost = realizedSince(dayStartSec(nowSec), dryRun);
      if (lost === null) return no('daily loss unknown: a closed position still has unknown PnL');
      if (lost <= t.dailyLossStopUsd) return no(`daily loss stop: ${lost.toFixed(2)} USD today`);
      const mark = ctx.mark_px!;
      const size = roundSizeDown((t.marginUsd * t.leverage) / mark, ctx.sz_decimals);
      if (!(size > 0) || size * mark < MIN_NOTIONAL_USD) return no(`size ${size} ${pos.coin} is below the $${MIN_NOTIONAL_USD} minimum`);
      if (size * mark > t.marginUsd * t.leverage * 1.001) return no('size above margin x leverage');
      const px = roundPerpPrice(mark * (1 + ((isBuy ? 1 : -1) * t.maxSlippagePct) / 100), ctx.sz_decimals);
      if (Math.abs(px / mark - 1) * 100 > t.maxSlippagePct * 1.01) return no('limit price outside the slippage cap');
      return { ok: true, built: { action: orderAction([limitOrderWire(ctx.asset, isBuy, px, size, false, 'Ioc')]), sim: { oid: --simOid, avgPx: mark, filledSz: size } } };
    }
    case 'stop':
    case 'take_profit': {
      if (pos.status !== 'open' || !(sizeLeft > 0) || !(pos.entry_px! > 0)) return no('position is not open with a known size and entry');
      const ctx = getCtx(pos.coin);
      if (!ctx) return no(`no market data for ${pos.coin}`);
      const p = protectivePrices(pos.direction, pos.entry_px!, t, ctx.sz_decimals);
      const trigger = req.kind === 'stop' ? p.stop : p.take;
      // The closing side sells a long and buys a short; the limit is the worst fill accepted once triggered.
      const limit = roundPerpPrice(trigger * (1 + ((isBuy ? -1 : 1) * TRIGGER_SLIPPAGE_PCT) / 100), ctx.sz_decimals);
      const wire = triggerOrderWire(ctx.asset, !isBuy, limit, sizeLeft, trigger, req.kind === 'stop' ? 'sl' : 'tp');
      return { ok: true, built: { action: orderAction([wire]), sim: { oid: --simOid, avgPx: null, filledSz: null } } };
    }
    case 'close': {
      if (pos.status !== 'open' || !(sizeLeft > 0)) return no('position is not open');
      const ctx = freshCtx(pos.coin, nowSec);
      if (typeof ctx === 'string') return no(ctx);
      const mark = ctx.mark_px!;
      // Closing must go through: a wider band than the entry (twice the entry slippage).
      const px = roundPerpPrice(mark * (1 + ((isBuy ? -1 : 1) * t.maxSlippagePct * 2) / 100), ctx.sz_decimals);
      return { ok: true, built: { action: orderAction([limitOrderWire(ctx.asset, !isBuy, px, sizeLeft, true, 'Ioc')]), sim: { oid: --simOid, avgPx: mark, filledSz: sizeLeft } } };
    }
    case 'cancel': {
      if (req.oid !== pos.sl_oid && req.oid !== pos.tp_oid) return no('only this position\'s own stop or take profit can be cancelled');
      const ctx = getCtx(pos.coin);
      if (!ctx) return no(`no market data for ${pos.coin}`);
      return { ok: true, built: { action: cancelAction([{ a: ctx.asset, o: req.oid }]), sim: { oid: req.oid, avgPx: null, filledSz: null } } };
    }
  }
}

// ---------------------------------------------------------------------------
// response parsing

interface ExchangeResponse {
  status?: string;
  response?: { type?: string; data?: { statuses?: Array<Record<string, unknown> | string> } } | string;
}

/** The first order status of an /exchange answer: filled, resting, or an error text. */
export function parseOrderStatus(body: unknown): { ok: boolean; rejected?: boolean; reason?: string; oid?: number | null; avgPx?: number | null; filledSz?: number | null } {
  const b = body as ExchangeResponse | null;
  if (!b || b.status !== 'ok') return { ok: false, rejected: b?.status === 'err', reason: `exchange: ${typeof b?.response === 'string' ? b.response.slice(0, 200) : 'not ok'}` };
  if (typeof b.response !== 'object' || !b.response) return { ok: true };
  if (b.response.type !== 'order') return { ok: true };
  const st = b.response.data?.statuses?.[0];
  if (!st || typeof st === 'string') return st === 'success' ? { ok: true } : { ok: false, reason: `exchange: ${String(st ?? 'no status')}` };
  if (typeof st.error === 'string') return { ok: false, rejected: true, reason: `exchange: ${st.error.slice(0, 200)}` };
  const filled = st.filled as { totalSz?: string; avgPx?: string; oid?: number } | undefined;
  if (filled) return { ok: true, oid: filled.oid ?? null, avgPx: Number(filled.avgPx), filledSz: Number(filled.totalSz) };
  const resting = st.resting as { oid?: number } | undefined;
  if (resting) return { ok: true, oid: resting.oid ?? null, avgPx: null, filledSz: null };
  return { ok: true };
}

/** /exchange cancel answers statuses: ["success"] or [{ error }]. */
function parseCancel(body: unknown, leverage: boolean): { ok: boolean; reason?: string } {
  const b = body as ExchangeResponse | null;
  if (!b || b.status !== 'ok') return { ok: false, reason: 'exchange: not ok' };
  const st = typeof b.response === 'object' ? b.response?.data?.statuses?.[0] : undefined;
  if (st === 'success' || (leverage && typeof b.response === 'object' && b.response?.type === 'default')) return { ok: true };
  return { ok: false, reason: `exchange: ${typeof st === 'object' && st && typeof st.error === 'string' ? st.error : String(st)}` };
}

// ---------------------------------------------------------------------------
// the function

let lastNonce = 0;
function nextNonce(): number {
  lastNonce = Math.max(Date.now(), lastNonce + 1);
  return lastNonce;
}

export interface ExchangeDeps {
  /**
   * Tests only: replaces the network call. Only together with it, `live` and
   * `key` let a test exercise the live path; without `post` they are ignored,
   * so nothing but the real switches can ever send a real order.
   */
  post?: (url: string, body: unknown) => Promise<unknown>;
  live?: boolean;
  key?: `0x${string}`;
  account?: string;
  nowSec?: number;
}

/**
 * Handles one perps action. Never throws. Every attempt is in perps_orders.
 * A 'stop' is allowed under KILL (it only protects an open position).
 */
export async function sendPerps(req: PerpsRequest, deps: ExchangeDeps = {}): Promise<PerpsResult> {
  const nowSec = deps.nowSec ?? now();
  const pos = getPosition(req.positionId);
  const coin = pos?.coin ?? null;
  const protective = req.kind === 'stop';
  const entry = req.kind === 'open' || req.kind === 'leverage';
  const killed = isKilled();
  const testLive = deps.post !== undefined && deps.live === true && (!killed || protective);
  const dryRun = deps.post !== undefined ? !testLive : !perpsLiveAllowedNow({ ignoreKill: protective });
  const refuse = (reason: string): PerpsResult => {
    const id = record(req.kind, req.positionId, coin, dryRun, 'refused', reason, null);
    log.warn('perps action refused', { kind: req.kind, positionId: req.positionId, coin, reason });
    return { ok: false, status: 'refused', dryRun, reason, orderRowId: id };
  };

  let cfg: PerpsConfig;
  try {
    cfg = loadPerps();
  } catch (e) {
    return refuse(`config/perps.json: ${errMsg(e)}`);
  }
  if (!pos) return refuse('no such position');
  if (killed && !protective) return refuse('KILL is set: no new perps orders (exchange stops stay in place)');
  if (entry && isPaused()) return refuse('paused: no new positions');
  if ((pos.dry_run === 1) !== dryRun) return refuse(`position mode (${pos.dry_run ? 'simulated' : 'live'}) does not match the order mode now`);

  const v = check(req, pos, cfg, dryRun, nowSec);
  if (!v.ok) return refuse(v.reason);

  if (dryRun) {
    const id = record(req.kind, pos.id, pos.coin, true, 'simulated', null, v.built.action, null, v.built.sim);
    return { ok: true, status: 'simulated', dryRun: true, orderRowId: id, ...v.built.sim };
  }

  // Live: margin check for an open, then sign and send.
  const account = deps.post ? (deps.account ?? config.perps.account) : config.perps.account;
  const key = deps.post ? (deps.key ?? heldPrivateKey('PERPS')) : heldPrivateKey('PERPS');
  if (!key || !account) return refuse('PERPS key or account not configured');
  if (req.kind === 'open') {
    const st = await clearinghouseState(account!);
    const atMs = deps.nowSec === undefined ? Date.now() : deps.nowSec * 1000;
    if (!isFreshAccountState(st, atMs)) return refuse('account state missing or stale');
    const free = Number(st.withdrawable);
    if (!Number.isFinite(free) || free < cfg.trading.marginUsd * 1.02) return refuse(`account free margin ${Number.isFinite(free) ? free.toFixed(2) : 'unknown'} USD is below ${cfg.trading.marginUsd}`);
    if (st.assetPositions.some(({ position }) => position.coin === pos.coin && Number(position.szi) !== 0)) return refuse(`already exchange exposure on ${pos.coin}`);
  }
  const nonce = nextNonce();
  const ioc = req.kind === 'open' || req.kind === 'close';
  const expiresAfter = ioc ? (deps.nowSec === undefined ? Date.now() : deps.nowSec * 1000) + IOC_LIFETIME_MS : null;
  let signature: Awaited<ReturnType<typeof signL1Action>>;
  try {
    signature = await signL1Action(key, v.built.action, nonce, { mainnet: true, expiresAfter });
  } catch (e) {
    return refuse(`signing failed: ${errMsg(e)}`);
  }
  if (!protective && isKilled()) return refuse('KILL is set: no new perps orders (exchange stops stay in place)');
  if (entry && isPaused()) return refuse('paused: no new positions');
  if (!deps.post && !perpsLiveAllowedNow({ ignoreKill: protective })) return refuse('live perps mode was switched off before submission');

  const id = record(req.kind, pos.id, pos.coin, false, 'sent', null, v.built.action, null, {}, expiresAfter);
  const unknown = (reason: string, response: unknown): PerpsResult => {
    updateOrder(id, 'unknown', reason, response);
    log.error('perps submission outcome unknown', { kind: req.kind, positionId: pos.id, reason });
    return { ok: false, status: 'unknown', dryRun: false, reason, orderRowId: id };
  };
  let body: unknown;
  try {
    const payload = { action: v.built.action, nonce, signature, vaultAddress: null, ...(expiresAfter === null ? {} : { expiresAfter }) };
    body = deps.post ? await deps.post(EXCHANGE_URL, payload) : await postExchange(payload);
  } catch (e) {
    return unknown(`send failed: ${errMsg(e)}`, null);
  }
  const parsed: ReturnType<typeof parseOrderStatus> =
    req.kind === 'cancel' || req.kind === 'leverage' ? parseCancel(body, req.kind === 'leverage') : parseOrderStatus(body);
  if (!parsed.ok) {
    if (ioc && !parsed.rejected) return unknown('IOC response did not establish a final order status', body);
    updateOrder(id, 'error', parsed.reason ?? 'error', body);
    log.error('perps action rejected by the exchange', { kind: req.kind, positionId: pos.id, reason: parsed.reason });
    return { ok: false, status: 'error', dryRun: false, reason: parsed.reason, orderRowId: id };
  }
  if (ioc && (!Number.isFinite(parsed.filledSz) || !(parsed.filledSz! > 0) || !Number.isFinite(parsed.avgPx) || !(parsed.avgPx! > 0))) {
    return unknown('IOC response did not confirm a positive fill', body);
  }
  const fill = { oid: parsed.oid ?? null, avgPx: parsed.avgPx ?? null, filledSz: parsed.filledSz ?? null };
  updateOrder(id, 'ok', null, body, fill);
  log.info('perps action done', { kind: req.kind, positionId: pos.id, coin: pos.coin, ...fill });
  return { ok: true, status: 'ok', dryRun: false, orderRowId: id, ...fill };
}

async function postExchange(payload: unknown): Promise<unknown> {
  const res = await fetch(EXCHANGE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'elyscope-perps/0.1' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as unknown;
}
