/**
 * Copy trading rows in the main database (tables in src/db.ts, COPY_TABLES):
 * the ranked smart wallets, the buys the watcher saw and the copy positions.
 */
import { db, kvGet, kvSet, now, toJson } from '../db.js';
import type { WalletStats } from './discover.js';

export interface SmartWalletRow {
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
  stats_json: string;
  updated_at: number;
}

export const DISCOVERY_KEY = 'copy:discovery';

export interface DiscoveryMeta {
  at: number;
  method: string;
  source: string;
  sqd: string;
  lookbackSec: number;
  universe: number;
  trades: number;
  wallets: number;
  eligible: number;
  ranked: number;
  excluded: Record<string, number>;
}

/** Replaces the ranking (one transaction). */
export function saveRanking(ranked: readonly WalletStats[], meta: DiscoveryMeta, at: number = now()): void {
  const d = db();
  const ins = d.prepare(
    `insert into smart_wallets (wallet, rank, score, pnl_hype, win_rate, closed_trips, wins, tokens, x3_entries, trades, stats_json, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  d.transaction(() => {
    d.prepare('delete from smart_wallets').run();
    ranked.forEach((s, i) => {
      ins.run(
        s.wallet,
        i + 1,
        s.score,
        s.pnlHype,
        s.winRate ?? 0,
        s.closedTrips,
        s.wins,
        s.tokens,
        s.x3Entries,
        s.trades,
        toJson({
          buys: s.buys,
          sells: s.sells,
          firstBuys: s.firstBuys,
          launchBuyTokens: s.launchBuyTokens,
          unmatchedSells: s.unmatchedSells,
          boughtHype: s.boughtHype,
        }),
        at,
      );
    });
    kvSet(DISCOVERY_KEY, JSON.stringify(meta));
  }).immediate();
}

export function discoveryMeta(): DiscoveryMeta | null {
  try {
    const v = kvGet(DISCOVERY_KEY);
    return v ? (JSON.parse(v) as DiscoveryMeta) : null;
  } catch {
    return null;
  }
}

/** The followed wallets: rank 1..topN. */
export function topWallets(topN: number): SmartWalletRow[] {
  return db().prepare('select * from smart_wallets where rank <= ? order by rank').all(topN) as SmartWalletRow[];
}

export interface CopySignalInput {
  wallet: string;
  token: string;
  txHash: string;
  boughtAt: number;
  quoteWei: string | null;
  tokenAmount: string | null;
  price: number | null;
}

/** Records a followed wallet's buy once. True when it is new. */
export function recordCopySignal(s: CopySignalInput, at: number = now()): boolean {
  const r = db()
    .prepare(
      `insert or ignore into copy_signals (wallet, token, tx_hash, bought_at, quote_wei, token_amount, price, seen_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(s.wallet.toLowerCase(), s.token.toLowerCase(), s.txHash.toLowerCase(), s.boughtAt, s.quoteWei, s.tokenAmount, s.price, at);
  return r.changes > 0;
}

export interface CopySignalRow {
  id: number;
  wallet: string;
  token: string;
  tx_hash: string;
  bought_at: number;
  quote_wei: string | null;
  token_amount: string | null;
  price: number | null;
  seen_at: number;
}

/** Buys since `since` by wallets of the current top list (rank <= topN), oldest first. */
export function freshCopySignals(since: number, topN: number): CopySignalRow[] {
  return db()
    .prepare(
      `select c.* from copy_signals c join smart_wallets w on w.wallet = c.wallet
       where c.bought_at >= ? and w.rank <= ? order by c.bought_at, c.id`,
    )
    .all(since, topN) as CopySignalRow[];
}

export function pruneCopySignals(before: number): number {
  return db().prepare('delete from copy_signals where bought_at < ?').run(before).changes;
}

export function recordCopyBuy(positionId: number, token: string, wallets: readonly string[], dryRun: boolean, at: number = now()): void {
  db()
    .prepare(
      `insert or ignore into copy_buys (position_id, token, wallets_json, n_wallets, at, dry_run) values (?, ?, ?, ?, ?, ?)`,
    )
    .run(positionId, token.toLowerCase(), JSON.stringify(wallets.map((w) => w.toLowerCase())), wallets.length, at, dryRun ? 1 : 0);
}

/** True when the agent holds or ever bought this token in this mode (one buy per token, as sendTx enforces). */
export function alreadyBought(token: string, dryRun: boolean): boolean {
  const t = token.toLowerCase();
  const f = dryRun ? 1 : 0;
  const p = db().prepare('select 1 from positions where token = ? and dry_run = ? limit 1').get(t, f);
  if (p) return true;
  const s = db()
    .prepare(`select 1 from sends where purpose = 'trade_buy' and ref = ? and dry_run = ? and status in ('simulated','sent','confirmed') limit 1`)
    .get(t, f);
  return Boolean(s);
}
