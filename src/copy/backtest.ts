/**
 * Copy-trading backtest. Pure: no I/O.
 *
 * No look-ahead: every hour T of the test window the top list is rebuilt from
 * the trades of [T - lookback, T) only (walletStats with toT = T), and only the
 * buys those wallets make in [T, T + 1 h) can trigger a copy. A copy enters
 * `latencySec` after the wallet's buy, at the pool price after the last trade
 * at or before that moment plus the pool fee, and only when the copy rules of
 * src/copy/rules.ts hold (fresh buys of minWallets wallets, run-up limit, one
 * buy per token, at most maxOpenPositions open).
 *
 * Exits follow the agent's rules: no stop loss, never sell at a loss; when the
 * sale value reaches tpMultiple x cost, sell enough to take out sellCostMultiple
 * x cost and keep the rest as a moonbag. A position without its take-profit is
 * parked after parkAfterHours (no longer counts as open) and simply held. The
 * end value of what is held is marked at the last pool price less the fee:
 * unrealized, never counted as realized.
 *
 * What it cannot replay: the scanner's on-chain verdict and the GitHub builder
 * check at the time (sendTx buys only passes with a confirmed builder, so live
 * copy buys are a subset), the anti-snipe window, and the price impact of the
 * agent's own buy (small at 5 USD).
 */
import { rankWallets, walletStats, type CopyToken, type CopyTrade } from './discover.js';

export interface BacktestConfig {
  start: number;
  end: number;
  lookbackSec: number;
  topN: number;
  minWallets: number;
  maxAgeSec: number;
  maxRunUpPct: number;
  latencySec: number;
  maxOpenPositions: number;
  parkAfterHours: number | null;
  tpMultiple: number;
  sellCostMultiple: number;
  exclude?: ReadonlySet<string>;
  /** Tokens the ranking may learn from (the discovery universe); all when missing. */
  rankTokens?: ReadonlySet<string>;
  /** Pool fee per token in pips (1e6 = 100%); defaultFeePips when missing. */
  feePips?: ReadonlyMap<string, number>;
  defaultFeePips?: number;
  /** Keep a copy only when this says so (for example: the token names a GitHub link). */
  tokenFilter?: (token: string) => boolean;
  /** Top lists per hour from hourlyTopLists() (computed here when missing). */
  topLists?: ReadonlyMap<number, ReadonlySet<string>>;
}

/** The top list as known at each hour T of [start, end): ranked from [T - lookback, T) only. */
export function hourlyTopLists(
  trades: readonly CopyTrade[],
  tokens: readonly CopyToken[],
  c: Pick<BacktestConfig, 'start' | 'end' | 'lookbackSec' | 'topN' | 'exclude' | 'rankTokens'>,
): Map<number, Set<string>> {
  const rankTrades = c.rankTokens ? trades.filter((t) => c.rankTokens!.has(t.token)) : trades;
  const out = new Map<number, Set<string>>();
  for (let T = c.start; T < c.end; T += 3600) {
    const stats = walletStats(rankTrades, tokens, { fromT: T - c.lookbackSec, toT: T, exclude: c.exclude });
    out.set(T, new Set(rankWallets(stats.values()).slice(0, c.topN).map((s) => s.wallet)));
  }
  return out;
}

export interface BacktestTrade {
  token: string;
  wallets: string[];
  entryAt: number;
  runUpPct: number;
  /** Highest sale value over cost after the entry (fee included both ways). */
  maxMultiple: number;
  hitTp: boolean;
  tpAt: number | null;
  /** Realized HYPE per 1 HYPE of cost: sellCostMultiple when the take-profit hit, else 0. */
  realized: number;
  /** Value of what is still held at the end, per 1 HYPE of cost (unrealized). */
  heldValue: number;
  /** Sale value over cost at the end. */
  endMultiple: number;
  heldHours: number;
}

export interface BacktestSummary {
  trades: number;
  tpHits: number;
  tpRate: number | null;
  /** Sums per 1 unit of cost per trade (multiply by the size). */
  cost: number;
  realized: number;
  heldValue: number;
  /** realized + held value - cost. */
  markPnl: number;
  /** Realized profit of the take-profit sales (sellCostMultiple - 1 each); open positions are not in it. */
  realizedPnl: number;
  medianMaxMultiple: number | null;
  medianEndMultiple: number | null;
  skippedRunUp: number;
  skippedCap: number;
  skippedFilter: number;
  rankings: number;
  avgTopListSize: number;
}

