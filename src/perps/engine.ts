/**
 * The hourly perps pass and the outcome tracking.
 *
 * Every hour, a minute after the hourly candle closes (the same moment the
 * backtest scored on):
 *  1. the asset contexts (mark, funding, open interest, 24 h volume) are read
 *     and the top N coins by 24 h volume are taken;
 *  2. for each coin: the last 26 hourly candles and the funding history (only
 *     what is new), then scorePerps() (Glint's rules);
 *  3. the context (liquidations, whale positions, whale fills) is recorded for
 *     every scored coin (perps_context_hist), to measure later whether it helps;
 *  4. calls: score at or above the threshold, a direction, its side and band
 *     posted in config/perps.json, then the per coin cooldown and the hourly and
 *     daily caps, highest score first. Each call is stored, POSTED, and only
 *     then (bands in trading.trade) the position is opened (src/perps/trader.ts).
 *
 * Outcomes: every few minutes the 5 minute candles since each running call
 * give its price at +1 h, +4 h, +24 h and the best and worst move (outcomeOf).
 */
import { config } from '../config.js';
import { db, kvSet, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { publishPerps } from '../posting/index.js';
import { isPaused } from '../state.js';
import { candles, fundingHistory, metaAndAssetCtxs } from './api.js';
import { bandPosted, bandTraded, loadPerps, type PerpsConfig } from './config.js';
import { perpsLiveAllowedNow, protectivePrices } from './exchange.js';
import { contextLines, formatPerpsCall, formatPerpsClose, scoreReasons, type PerpsContext } from './format.js';
import { liqTotals, EXCHANGE_LABEL, type Exchange } from './liquidations.js';
import { HOUR_MS, outcomeOf } from './outcome.js';
import { scoreBand, scorePerps, type PerpsScore } from './score.js';
import { netFlow } from './sqd.js';
import { callsSince, fundingBetween, getCall, getCtx, insertCall, lastCallAt, lastFundingTime, openCalls, saveCtxs, saveFunding, saveOutcome, topCoins, type PositionRow } from './store.js';
import { openForCall, type TraderDeps } from './trader.js';
import { liqMap } from './whales.js';

const log = logger('perps-engine');

export interface ContextSources {
  /** Exchanges whose liquidation stream covered the whole last hour. */
  liqCovered: () => Exchange[];
  /** 'sqd' when the SQD portal delivered the whales' fills for the whole last hour, 'ws' when the trade stream did, else null. */
  flowSource: () => 'sqd' | 'ws' | null;
}

export const NO_SOURCES: ContextSources = { liqCovered: () => [], flowSource: () => null };

export async function refreshCtx(at = now()): Promise<boolean> {
  const m = await metaAndAssetCtxs();
  if (!m) return false;
  saveCtxs(m.universe, m.ctxs, at);
  return true;
}

/** Brings the stored funding of a coin up to date (only the new hours are fetched). */
async function syncFunding(coin: string, fromMs: number): Promise<boolean> {
  const last = lastFundingTime(coin);
  const start = last === null ? fromMs : Math.max(fromMs, last + 1);
  if (Date.now() - start < HOUR_MS && last !== null) return true;
  const rows = await fundingHistory(coin, start);
  if (!rows) return false;
  saveFunding(coin, rows.map((r) => ({ time: r.time, rate: Number(r.fundingRate), premium: Number.isFinite(Number(r.premium)) ? Number(r.premium) : null })));
  return true;
}

export function buildContext(coin: string, mark: number | null, hourAt: number, cfg: PerpsConfig, src: ContextSources): PerpsContext {
  const covered = src.liqCovered();
  const liq = covered.length ? liqTotals(coin, hourAt - 3600, hourAt, covered) : null;
  const map = mark && cfg.whales.enabled ? liqMap(coin, mark, cfg.whales, cfg.whales.refreshMinutes * 60 * 3, hourAt) : null;
  const fs = src.flowSource();
  return {
    liqLong1h: liq ? Math.round(liq.long) : null,
    liqShort1h: liq ? Math.round(liq.short) : null,
    liqSources: covered.map((e) => EXCHANGE_LABEL[e]),
    whaleLongNear: map ? Math.round(map.whaleLongNear) : null,
    whaleShortNear: map ? Math.round(map.whaleShortNear) : null,
    clusterBelow: map ? Math.round(map.below) : null,
    clusterAbove: map ? Math.round(map.above) : null,
    nearLiqPct: cfg.whales.nearLiqPct,
    whaleFlow1h: fs ? Math.round(netFlow(coin, hourAt - 3600, hourAt, fs)) : null,
  };
}

export interface HourReport {
  hourAt: number;
  scored: number;
  qualified: number;
  calls: number[];
  opened: number[];
  errors: number;
}

interface Candidate {
  coin: string;
  score: PerpsScore;
  band: string;
}

/** The hourly pass for the candle that closed at hourAt (seconds). Never throws. */
export async function scoreHour(hourAt: number, src: ContextSources = NO_SOURCES, deps: TraderDeps = {}): Promise<HourReport> {
  const rep: HourReport = { hourAt, scored: 0, qualified: 0, calls: [], opened: [], errors: 0 };
  let cfg: PerpsConfig;
  try {
    cfg = loadPerps();
  } catch (e) {
    log.error('config/perps.json invalid: no scoring', { error: errMsg(e) });
    rep.errors++;
    return rep;
  }
  if (!(await refreshCtx())) {
    rep.errors++;
    return rep;
  }
  const hourMs = hourAt * 1000;
  const cands: Candidate[] = [];
  const hist = db().prepare(
    `insert or replace into perps_context_hist (hour_at, coin, score, direction, mark_px, liq_long_1h, liq_short_1h, whale_long_near, whale_short_near, cluster_below, cluster_above, coverage_json)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const coin of topCoins(cfg.universe.topN)) {
    try {
      const cs = await candles(coin, '1h', hourMs - 26 * HOUR_MS, hourMs);
      const ok = await syncFunding(coin, hourMs - 25 * HOUR_MS);
      if (!cs || !ok) {
        rep.errors++;
        continue;
      }
      const byT = new Map(cs.map((c) => [c.t, c]));
      const last = byT.get(hourMs - HOUR_MS);
      const prev = byT.get(hourMs - 25 * HOUR_MS);
      let t24 = 0;
      let full = !!last && !!prev;
      for (let k = 1; k <= 24 && full; k++) {
        const c = byT.get(hourMs - k * HOUR_MS);
        if (!c || c.n === undefined) full = false;
        else t24 += c.n;
      }
      if (!full) continue;
      const r = scorePerps({
        trades1h: last!.n ?? NaN,
        trades24h: t24,
        funding24h: fundingBetween(coin, hourMs - 24 * HOUR_MS, hourMs).map((f) => f.rate),
        price: last!.c,
        price24hAgo: prev!.c,
      });
      rep.scored++;
      const mark = getCtx(coin)?.mark_px ?? null;
      const c = buildContext(coin, mark, hourAt, cfg, src);
      hist.run(hourAt, coin, r.ok ? r.score.total : null, r.ok ? r.score.direction : null, mark, c.liqLong1h, c.liqShort1h, c.whaleLongNear, c.whaleShortNear, c.clusterBelow, c.clusterAbove, JSON.stringify({ liq: c.liqSources, flow: src.flowSource() }));
      if (!r.ok || !r.score.direction || r.score.total < cfg.signals.threshold) continue;
      rep.qualified++;
      const band = scoreBand(r.score.total);
      if (!bandPosted(cfg, r.score.direction, band)) continue;
      cands.push({ coin, score: r.score, band });
    } catch (e) {
      rep.errors++;
      log.warn('perps score failed', { coin, error: errMsg(e) });
    }
  }

  cands.sort((a, b) => b.score.total - a.score.total);
  // PAUSED: scored and recorded, but no new call (and so no new position).
  if (isPaused()) cands.length = 0;
  const at = now();
  for (const c of cands) {
    const last = lastCallAt(c.coin);
    if (last !== null && at - last < cfg.signals.cooldownHours * 3600) continue;
    if (callsSince(at - 3600) >= cfg.signals.maxCallsPerHour) break;
    if (callsSince(at - 86400) >= cfg.signals.maxCallsPerDay) break;
    const ctx = getCtx(c.coin);
    if (!ctx?.mark_px || at - ctx.updated_at > 300) continue;
    const context = buildContext(c.coin, ctx.mark_px, hourAt, cfg, src);
    const trade = bandTraded(cfg, c.score.direction!, c.band) ? 'trade' : 'signal';
    const id = insertCall({
      coin: c.coin,
      hourAt,
      direction: c.score.direction!,
      score: c.score.total,
      momentum: c.score.momentum,
      whaleFlow: c.score.whaleFlow,
      band: c.band,
      reasons: [...scoreReasons(c.score), ...contextLines(context)],
      raw: c.score.raw,
      context,
      entryPx: ctx.mark_px,
      entryAt: at,
      trade,
    });
    if (id === null) continue;
    rep.calls.push(id);
    const row = getCall(id)!;
    const p = protectivePrices(row.direction, row.entry_px, cfg.trading, ctx.sz_decimals);
    const msg = formatPerpsCall(row, { trade: trade === 'trade' ? { marginUsd: cfg.trading.marginUsd, leverage: cfg.trading.leverage, stopPx: p.stop, takePx: p.take, dryRun: deps.post ? deps.live !== true : !perpsLiveAllowedNow() } : null }, { siteUrl: config.siteUrl });
    // The call goes out first; the order function refuses an open without this post row.
    const pub = await publishPerps(`perps:call:${id}`, msg);
    if (!pub.posted) log.warn('perps call not posted', { callId: id, reason: pub.reason });
    if (trade === 'trade' && pub.posted) {
      const pos = await openForCall(id, deps);
      if (pos !== null) rep.opened.push(pos);
    }
  }
  kvSet('perps:last_hour', String(hourAt));
  return rep;
}

/** Updates the outcome of every running call from 5 minute candles (one request per coin). */
export async function updateOutcomes(nowMs = Date.now()): Promise<number> {
  const calls = openCalls();
  const byCoin = new Map<string, typeof calls>();
  for (const c of calls) byCoin.set(c.coin, [...(byCoin.get(c.coin) ?? []), c]);
  let n = 0;
  for (const [coin, list] of byCoin) {
    const from = Math.min(...list.map((c) => c.entry_at)) * 1000;
    const to = Math.min(nowMs, Math.max(...list.map((c) => c.entry_at)) * 1000 + 25 * HOUR_MS);
    const cs = await candles(coin, '5m', from - 300_000, to);
    if (!cs) continue;
    for (const c of list) {
      saveOutcome(c.id, outcomeOf(c.direction, c.entry_px, c.entry_at * 1000, cs, 300_000, nowMs));
      n++;
    }
  }
  return n;
}

/** Posts the close of every closed position not posted yet (simulated ones too, labelled). */
export async function postCloses(): Promise<number> {
  const rows = db()
    .prepare(
      `select p.* from perps_positions p where p.status = 'closed' and p.closed_at >= ?
         and not exists (select 1 from posts x where x.kind = 'perps' and x.ref = 'perps:close:' || p.id and x.channel = 'telegram')
       order by p.closed_at limit 10`,
    )
    .all(now() - 6 * 3600) as PositionRow[];
  let n = 0;
  for (const p of rows) {
    const r = await publishPerps(`perps:close:${p.id}`, formatPerpsClose(p, { siteUrl: config.siteUrl }));
    if (r.posted) n++;
  }
  return n;
}

export { HOUR_MS };
