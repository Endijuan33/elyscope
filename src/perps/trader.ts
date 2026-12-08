/**
 * The perps position lifecycle (every order goes through sendPerps()):
 *
 * open (after the call is posted): set isolated leverage, IOC entry at the
 * mark within the slippage cap, then right after the fill a reduce-only stop
 * loss and a reduce-only take profit as trigger orders ON THE EXCHANGE, so
 * they work even when this process is down. If the stop cannot be placed
 * (twice), the position is closed again at once: no position stays without a stop.
 *
 * watch (every minute): a live position is compared with the account on the
 * exchange. Gone: the stop or the take profit fired (or something else closed
 * it); the result is read from the account's own fills and funding, the other
 * trigger order is cancelled and the close is posted. Still there: the stop
 * must still rest on the exchange (placed again if missing); a price past the
 * stop by 1 % with the position still open means the stop did not fire, so the
 * watcher closes it; after maxHoldHours it is closed at the market.
 * A simulated position (PERPS_DRY_RUN) follows the same rules on the mark price.
 *
 * Accounting: perps_positions only. Nothing here touches the Elysium ledger,
 * the agent's positions or the weekly settlement.
 */
import { config } from '../config.js';
import { db, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { clearinghouseState, frontendOpenOrders, isFreshAccountState, userFillsByTime, userFunding, type ClearinghouseState, type OpenOrder } from './api.js';
import { loadPerps, type PerpsConfig } from './config.js';
import { IOC_LIFETIME_MS, perpsLiveAllowedNow, protectivePrices, sendPerps, type ExchangeDeps } from './exchange.js';
import { fundingBetween, getCall, getCtx, getPosition, latestIocAttempt, openPositions, updatePosition, type IocAttempt, type PositionRow } from './store.js';

const log = logger('perps-trader');

export const STOP_MISSED_PCT = 1;

export interface TraderDeps extends ExchangeDeps {
  /** Tests only: the account state reader (default: the info API). */
  account?: string;
  state?: typeof clearinghouseState;
  orders?: typeof frontendOpenOrders;
  fills?: typeof userFillsByTime;
  funding?: typeof userFunding;
}

function live(deps: TraderDeps): boolean {
  return deps.post !== undefined ? deps.live === true : perpsLiveAllowedNow();
}

/** Creates the position row for a call and opens it. Returns the position id (or null when nothing was opened). */
export async function openForCall(callId: number, deps: TraderDeps = {}): Promise<number | null> {
  const call = getCall(callId);
  if (!call) return null;
  let cfg: PerpsConfig;
  try {
    cfg = loadPerps();
  } catch (e) {
    log.error('config/perps.json invalid: nothing opened', { error: errMsg(e) });
    return null;
  }
  const dry = !live(deps);
  const ins = db()
    .prepare(
      `insert into perps_positions (call_id, coin, direction, dry_run, status, margin_usd, leverage, created_at)
       values (?, ?, ?, ?, 'opening', ?, ?, ?) on conflict (call_id) do nothing`,
    )
    .run(call.id, call.coin, call.direction, dry ? 1 : 0, cfg.trading.marginUsd, cfg.trading.leverage, deps.nowSec ?? now());
  if (ins.changes !== 1) return null;
  const id = Number(ins.lastInsertRowid);

  const lev = await sendPerps({ kind: 'leverage', positionId: id }, deps);
  if (!lev.ok) {
    updatePosition(id, { status: 'failed', note: `leverage: ${lev.reason ?? 'failed'}` });
    return null;
  }
  const open = await sendPerps({ kind: 'open', positionId: id }, deps);
  if (open.status === 'unknown') {
    updatePosition(id, { note: 'entry outcome unknown: awaiting exchange reconciliation' });
    return null;
  }
  if (!open.ok || !(open.filledSz! > 0) || !(open.avgPx! > 0)) {
    updatePosition(id, { status: 'failed', note: `open: ${open.reason ?? 'not filled (IOC)'}` });
    return null;
  }
  const ctx = getCtx(call.coin);
  const entry = open.avgPx!;
  const p = protectivePrices(call.direction, entry, cfg.trading, ctx?.sz_decimals ?? 0);
  updatePosition(id, { status: 'open', size: open.filledSz!, entry_px: entry, opened_at: deps.nowSec ?? now(), sl_px: p.stop, tp_px: p.take, fees_usd: round4((open.filledSz! * entry * cfg.trading.takerFeePct) / 100) });

  let stop = await sendPerps({ kind: 'stop', positionId: id }, deps);
  if (!stop.ok) stop = await sendPerps({ kind: 'stop', positionId: id }, deps);
  if (!stop.ok) {
    log.error('stop could not be placed: closing the position again', { positionId: id, reason: stop.reason });
    updatePosition(id, { note: `stop not placed: ${stop.reason ?? 'error'}` });
    await closePosition(getPosition(id)!, 'stop_missed', deps);
    return id;
  }
  updatePosition(id, { sl_oid: stop.oid ?? null });
  const take = await sendPerps({ kind: 'take_profit', positionId: id }, deps);
  if (take.ok) updatePosition(id, { tp_oid: take.oid ?? null });
  else updatePosition(id, { note: `take profit not placed: ${take.reason ?? 'error'} (the watcher closes at the target)` });
  return id;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** Funding paid (+) or received (-) by a simulated position, from the stored hourly rates. */
function simFunding(p: PositionRow, untilSec: number): number {
  const rows = fundingBetween(p.coin, (p.opened_at ?? 0) * 1000, untilSec * 1000);
  const sign = p.direction === 'long' ? 1 : -1;
  return rows.reduce((s, f) => s + sign * f.rate * (p.size ?? 0) * (p.entry_px ?? 0), 0);
}

/** Closes a simulated position at a price and books the result (fees and funding included). */
function closeSim(p: PositionRow, exitPx: number, reason: string, cfg: PerpsConfig, atSec: number): void {
  const size = p.size ?? 0;
  const sign = p.direction === 'long' ? 1 : -1;
  const fees = (p.fees_usd ?? 0) + (size * exitPx * cfg.trading.takerFeePct) / 100;
  const funding = simFunding(p, atSec);
  const pnl = sign * size * (exitPx - (p.entry_px ?? exitPx)) - fees - funding;
  updatePosition(p.id, { status: 'closed', exit_px: exitPx, exit_reason: reason, closed_at: atSec, fees_usd: round4(fees), funding_usd: round4(funding), pnl_usd: round4(pnl) });
}

async function readAccount(deps: TraderDeps): Promise<ClearinghouseState | null> {
  const account = deps.account ?? config.perps.account;
  if (!account) return null;
  const state = await (deps.state ?? clearinghouseState)(account);
  const atMs = deps.nowSec === undefined ? Date.now() : deps.nowSec * 1000;
  return isFreshAccountState(state, atMs) ? state : null;
}

function mayStillExecute(attempt: IocAttempt | undefined, state: ClearinghouseState): boolean {
  if (!attempt) return false;
  // A confirmed IOC is terminal. For an uncertain one, wait for a snapshot beyond its signed expiry.
  const uncertain = attempt.status !== 'ok';
  const earliest = attempt.expires_at_ms === null
    ? attempt.at * 1000 + (uncertain ? 600_000 : 0)
    : attempt.expires_at_ms - (uncertain ? 0 : IOC_LIFETIME_MS);
  return state.time <= earliest;
}

const exchangePosition = (p: PositionRow, state: ClearinghouseState) => state.assetPositions.find((a) => a.position.coin === p.coin && Number(a.position.szi) !== 0)?.position;
const ownSide = (p: PositionRow, size: number): boolean => (size > 0) === (p.direction === 'long');

function needsReconciliation(p: PositionRow, note: string): false {
  updatePosition(p.id, { note });
  log.error('perps position needs reconciliation', { positionId: p.id, note });
  return false;
}

async function readOrders(deps: TraderDeps): Promise<OpenOrder[] | null> {
  const account = deps.account ?? config.perps.account;
  return account ? (deps.orders ?? frontendOpenOrders)(account) : null;
}

async function restoreMissingStop(p: PositionRow, orders: OpenOrder[] | null, deps: TraderDeps): Promise<'restored' | 'failed' | 'unchanged'> {
  if (!orders || orders.some((o) => o.oid === p.sl_oid)) return 'unchanged';
  const r = await sendPerps({ kind: 'stop', positionId: p.id }, deps);
  if (!r.ok || r.oid == null) {
    needsReconciliation(p, 'could not confirm a protective stop for the remaining exchange exposure');
    return 'failed';
  }
  updatePosition(p.id, { sl_oid: r.oid });
  return 'restored';
}

/** Only a fresh, flat exchange snapshot permits trigger cleanup and settlement. */
async function finishFlatPosition(p: PositionRow, reason: string, orders: OpenOrder[] | null, deps: TraderDeps): Promise<boolean> {
  updatePosition(p.id, { remaining_size: 0 });
  const oids = [p.sl_oid, p.tp_oid].filter((oid): oid is number => oid !== null);
  if (oids.length && !orders) return needsReconciliation(p, 'exchange is flat, waiting to verify protective orders');
  let cancelled = true;
  for (const oid of oids) {
    if (orders?.some((o) => o.oid === oid)) {
      const result = await sendPerps({ kind: 'cancel', positionId: p.id, oid }, deps);
      if (!result.ok) cancelled = false;
    }
  }
  if (!cancelled) return needsReconciliation(p, 'exchange is flat, protective trigger cancellation needs a retry');
  return settleFromFills(p, reason, deps);
}

/** Reduce-only IOC sized from the exchange. The watcher retries once exposure is known. */
export async function closePosition(p: PositionRow, reason: string, deps: TraderDeps = {}, snapshot?: ClearinghouseState): Promise<boolean> {
  if (p.dry_run === 1) {
    const cfg = loadPerps();
    const r = await sendPerps({ kind: 'close', positionId: p.id }, deps);
    if (!r.ok) return needsReconciliation(p, `simulated close failed: ${r.reason ?? 'error'}`);
    closeSim(p, r.avgPx ?? getCtx(p.coin)?.mark_px ?? p.entry_px!, reason, cfg, deps.nowSec ?? now());
    return true;
  }

  const before = snapshot ?? await readAccount(deps);
  if (!before || mayStillExecute(latestIocAttempt(p.id, 'open'), before) || mayStillExecute(latestIocAttempt(p.id, 'close'), before)) {
    return needsReconciliation(p, 'waiting for a fresh account snapshot after the IOC');
  }
  const size = Number(exchangePosition(p, before)?.szi ?? 0);
  if (size === 0) return finishFlatPosition(p, p.exit_reason ?? 'exchange', await readOrders(deps), deps);
  if (!ownSide(p, size)) return needsReconciliation(p, 'exchange position direction differs from the ledger');
  updatePosition(p.id, { remaining_size: Math.abs(size) });

  const r = await sendPerps({ kind: 'close', positionId: p.id }, deps);
  if (r.ok || r.status === 'unknown') updatePosition(p.id, { exit_reason: reason });
  const after = await readAccount(deps);
  if (!after || after.time <= before.time || mayStillExecute(latestIocAttempt(p.id, 'close'), after)) {
    return needsReconciliation(p, 'IOC close awaiting a fresh exchange snapshot');
  }
  const remaining = Number(exchangePosition(p, after)?.szi ?? 0);
  if (remaining === 0) return finishFlatPosition(p, r.ok || r.status === 'unknown' ? reason : p.exit_reason ?? 'exchange', await readOrders(deps), deps);
  if (!ownSide(p, remaining)) return needsReconciliation(p, 'exchange position direction differs from the ledger after closing');
  updatePosition(p.id, { remaining_size: Math.abs(remaining) });
  const note = r.filledSz ? `IOC filled ${r.filledSz}; exchange still has exposure` : 'IOC close did not confirm a fill; exchange still has exposure';
  needsReconciliation(p, note);
  await restoreMissingStop(p, await readOrders(deps), deps);
  return false;
}

/** Books a live position's result once the exchange confirms it is flat. */
async function settleFromFills(p: PositionRow, reason: string, deps: TraderDeps): Promise<boolean> {
  const account = deps.account ?? config.perps.account;
  const at = deps.nowSec ?? now();
  if (!account) return false;
  const fills = (await (deps.fills ?? userFillsByTime)(account, ((p.opened_at ?? p.created_at) - 60) * 1000)) ?? null;
  const fund = (await (deps.funding ?? userFunding)(account, (p.opened_at ?? p.created_at) * 1000)) ?? null;
  const side = p.direction === 'long' ? 'Long' : 'Short';
  const mine = [...new Map((fills ?? [])
    .filter((f) => f.coin === p.coin && f.time >= (p.opened_at ?? p.created_at) * 1000 - 60_000 && (f.dir === `Open ${side}` || f.dir === `Close ${side}`))
    .map((f) => [f.tid, f])).values()];
  const closing = mine.filter((f) => f.dir === `Close ${side}`);
  const closedSz = closing.reduce((s, f) => s + Number(f.sz), 0);
  const openedSz = mine.filter((f) => f.dir === `Open ${side}`).reduce((s, f) => s + Number(f.sz), 0);
  const size = p.size ?? 0;
  const complete = size > 0 && Math.abs(closedSz - size) <= size * 1e-9;
  const exitPx = complete ? closing.reduce((s, f) => s + Number(f.px) * Number(f.sz), 0) / closedSz : null;
  const fees = complete && Math.abs(openedSz - size) <= size * 1e-9 ? mine.reduce((s, f) => s + Number(f.fee), 0) : null;
  const closedPnl = complete ? closing.reduce((s, f) => s + Number(f.closedPnl), 0) : null;
  // userFunding usdc: negative = paid. Stored as paid (+) / received (-).
  const funding = fund === null ? null : -fund.filter((f) => f.delta?.coin === p.coin).reduce((s, f) => s + Number(f.delta.usdc), 0);
  const pnl = closedPnl === null || fees === null || funding === null ? null : closedPnl - fees - funding;
  const book = (value: number | null): number | null => value !== null && Number.isFinite(value) ? round4(value) : null;
  let why = reason;
  if (reason === 'exchange') {
    const oids = new Set(closing.map((f) => f.oid));
    why = p.sl_oid && oids.has(p.sl_oid) ? 'stop_loss' : p.tp_oid && oids.has(p.tp_oid) ? 'take_profit' : 'manual';
  }
  updatePosition(p.id, {
    status: 'closed',
    exit_px: exitPx !== null && Number.isFinite(exitPx) ? exitPx : null,
    exit_reason: why,
    closed_at: at,
    fees_usd: book(fees),
    funding_usd: book(funding),
    pnl_usd: book(pnl),
    note: book(pnl) === null ? 'exchange is flat, fill or funding history is incomplete' : null,
  });
  if (book(pnl) === null) log.error('perps close PnL unknown', { positionId: p.id });
  return true;
}

export interface WatchResult {
  checked: number;
  closed: number[];
  restoredStops: number;
  errors: number;
}

/** One pass over the open positions (live and simulated). Never throws. */
export async function watchPositions(deps: TraderDeps = {}): Promise<WatchResult> {
  const res: WatchResult = { checked: 0, closed: [], restoredStops: 0, errors: 0 };
  let cfg: PerpsConfig;
  try {
    cfg = loadPerps();
  } catch (e) {
    log.error('config/perps.json invalid: positions not watched', { error: errMsg(e) });
    res.errors++;
    return res;
  }
  const at = deps.nowSec ?? now();
  const active = openPositions();
  const stuck = active.filter((p) => p.dry_run === 0 && p.status === 'opening');
  const positions = active.filter((p) => p.status === 'open');
  if (!positions.length && !stuck.length) return res;
  const liveOnes = [...positions.filter((p) => p.dry_run === 0), ...stuck];
  const state = liveOnes.length ? await readAccount(deps) : null;
  const orders = state ? await readOrders(deps) : null;

  for (const p of stuck) {
    const attempt = latestIocAttempt(p.id, 'open');
    if (!state || (attempt ? mayStillExecute(attempt, state) : at - p.created_at <= 600)) continue;
    if (getPosition(p.id)?.status !== 'opening') continue;
    const ex = exchangePosition(p, state);
    const size = Number(ex?.szi ?? 0);
    if (size === 0) {
      updatePosition(p.id, { status: 'failed', note: 'not filled (no position on the exchange)' });
      continue;
    }
    const entry = Number(ex?.entryPx);
    if (!ownSide(p, size) || !Number.isFinite(entry) || !(entry > 0)) {
      needsReconciliation(p, 'entry recovery could not match the exchange position');
      res.errors++;
      continue;
    }
    const ctx = getCtx(p.coin);
    const pp = protectivePrices(p.direction, entry, cfg.trading, ctx?.sz_decimals ?? 0);
    updatePosition(p.id, { status: 'open', size: attempt?.filled_sz ?? Math.abs(size), remaining_size: Math.abs(size), entry_px: entry, opened_at: p.created_at, sl_px: pp.stop, tp_px: pp.take, note: 'entry recovered from the exchange' });
    const stop = await restoreMissingStop(p, orders, deps);
    if (stop === 'restored') res.restoredStops++;
    else if (stop === 'failed') res.errors++;
    const take = await sendPerps({ kind: 'take_profit', positionId: p.id }, deps);
    if (take.ok) updatePosition(p.id, { tp_oid: take.oid ?? null });
  }

  for (const p of positions) {
    res.checked++;
    try {
      const mark = getCtx(p.coin)?.mark_px ?? null;
      const ageH = (at - (p.opened_at ?? at)) / 3600;
      const sign = p.direction === 'long' ? 1 : -1;
      if (p.dry_run === 1) {
        if (mark === null) continue;
        if (p.sl_px !== null && sign * (mark - p.sl_px) <= 0) closeSim(p, p.sl_px, 'stop_loss', cfg, at);
        else if (p.tp_px !== null && sign * (mark - p.tp_px) >= 0) closeSim(p, p.tp_px, 'take_profit', cfg, at);
        else if (ageH >= cfg.trading.maxHoldHours) closeSim(p, mark, 'time', cfg, at);
        else continue;
        res.closed.push(p.id);
        continue;
      }
      if (!state) {
        res.errors++;
        continue;
      }
      if (mayStillExecute(latestIocAttempt(p.id, 'open'), state)) {
        res.errors++;
        continue;
      }
      const size = Number(exchangePosition(p, state)?.szi ?? 0);
      if (size !== 0 && !ownSide(p, size)) {
        needsReconciliation(p, 'exchange position direction differs from the ledger');
        res.errors++;
        continue;
      }
      const waiting = mayStillExecute(latestIocAttempt(p.id, 'close'), state);
      if (size === 0) {
        if (!waiting && await finishFlatPosition(p, p.exit_reason ?? 'exchange', orders, deps)) res.closed.push(p.id);
        else res.errors++;
        continue;
      }
      if (p.remaining_size !== Math.abs(size)) updatePosition(p.id, { remaining_size: Math.abs(size) });
      const missedStop = mark !== null && p.sl_px !== null && sign * (mark - p.sl_px) / p.sl_px * 100 <= -STOP_MISSED_PCT;
      const reason = p.exit_reason ?? (ageH >= cfg.trading.maxHoldHours ? 'time' : missedStop ? 'stop_missed' : null);
      if (reason && !waiting) {
        if (await closePosition(p, reason, deps, state)) res.closed.push(p.id);
        else res.errors++;
      } else {
        const stop = await restoreMissingStop(p, orders, deps);
        if (stop === 'restored') res.restoredStops++;
        else if (waiting || stop === 'failed') res.errors++;
      }
    } catch (e) {
      res.errors++;
      log.error('perps watch failed for a position', { positionId: p.id, error: errMsg(e) });
    }
  }
  return res;
}

export { perpsTotals } from './store.js';
