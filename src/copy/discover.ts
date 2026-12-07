/**
 * Smart wallet discovery (copy trading, step 1). Pure: no I/O.
 *
 * Input: Montra trades of HYPE-quoted launches (one row per swap, `sender` as
 * the trader) and the launches' creators and launch blocks. Only trades with
 * fromT <= t < toT are used, so a ranking "as of" toT never sees the future.
 *
 * Per wallet and token, an average-cost book:
 *   - a buy adds its tokens and the HYPE it paid (the hook fee included);
 *   - a sale takes out the average cost of the tokens sold; realized PnL is
 *     what it received (after the hook fee) less that cost. Tokens sold that
 *     were never bought in the window (transfers in, buys before the window)
 *     have no known cost and are left out, never counted as profit;
 *   - a round trip closes when what is left is at most dustBps of its peak:
 *     a win when its realized PnL is above 0.
 * An "early entry that did 3x": the wallet's first buy of a token, at its
 * average price paid, after which the pool price reached x3Multiple times it.
 *
 * Excluded (never followed): the agent's own wallets, every token creator,
 * wallets that bought in the launch block (or the next sniperBlocks) of many
 * tokens (snipers, bundles, launch bots), and wallets trading more than
 * maxTradesPerDay on average (bots).
 *
 * Score 0 to 100: 35 PnL (log scale, full at pnlRefHype) + 30 win rate
 * (shrunk: (wins + 1) / (closed + 2), so 2 of 2 is not 100%) + 20 early 3x
 * entries (full at x3Ref) + 15 breadth (distinct tokens, full at tokensRef).
 */
import { COPY_PARAMS } from './params.js';

export interface CopyTrade {
  /** Montra trade row id: the order of trades within a token. */
  id: number;
  token: string;
  wallet: string;
  isBuy: boolean;
  /**
   * HYPE the trader paid (buy, hook fee included) or received (sale, after it).
   * A float on purpose: this is analysis over a million trades, never a ledger amount.
   */
  quote: number;
  /** Whole tokens that moved (18 decimals). */
  amount: number;
  /** Pool price after the swap, HYPE per token; null when unknown. */
  price: number | null;
  block: number | null;
  /** Unix seconds. */
  t: number;
}

export interface CopyToken {
  token: string;
  creator: string | null;
  /** Unix seconds; null when unknown. */
  launchedAt: number | null;
  /** The launch block, when the token's whole history is known; null otherwise. */
  launchBlock: number | null;
}

export interface DiscoveryOptions {
  fromT: number;
  toT: number;
  /** Wallets never followed (the agent's own). Lowercase. */
  exclude?: ReadonlySet<string>;
  /** Overrides of COPY_PARAMS, for tests and the backtest. */
  params?: Partial<typeof COPY_PARAMS>;
}

export interface WalletStats {
  wallet: string;
  trades: number;
  buys: number;
  sells: number;
  tokens: number;
  /** Realized PnL in HYPE over every sale with a known cost. */
  pnlHype: number;
  closedTrips: number;
  wins: number;
  winRate: number | null;
  /** First buys after which the pool price reached x3Multiple times the entry. */
  x3Entries: number;
  firstBuys: number;
  /** Distinct tokens bought in their launch block (or the next sniperBlocks). */
  launchBuyTokens: number;
  /** Sales (or parts) of tokens with no known cost: left out of the PnL. */
  unmatchedSells: number;
  boughtHype: number;
  /** Why it is never followed, or null. */
  excluded: string | null;
  /** Why it is not ranked (not enough record), or null. */
  ineligible: string | null;
  score: number;
}

