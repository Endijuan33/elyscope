/**
 * /perps.json for the website's "Hyperliquid perps" section (read-only, no
 * network, no keys). Only stored numbers; anything not known is "unknown".
 * Wallets of tracked whales are shortened.
 */
import { db, kvGet, now } from '../db.js';
import { UNKNOWN } from '../posting/text.js';
import { BACKTEST } from './backtest-summary.js';
import { loadPerps, type PerpsConfig } from './config.js';
import { HEARTBEAT_STALE_SEC } from './status.js';
import { liqTotals, EXCHANGE_LABEL, type Exchange } from './liquidations.js';
import { signedMovePct } from './outcome.js';
import { perpsTotals, type CallRow, type PositionRow } from './store.js';
import { liqMap, whalesNearLiq } from './whales.js';

const u = <T>(v: T | null | undefined): T | typeof UNKNOWN => (v === null || v === undefined ? UNKNOWN : v);
const r2 = (n: number): number => Math.round(n * 100) / 100;

function reasons(json: string): string[] {
  try {
    const r = JSON.parse(json) as unknown;
    return Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string').slice(0, 8) : [];
  } catch {
    return [];
  }
}

function marks(): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of db().prepare('select coin, mark_px from perps_ctx where mark_px is not null').all() as Array<{ coin: string; mark_px: number }>) m.set(r.coin, r.mark_px);
  return m;
}

function callView(c: CallRow, mark: number | undefined) {
  return {
    id: c.id,
    coin: c.coin,
    side: c.direction,
    score: c.score,
    band: c.band,
    traded: c.trade === 'trade',
    entryPx: c.entry_px,
    entryAt: c.entry_at,
    markNow: u(mark),
    moveNowPct: mark ? r2(signedMovePct(c.direction, c.entry_px, mark)) : UNKNOWN,
    move1hPct: u(c.move_1h),
    move4hPct: u(c.move_4h),
    move24hPct: u(c.move_24h),
    price24h: u(c.price_24h),
    bestPct: u(c.max_fav),
    worstPct: u(c.max_adv),
    hit: c.hit === null ? UNKNOWN : c.hit === 1,
    done: c.done === 1,
    reasons: reasons(c.reasons),
  };
}

function positionView(p: PositionRow, mark: number | undefined, cfg: PerpsConfig | null) {
  const sign = p.direction === 'long' ? 1 : -1;
  const size = p.remaining_size ?? p.size;
  const est = p.status === 'open' && mark && size && p.entry_px ? sign * size * (mark - p.entry_px) - (p.fees_usd ?? 0) - (cfg ? (size * mark * cfg.trading.takerFeePct) / 100 : 0) : null;
  return {
    id: p.id,
    coin: p.coin,
    side: p.direction,
    simulated: p.dry_run === 1,
    status: p.status,
    marginUsd: p.margin_usd,
    leverage: p.leverage,
    entryPx: u(p.entry_px),
    openedAt: u(p.opened_at),
    stopPx: u(p.sl_px),
    takeProfitPx: u(p.tp_px),
    markNow: p.status === 'open' ? u(mark) : UNKNOWN,
    /** Open: what closing now would give after fees, funding not included (an estimate). */
    resultNowUsd: est === null ? UNKNOWN : r2(est),
    exitPx: u(p.exit_px),
    exitReason: u(p.exit_reason),
    closedAt: u(p.closed_at),
    feesUsd: u(p.fees_usd),
    fundingUsd: u(p.funding_usd),
    resultUsd: u(p.pnl_usd),
  };
}

function statsOf(rows: CallRow[]) {
  const done = rows.filter((c) => c.done === 1 && c.move_24h !== null);
  const hits = done.filter((c) => c.hit === 1).length;
  return {
    calls: done.length,
    hits,
    hitRatePct: done.length ? r2((hits / done.length) * 100) : UNKNOWN,
    avg24hPct: done.length ? r2(done.reduce((s, c) => s + (c.move_24h ?? 0), 0) / done.length) : UNKNOWN,
  };
}

