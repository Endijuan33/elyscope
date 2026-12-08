/**
 * Whale positions on Hyperliquid, from public data only:
 * - the wallets: the public leaderboard (stats-data.hyperliquid.xyz), the
 *   largest accounts that traded in the last week, refreshed every few hours;
 * - their open positions: /info clearinghouseState, one wallet at a time
 *   (weight 2 each), spread over whales.refreshMinutes;
 * - from those real positions: the USD that liquidates within nearLiqPct of
 *   the mark on each side (a data-based liquidation map for Hyperliquid, not a
 *   model), and the large positions close to their liquidation price.
 * Informational (not in the score): no history of positions exists to
 * backtest on, so recording starts with this service.
 */
import { db, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { clearinghouseState, leaderboard } from './api.js';
import type { PerpsConfig } from './config.js';

const log = logger('perps-whales');

/** The liquidation map covers this far from the price, each side, in 1 % bands. */
export const MAP_RANGE_PCT = 25;

export async function refreshWhaleList(cfg: PerpsConfig['whales'], at = now()): Promise<number | null> {
  const rows = await leaderboard(cfg.minAccountUsd, cfg.topWallets);
  if (!rows || !rows.length) return null;
  const keep = new Set(rows.map((r) => r.address));
  const st = db().prepare(
    `insert into perps_whales (address, account_usd, rank, updated_at) values (?, ?, ?, ?)
     on conflict (address) do update set account_usd = excluded.account_usd, rank = excluded.rank, updated_at = excluded.updated_at`,
  );
  db().transaction(() => {
    rows.forEach((r, i) => st.run(r.address, r.accountUsd, i + 1, at));
    for (const w of db().prepare('select address from perps_whales').all() as Array<{ address: string }>) {
      if (!keep.has(w.address)) {
        db().prepare('delete from perps_whales where address = ?').run(w.address);
        db().prepare('delete from perps_whale_pos where address = ?').run(w.address);
      }
    }
  })();
  return rows.length;
}

export function whaleAddresses(): string[] {
  return (db().prepare('select address from perps_whales order by rank').all() as Array<{ address: string }>).map((r) => r.address);
}

/** The wallet checked longest ago (null when there is none). */
export function nextWhale(): string | null {
  const r = db().prepare('select address from perps_whales order by coalesce(checked_at, 0), rank limit 1').get() as { address: string } | undefined;
  return r?.address ?? null;
}

/** Reads one wallet's positions and replaces what is stored for it. */
export async function checkWhale(address: string, at = now()): Promise<boolean> {
  const st = await clearinghouseState(address);
  if (!st) return false;
  try {
    db().transaction(() => {
      db().prepare('delete from perps_whale_pos where address = ?').run(address);
      const ins = db().prepare('insert into perps_whale_pos (address, coin, size, entry_px, liq_px, leverage, ntl_usd, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const a of st.assetPositions) {
        const p = a.position;
        const size = Number(p.szi);
        const ntl = Number(p.positionValue);
        if (!size || !(ntl > 0)) continue;
        const liq = p.liquidationPx === null ? null : Number(p.liquidationPx);
        ins.run(address, p.coin, size, p.entryPx === null ? null : Number(p.entryPx), liq !== null && liq > 0 ? liq : null, Number(p.leverage?.value) || null, ntl, at);
      }
      db().prepare('update perps_whales set checked_at = ? where address = ?').run(at, address);
    })();
    return true;
  } catch (e) {
    log.warn('whale positions not stored', { error: errMsg(e) });
    return false;
  }
}

export interface LiqMap {
  coin: string;
  mark: number;
  /** USD of tracked long positions that liquidate within pct below the mark. */
  below: number;
  /** USD of tracked short positions that liquidate within pct above the mark. */
  above: number;
  /** Large positions (>= minPositionUsd) within pct of liquidation, per side. */
  whaleLongNear: number;
  whaleShortNear: number;
  /** Per 1 % band from the mark: USD that liquidates in that band (negative pct = below). */
  bands: Array<{ fromPct: number; toPct: number; usd: number }>;
  positions: number;
  /** Oldest position read used (seconds): how fresh the map is. */
  oldestAt: number | null;
}

/** The liquidation map of a coin from the stored whale positions. Null when nothing is tracked yet. */
export function liqMap(coin: string, mark: number, cfg: PerpsConfig['whales'], maxAgeSec: number, nowSec = now()): LiqMap | null {
  const rows = db()
    .prepare('select size, liq_px, ntl_usd, updated_at from perps_whale_pos where coin = ? and updated_at >= ?')
    .all(coin, nowSec - maxAgeSec) as Array<{ size: number; liq_px: number | null; ntl_usd: number; updated_at: number }>;
  const tracked = (db().prepare('select count(*) n from perps_whales where checked_at >= ?').get(nowSec - maxAgeSec) as { n: number }).n;
  if (!tracked || !(mark > 0)) return null;
  const pct = cfg.nearLiqPct;
  const m: LiqMap = { coin, mark, below: 0, above: 0, whaleLongNear: 0, whaleShortNear: 0, bands: [], positions: rows.length, oldestAt: null };
  const bands = new Map<number, number>();
  for (const r of rows) {
    m.oldestAt = m.oldestAt === null ? r.updated_at : Math.min(m.oldestAt, r.updated_at);
    if (r.liq_px === null) continue;
    const dist = ((r.liq_px - mark) / mark) * 100;
    // A long liquidates below the mark, a short above; anything else is already past it.
    if (r.size > 0 && dist < 0 && dist >= -MAP_RANGE_PCT) bands.set(Math.floor(dist), (bands.get(Math.floor(dist)) ?? 0) + r.ntl_usd);
    if (r.size < 0 && dist > 0 && dist <= MAP_RANGE_PCT) bands.set(Math.floor(dist), (bands.get(Math.floor(dist)) ?? 0) + r.ntl_usd);
    if (Math.abs(dist) > pct) continue;
    if (r.size > 0 && dist < 0) {
      m.below += r.ntl_usd;
      if (r.ntl_usd >= cfg.minPositionUsd) m.whaleLongNear += r.ntl_usd;
    } else if (r.size < 0 && dist > 0) {
      m.above += r.ntl_usd;
      if (r.ntl_usd >= cfg.minPositionUsd) m.whaleShortNear += r.ntl_usd;
    }
  }
  m.bands = [...bands.entries()].sort((a, b) => a[0] - b[0]).map(([k, usd]) => ({ fromPct: k, toPct: k + 1, usd: Math.round(usd) }));
  return m;
}

/** Large tracked positions within nearLiqPct of their liquidation price, biggest first. */
export function whalesNearLiq(marks: ReadonlyMap<string, number>, cfg: PerpsConfig['whales'], maxAgeSec: number, nowSec = now(), limit = 12) {
  const rows = db()
    .prepare('select address, coin, size, entry_px, liq_px, leverage, ntl_usd, updated_at from perps_whale_pos where liq_px is not null and ntl_usd >= ? and updated_at >= ?')
    .all(cfg.minPositionUsd, nowSec - maxAgeSec) as Array<{ address: string; coin: string; size: number; entry_px: number | null; liq_px: number; leverage: number | null; ntl_usd: number; updated_at: number }>;
  const out = [];
  for (const r of rows) {
    const mark = marks.get(r.coin);
    if (!mark) continue;
    const dist = ((r.liq_px - mark) / mark) * 100;
    const toward = r.size > 0 ? -dist : dist; // how far the price must move against the position
    if (toward < 0 || toward > cfg.nearLiqPct) continue;
    out.push({ coin: r.coin, side: r.size > 0 ? ('long' as const) : ('short' as const), ntlUsd: Math.round(r.ntl_usd), liqPx: r.liq_px, mark, distancePct: Math.round(toward * 100) / 100, leverage: r.leverage, wallet: r.address, checkedAt: r.updated_at });
  }
  return out.sort((a, b) => b.ntlUsd - a.ntlUsd).slice(0, limit);
}