interface Point {
  id: number;
  t: number;
  price: number;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Index of the last point with t <= at, or -1. */
function lastAtOrBefore(ps: readonly Point[], at: number): number {
  let lo = 0;
  let hi = ps.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ps[mid]!.t <= at) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

export function runBacktest(trades: readonly CopyTrade[], tokens: readonly CopyToken[], c: BacktestConfig): { summary: BacktestSummary; trades: BacktestTrade[] } {
  const fee = (token: string): number => (c.feePips?.get(token) ?? c.defaultFeePips ?? 20_000) / 1e6;

  // Price paths per token, in chain order.
  const paths = new Map<string, Point[]>();
  for (const tr of trades) {
    if (tr.price === null || !(tr.price > 0)) continue;
    let ps = paths.get(tr.token);
    if (!ps) paths.set(tr.token, (ps = []));
    ps.push({ id: tr.id, t: tr.t, price: tr.price });
  }
  for (const ps of paths.values()) ps.sort((a, b) => a.id - b.id);

  const lists = c.topLists ?? hourlyTopLists(trades, tokens, c);
  const buysSorted = trades.filter((t) => t.isBuy && t.t >= c.start && t.t < c.end).sort((a, b) => a.t - b.t || a.id - b.id);

  const out: BacktestTrade[] = [];
  const bought = new Set<string>();
  const open: Array<{ token: string; entryAt: number; tpAt: number | null }> = [];
  let skippedRunUp = 0;
  let skippedCap = 0;
  let skippedFilter = 0;
  let rankings = 0;
  let listSizes = 0;
  // Buys of followed wallets, as (wallet, token, t, entry price), within maxAgeSec of now.
  const recent: Array<{ wallet: string; token: string; t: number; entry: number }> = [];

  let bi = 0;
  for (let T = c.start; T < c.end; T += 3600) {
    const top = lists.get(T) ?? new Set<string>();
    rankings += 1;
    listSizes += top.size;
    const hourEnd = Math.min(T + 3600, c.end);
    while (bi < buysSorted.length && buysSorted[bi]!.t < T) bi++;
    for (; bi < buysSorted.length && buysSorted[bi]!.t < hourEnd; bi++) {
      const b = buysSorted[bi]!;
      if (!top.has(b.wallet) || !(b.amount > 0) || !(b.quote > 0)) continue;
      const entryAt = b.t + c.latencySec;
      recent.push({ wallet: b.wallet, token: b.token, t: b.t, entry: b.quote / b.amount });
      while (recent.length && entryAt - recent[0]!.t > c.maxAgeSec) recent.shift();
      if (bought.has(b.token)) continue;
      const fresh = recent.filter((r) => r.token === b.token && entryAt - r.t <= c.maxAgeSec);
      const wallets = [...new Set(fresh.map((r) => r.wallet))];
      if (wallets.length < c.minWallets) continue;
      const ps = paths.get(b.token);
      if (!ps) continue;
      const i0 = lastAtOrBefore(ps, entryAt);
      if (i0 < 0) continue;
      const f = fee(b.token);
      const paidNow = ps[i0]!.price * (1 + f);
      const walletEntry = Math.min(...fresh.map((r) => r.entry));
      const runUpPct = (paidNow / walletEntry - 1) * 100;
      if (runUpPct > c.maxRunUpPct) {
        skippedRunUp += 1;
        continue;
      }
      if (c.tokenFilter && !c.tokenFilter(b.token)) {
        skippedFilter += 1;
        bought.add(b.token);
        continue;
      }
      // Open positions: bought, take-profit not hit yet at entryAt, not parked yet.
      const parkSec = c.parkAfterHours === null ? Infinity : c.parkAfterHours * 3600;
      const openNow = open.filter((p) => (p.tpAt === null || p.tpAt > entryAt) && entryAt - p.entryAt < parkSec).length;
      if (openNow >= c.maxOpenPositions) {
        skippedCap += 1;
        continue;
      }
      bought.add(b.token);

      // The path after the entry, up to the end of the data.
      let maxMultiple = 0;
      let tpAt: number | null = null;
      let tpMult = 0;
      let last = ps[i0]!.price;
      for (let j = i0 + 1; j < ps.length; j++) {
        const p = ps[j]!;
        if (p.t <= entryAt) continue;
        last = p.price;
        const m = (p.price * (1 - f)) / paidNow;
        if (m > maxMultiple) maxMultiple = m;
        if (tpAt === null && m >= c.tpMultiple) {
          tpAt = p.t;
          tpMult = m;
        }
      }
      const endMultiple = (last * (1 - f)) / paidNow;
      const hitTp = tpAt !== null;
      // At the take-profit: sell tokens worth sellCostMultiple x cost; the rest is the moonbag.
      const keptShare = hitTp ? Math.max(0, 1 - c.sellCostMultiple / tpMult) : 1;
      const realized = hitTp ? c.sellCostMultiple : 0;
      const heldValue = keptShare * endMultiple;
      open.push({ token: b.token, entryAt, tpAt });
      out.push({
        token: b.token,
        wallets,
        entryAt,
        runUpPct,
        maxMultiple,
        hitTp,
        tpAt,
        realized,
        heldValue,
        endMultiple,
        heldHours: ((tpAt ?? c.end) - entryAt) / 3600,
      });
    }
  }

  const tpHits = out.filter((t) => t.hitTp).length;
  const realized = out.reduce((a, t) => a + t.realized, 0);
  const heldValue = out.reduce((a, t) => a + t.heldValue, 0);
  return {
    trades: out,
    summary: {
      trades: out.length,
      tpHits,
      tpRate: out.length ? tpHits / out.length : null,
      cost: out.length,
      realized,
      heldValue,
      markPnl: realized + heldValue - out.length,
      realizedPnl: realized - tpHits,
      medianMaxMultiple: median(out.map((t) => t.maxMultiple)),
      medianEndMultiple: median(out.map((t) => t.endMultiple)),
      skippedRunUp,
      skippedCap,
      skippedFilter,
      rankings,
      avgTopListSize: rankings ? listSizes / rankings : 0,
    },
  };
}