export function perpsJson(nowSec = now()) {
  let cfg: PerpsConfig | null = null;
  try {
    cfg = loadPerps();
  } catch {
    cfg = null;
  }
  const hb = Number(kvGet('perps:heartbeat') ?? NaN);
  const m = marks();
  const open = db().prepare('select * from perps_calls where done = 0 order by entry_at desc limit 30').all() as CallRow[];
  const past = db().prepare('select * from perps_calls where done = 1 order by entry_at desc limit 50').all() as CallRow[];
  const all = db().prepare('select * from perps_calls where done = 1').all() as CallRow[];
  const posOpen = db().prepare(`select * from perps_positions where status = 'open' order by opened_at desc`).all() as PositionRow[];
  const posClosed = db().prepare(`select * from perps_positions where status = 'closed' order by closed_at desc limit 30`).all() as PositionRow[];

  // Liquidations of the last hour, from the streams connected for that whole hour.
  let liveSince: Record<string, number | null> = {};
  try {
    liveSince = JSON.parse(kvGet('perps:liq_live') ?? '{}') as Record<string, number | null>;
  } catch {
    liveSince = {};
  }
  const fresh = Number.isFinite(hb) && nowSec - hb <= HEARTBEAT_STALE_SEC;
  const covered = (Object.entries(liveSince) as Array<[Exchange, number | null]>).filter(([, t]) => fresh && t !== null && nowSec * 1000 - t >= 3600_000).map(([e]) => e);
  const top = cfg ? (db().prepare('select coin from perps_ctx where day_ntl_vlm is not null order by day_ntl_vlm desc limit ?').all(cfg.universe.topN) as Array<{ coin: string }>).map((r) => r.coin) : [];
  const liqByCoin = covered.length
    ? top
        .map((coin) => ({ coin, ...liqTotals(coin, nowSec - 3600, nowSec, covered) }))
        .filter((x) => x.long + x.short > 0)
        .sort((a, b) => b.long + b.short - (a.long + a.short))
        .slice(0, 10)
        .map((x) => ({ coin: x.coin, longsUsd: Math.round(x.long), shortsUsd: Math.round(x.short) }))
    : [];
  const maxAge = cfg ? cfg.whales.refreshMinutes * 60 * 3 : 3600;
  const maps = cfg
    ? top
        .slice(0, 8)
        .map((coin) => (m.get(coin) ? liqMap(coin, m.get(coin)!, cfg!.whales, maxAge, nowSec) : null))
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .map((x) => ({ coin: x.coin, mark: x.mark, belowUsd: Math.round(x.below), aboveUsd: Math.round(x.above), bands: x.bands, positions: x.positions }))
    : [];
  const near = cfg ? whalesNearLiq(m, cfg.whales, maxAge, nowSec).map((w) => ({ ...w, wallet: `${w.wallet.slice(0, 6)}...${w.wallet.slice(-4)}` })) : [];
  const tracked = (db().prepare('select count(*) n from perps_whales where checked_at >= ?').get(nowSec - maxAge) as { n: number }).n;

  return {
    updatedAt: nowSec,
    service: {
      running: fresh,
      lastHeartbeat: Number.isFinite(hb) ? hb : UNKNOWN,
      lastScoredHour: u(Number(kvGet('perps:last_hour') ?? NaN) || null),
      orders: kvGet('perps:mode')?.startsWith('LIVE') ? 'live' : kvGet('perps:mode') ? 'simulated' : UNKNOWN,
    },
    rules: cfg
      ? {
          threshold: cfg.signals.threshold,
          posted: cfg.signals.post,
          traded: cfg.trading.enabled ? cfg.trading.trade : { long: [], short: [] },
          cooldownHours: cfg.signals.cooldownHours,
          maxCallsPerHour: cfg.signals.maxCallsPerHour,
          maxCallsPerDay: cfg.signals.maxCallsPerDay,
          marginUsd: cfg.trading.marginUsd,
          leverage: cfg.trading.leverage,
          maxOpenPositions: cfg.trading.maxOpenPositions,
          stopLossPct: cfg.trading.stopLossPct,
          takeProfitPct: cfg.trading.takeProfitPct,
          maxHoldHours: cfg.trading.maxHoldHours,
        }
      : UNKNOWN,
    openCalls: open.map((c) => callView(c, m.get(c.coin))),
    pastCalls: past.map((c) => callView(c, m.get(c.coin))),
    record: { all: statsOf(all), long: statsOf(all.filter((c) => c.direction === 'long')), short: statsOf(all.filter((c) => c.direction === 'short')) },
    positions: {
      open: posOpen.map((p) => positionView(p, m.get(p.coin), cfg)),
      closed: posClosed.map((p) => positionView(p, m.get(p.coin), cfg)),
      live: perpsTotals(false),
      simulated: perpsTotals(true),
    },
    market: {
      liquidations: { exchanges: covered.map((e) => EXCHANGE_LABEL[e]), byCoin: liqByCoin },
      trackedWallets: tracked,
      liquidationMaps: maps,
      whalesNearLiquidation: near,
    },
    backtest: BACKTEST,
  };
}
