/**
 * Copy trading on the public terminal: /wallets.json (the followed top
 * wallets with their record) and which positions were copy buys. Read-only.
 * Wallet addresses are public on chain; the numbers come from src/copy/*.
 */
import { addressUrl } from '../chain.js';
import { db, now } from '../db.js';
import { COPY_PARAMS } from '../copy/params.js';
import { discoveryMeta } from '../copy/store.js';
import { copyTradeConfig, loadRisk } from '../risk.js';

interface WalletRow {
  wallet: string;
  rank: number;
  score: number;
  pnl_hype: number;
  win_rate: number;
  closed_trips: number;
  wins: number;
  tokens: number;
  x3_entries: number;
  trades: number;
  updated_at: number;
}

const round = (x: number, d: number): number => Math.round(x * 10 ** d) / 10 ** d;

export function topWalletsJson(limit = 20) {
  let cfg = null as ReturnType<typeof copyTradeConfig> | null;
  try {
    cfg = copyTradeConfig(loadRisk());
  } catch {
    cfg = null;
  }
  const top = Math.min(limit, cfg?.topN ?? limit);
  const rows = db()
    .prepare(
      'select wallet, rank, score, pnl_hype, win_rate, closed_trips, wins, tokens, x3_entries, trades, updated_at from smart_wallets where rank <= ? order by rank',
    )
    .all(top) as WalletRow[];
  const meta = discoveryMeta();
  const copies = db().prepare('select sum(dry_run = 0) live, sum(dry_run = 1) test from copy_buys').get() as { live: number | null; test: number | null };
  return {
    generatedAt: now(),
    /** Copy buys on or off (risk.copyTrade.enabled); the list is kept up to date either way. */
    copyTrade: cfg
      ? { enabled: cfg.enabled, minWallets: cfg.minWallets, maxAgeSec: cfg.maxAgeSec, maxRunUpPct: cfg.maxRunUpPct, sizeUsd: cfg.sizeUsd, topN: cfg.topN }
      : null,
    method: {
      version: meta?.method ?? COPY_PARAMS.method,
      lookbackDays: Math.round((meta?.lookbackSec ?? COPY_PARAMS.lookbackSec) / 86_400),
      source: meta?.source ?? null,
      updatedAt: meta?.at ?? null,
      universe: meta?.universe ?? null,
      trades: meta?.trades ?? null,
      wallets: meta?.wallets ?? null,
    },
    /** Copy buys so far: sent live, and simulated in test mode. */
    copyBuys: { live: copies.live ?? 0, test: copies.test ?? 0 },
    wallets: rows.map((r) => ({
      rank: r.rank,
      wallet: r.wallet,
      url: addressUrl(r.wallet),
      score: round(r.score, 1),
      pnlHype: round(r.pnl_hype, 3),
      winRatePct: round(r.win_rate * 100, 0),
      closedTrips: r.closed_trips,
      wins: r.wins,
      tokens: r.tokens,
      x3Entries: r.x3_entries,
      trades: r.trades,
    })),
  };
}

/** position id -> how many top wallets its copy buy followed. */
export function copyWalletsByPosition(ids: readonly number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (ids.length === 0) return out;
  const rows = db()
    .prepare(`select position_id, n_wallets from copy_buys where position_id in (${ids.map(() => '?').join(',')})`)
    .all(...ids) as Array<{ position_id: number; n_wallets: number }>;
  for (const r of rows) out.set(r.position_id, r.n_wallets);
  return out;
}
