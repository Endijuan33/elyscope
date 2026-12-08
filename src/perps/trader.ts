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
import { clearinghouseState, frontendOpenOrders, userFillsByTime, userFunding } from './api.js';
import { loadPerps, type PerpsConfig } from './config.js';
import { perpsLiveAllowedNow, protectivePrices, sendPerps, type ExchangeDeps } from './exchange.js';
import { fundingBetween, getCall, getCtx, getPosition, openPositions, updatePosition, type PositionRow } from './store.js';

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

/** Market close (reduce-only IOC), then cancels the triggers and books the result. */
export async function closePosition(p: PositionRow, reason: string, deps: TraderDeps = {}): Promise<boolean> {
  const cfg = loadPerps();
  const r = await sendPerps({ kind: 'close', positionId: p.id }, deps);
  if (!r.ok) {
    log.error('perps close failed', { positionId: p.id, reason: r.reason });
    updatePosition(p.id, { note: `close failed: ${r.reason ?? 'error'}` });
    return false;
  }
  const at = deps.nowSec ?? now();
  if (r.dryRun) {
    closeSim(p, r.avgPx ?? getCtx(p.coin)?.mark_px ?? p.entry_px!, reason, cfg, at);
    return true;
  }
  for (const oid of [p.sl_oid, p.tp_oid]) if (oid) await sendPerps({ kind: 'cancel', positionId: p.id, oid }, deps);
  await settleFromFills(p, reason, deps, r.avgPx ?? null);
  return true;
}

/** Books a live position's result from the account's fills and funding since it opened. */
async function settleFromFills(p: PositionRow, reason: string, deps: TraderDeps, fallbackExit: number | null): Promise<void> {
  const account = deps.account ?? config.perps.account;
  const at = deps.nowSec ?? now();
  if (!account) return;
  const fills = (await (deps.fills ?? userFillsByTime)(account, ((p.opened_at ?? p.created_at) - 60) * 1000)) ?? null;
  const fund = (await (deps.funding ?? userFunding)(account, (p.opened_at ?? p.created_at) * 1000)) ?? null;
  const mine = (fills ?? []).filter((f) => f.coin === p.coin && f.time >= (p.opened_at ?? p.created_at) * 1000 - 60_000);
  const closing = mine.filter((f) => /^Close/.test(f.dir));
  const closedSz = closing.reduce((s, f) => s + Number(f.sz), 0);
  const exitPx = closedSz > 0 ? closing.reduce((s, f) => s + Number(f.px) * Number(f.sz), 0) / closedSz : fallbackExit;
  const fees = fills === null ? null : mine.reduce((s, f) => s + Number(f.fee), 0);
  const closedPnl = fills === null ? null : closing.reduce((s, f) => s + Number(f.closedPnl), 0);
  // userFunding usdc: negative = paid. Stored as paid (+) / received (-).
  const funding = fund === null ? null : -fund.filter((f) => f.delta?.coin === p.coin).reduce((s, f) => s + Number(f.delta.usdc), 0);
  const pnl = closedPnl === null || fees === null || funding === null ? null : closedPnl - fees - funding;
  let why = reason;
  if (reason === 'exchange') {
    const oids = new Set(closing.map((f) => f.oid));
    why = p.sl_oid && oids.has(p.sl_oid) ? 'stop_loss' : p.tp_oid && oids.has(p.tp_oid) ? 'take_profit' : 'manual';
  }
  updatePosition(p.id, {
    status: 'closed',
    exit_px: exitPx,
    exit_reason: why,
    closed_at: at,
    fees_usd: fees === null ? null : round4(fees),
    funding_usd: funding === null ? null : round4(funding),
    pnl_usd: pnl === null ? null : round4(pnl),
  });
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
  // A live position left in 'opening' for 10 minutes (the process stopped between the order and its record).
  const stuck = openPositions(false).filter((p) => p.status === 'opening' && at - p.created_at > 600);
  const positions = openPositions().filter((p) => p.status === 'open');
  if (!positions.length && !stuck.length) return res;
  const account = deps.account ?? config.perps.account;
  const liveOnes = [...positions.filter((p) => p.dry_run === 0), ...stuck];
  const state = liveOnes.length && account ? await (deps.state ?? clearinghouseState)(account) : null;
  const orders = liveOnes.length && account ? await (deps.orders ?? frontendOpenOrders)(account) : null;

  for (const p of stuck) {
    if (!state) break;
    const ex = state.assetPositions.find((a) => a.position.coin === p.coin && Number(a.position.szi) !== 0);
    if (!ex || (Number(ex.position.szi) > 0) !== (p.direction === 'long')) {
      updatePosition(p.id, { status: 'failed', note: 'not filled (no position on the exchange)' });
      continue;
    }
    // It filled: adopt it and protect it at once.
    const entry = Number(ex.position.entryPx);
    const ctx = getCtx(p.coin);
    const pp = protectivePrices(p.direction, entry, cfg.trading, ctx?.sz_decimals ?? 0);
    updatePosition(p.id, { status: 'open', size: Math.abs(Number(ex.position.szi)), entry_px: entry, opened_at: at, sl_px: pp.stop, tp_px: pp.take, note: 'recovered from the exchange after a restart' });
    const stop = await sendPerps({ kind: 'stop', positionId: p.id }, deps);
    if (stop.ok) updatePosition(p.id, { sl_oid: stop.oid ?? null });
    else res.errors++;
    const take = await sendPerps({ kind: 'take_profit', positionId: p.id }, deps);
    if (take.ok) updatePosition(p.id, { tp_oid: take.oid ?? null });
    res.restoredStops++;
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
      const onExchange = state.assetPositions.find((a) => a.position.coin === p.coin && Number(a.position.szi) !== 0);
      if (!onExchange) {
        // Closed on the exchange (stop or take profit fired): cancel the other trigger, book the result.
        for (const oid of [p.sl_oid, p.tp_oid]) {
          if (oid && orders?.some((o) => o.oid === oid)) await sendPerps({ kind: 'cancel', positionId: p.id, oid }, deps);
        }
        await settleFromFills(p, 'exchange', deps, null);
        res.closed.push(p.id);
        continue;
      }
      if (ageH >= cfg.trading.maxHoldHours) {
        if (await closePosition(p, 'time', deps)) res.closed.push(p.id);
        continue;
      }
      if (mark !== null && p.sl_px !== null && sign * (mark - p.sl_px) / p.sl_px * 100 <= -STOP_MISSED_PCT) {
        log.error('price is past the stop and the position is still open: closing', { positionId: p.id, mark, stop: p.sl_px });
        if (await closePosition(p, 'stop_missed', deps)) res.closed.push(p.id);
        continue;
      }
      if (orders && !orders.some((o) => o.oid === p.sl_oid)) {
        const r = await sendPerps({ kind: 'stop', positionId: p.id }, deps);
        if (r.ok) {
          updatePosition(p.id, { sl_oid: r.oid ?? null });
          res.restoredStops++;
        } else res.errors++;
      }
    } catch (e) {
      res.errors++;
      log.error('perps watch failed for a position', { positionId: p.id, error: errMsg(e) });
    }
  }
  return res;
}

export { perpsTotals } from './store.js';