interface Book {
  held: number;
  cost: number;
  peak: number;
  tripPnl: number;
  firstBuyIdx: number;
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** The 0 to 100 score of a wallet's record (see the file comment). */
export function scoreOf(
  s: Pick<WalletStats, 'pnlHype' | 'wins' | 'closedTrips' | 'x3Entries' | 'tokens'>,
  p: Pick<typeof COPY_PARAMS, 'pnlRefHype' | 'x3Ref' | 'tokensRef'> = COPY_PARAMS,
): number {
  const pnl = s.pnlHype > 0 ? clamp01(Math.log10(1 + s.pnlHype) / Math.log10(1 + p.pnlRefHype)) : 0;
  const win = (s.wins + 1) / (s.closedTrips + 2);
  const x3 = clamp01(s.x3Entries / p.x3Ref);
  const breadth = clamp01(s.tokens / p.tokensRef);
  return Math.round((35 * pnl + 30 * win + 20 * x3 + 15 * breadth) * 10) / 10;
}

/** Every wallet's record over [fromT, toT). */
export function walletStats(trades: readonly CopyTrade[], tokens: readonly CopyToken[], opts: DiscoveryOptions): Map<string, WalletStats> {
  const p = { ...COPY_PARAMS, ...(opts.params ?? {}) };
  const exclude = opts.exclude ?? new Set<string>();
  const meta = new Map(tokens.map((t) => [t.token.toLowerCase(), t]));
  const creators = new Set(
    tokens.filter((t) => t.creator && (t.launchedAt === null || t.launchedAt < opts.toT)).map((t) => t.creator!.toLowerCase()),
  );

  // Trades per token, in their order on chain.
  const byToken = new Map<string, CopyTrade[]>();
  for (const tr of trades) {
    if (tr.t < opts.fromT || tr.t >= opts.toT) continue;
    if (!(tr.amount > 0) || !(tr.quote >= 0)) continue;
    const k = tr.token.toLowerCase();
    let list = byToken.get(k);
    if (!list) byToken.set(k, (list = []));
    list.push(tr);
  }

  const stats = new Map<string, WalletStats>();
  const tokenSets = new Map<string, Set<string>>();
  const launchSets = new Map<string, Set<string>>();
  const get = (w: string): WalletStats => {
    let s = stats.get(w);
    if (!s) {
      s = {
        wallet: w,
        trades: 0,
        buys: 0,
        sells: 0,
        tokens: 0,
        pnlHype: 0,
        closedTrips: 0,
        wins: 0,
        winRate: null,
        x3Entries: 0,
        firstBuys: 0,
        launchBuyTokens: 0,
        unmatchedSells: 0,
        boughtHype: 0,
        excluded: null,
        ineligible: null,
        score: 0,
      };
      stats.set(w, s);
    }
    return s;
  };

  for (const [token, list] of byToken) {
    list.sort((a, b) => a.id - b.id);
    // Highest pool price after each trade, for the 3x test (strictly later trades only).
    const after: number[] = new Array<number>(list.length).fill(0);
    let best = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      after[i] = best;
      const pr = list[i]!.price;
      if (pr !== null && Number.isFinite(pr) && pr > best) best = pr;
    }
    const launchBlock = meta.get(token)?.launchBlock ?? null;
    const books = new Map<string, Book>();

    for (let i = 0; i < list.length; i++) {
      const tr = list[i]!;
      const w = tr.wallet.toLowerCase();
      const s = get(w);
      s.trades += 1;
      let ts = tokenSets.get(w);
      if (!ts) tokenSets.set(w, (ts = new Set()));
      ts.add(token);
      let b = books.get(w);
      if (!b) books.set(w, (b = { held: 0, cost: 0, peak: 0, tripPnl: 0, firstBuyIdx: -1 }));

      if (tr.isBuy) {
        s.buys += 1;
        s.boughtHype += tr.quote;
        if (b.firstBuyIdx < 0) {
          b.firstBuyIdx = i;
          s.firstBuys += 1;
          const entry = tr.quote / tr.amount;
          if (entry > 0 && after[i]! >= p.x3Multiple * entry) s.x3Entries += 1;
        }
        if (launchBlock !== null && tr.block !== null && tr.block >= launchBlock && tr.block <= launchBlock + p.sniperBlocks) {
          let ls = launchSets.get(w);
          if (!ls) launchSets.set(w, (ls = new Set()));
          ls.add(token);
        }
        b.held += tr.amount;
        b.cost += tr.quote;
        if (b.held > b.peak) b.peak = b.held;
        continue;
      }

      s.sells += 1;
      if (b.held <= 0) {
        s.unmatchedSells += 1;
        continue;
      }
      // A sale a hair above what is held (rounding) still closes it.
      const sold = tr.amount < b.held * 1.000001 ? Math.min(tr.amount, b.held) : b.held;
      if (tr.amount > b.held * 1.000001) s.unmatchedSells += 1;
      const costOut = (b.cost * sold) / b.held;
      const proceeds = (tr.quote * sold) / tr.amount;
      const pnl = proceeds - costOut;
      s.pnlHype += pnl;
      b.tripPnl += pnl;
      b.held -= sold;
      b.cost -= costOut;
      if (b.held * 10_000 <= b.peak * p.dustBps) {
        s.closedTrips += 1;
        if (b.tripPnl > 0) s.wins += 1;
        b.held = 0;
        b.cost = 0;
        b.peak = 0;
        b.tripPnl = 0;
      }
    }
  }

  const days = Math.max(1, (opts.toT - opts.fromT) / 86_400);
  for (const s of stats.values()) {
    s.tokens = tokenSets.get(s.wallet)?.size ?? 0;
    s.launchBuyTokens = launchSets.get(s.wallet)?.size ?? 0;
    s.winRate = s.closedTrips > 0 ? s.wins / s.closedTrips : null;
    if (exclude.has(s.wallet)) s.excluded = 'own wallet';
    else if (creators.has(s.wallet)) s.excluded = 'token creator';
    else if (s.launchBuyTokens >= p.sniperMinTokens) s.excluded = `launch-block buys in ${s.launchBuyTokens} tokens (sniper or bundle)`;
    else if (s.launchBuyTokens >= 2 && s.tokens > 0 && s.launchBuyTokens / s.tokens >= p.sniperMaxShare) {
      s.excluded = `launch-block buys in ${s.launchBuyTokens} of ${s.tokens} tokens (sniper or bundle)`;
    } else if (s.trades / days > p.maxTradesPerDay) s.excluded = `${Math.round(s.trades / days)} trades a day (bot)`;
    if (s.tokens < p.minTokens) s.ineligible = `${s.tokens} tokens (< ${p.minTokens})`;
    else if (s.closedTrips < p.minClosedTrips) s.ineligible = `${s.closedTrips} closed round trips (< ${p.minClosedTrips})`;
    else if (!(s.pnlHype > p.minPnlHype)) s.ineligible = `realized PnL ${s.pnlHype.toFixed(3)} HYPE (not above ${p.minPnlHype})`;
    s.score = scoreOf(s, p);
  }
  return stats;
}

/** The followable wallets, best first: not excluded, eligible, by score (then PnL). */
export function rankWallets(stats: Iterable<WalletStats>): WalletStats[] {
  return [...stats]
    .filter((s) => s.excluded === null && s.ineligible === null)
    .sort((a, b) => b.score - a.score || b.pnlHype - a.pnlHype || a.wallet.localeCompare(b.wallet));
}

/** "0x1234..abcd" */
export const shortWallet = (w: string): string => (w.length > 12 ? `${w.slice(0, 6)}..${w.slice(-4)}` : w);
