/**
 * The copy candidate rules (copy trading, step 3). Pure: no I/O.
 *
 * A token becomes a copy candidate when ALL of these hold:
 *   - at least copyTrade.minWallets distinct followed wallets bought it, each
 *     buy at most copyTrade.maxAgeSec old;
 *   - the agent never bought it (one buy per token, as sendTx enforces);
 *   - the scanner stored an on-chain PASS for it (the scanner's own checks,
 *     reused: the agent then re-reads the pool and re-quotes a stale scan);
 *   - its builder verdict is not red_flag (never copied, whoever bought);
 *   - what the agent would pay per token now is at most copyTrade.maxRunUpPct
 *     above the lowest average price a followed wallet paid (both include the
 *     pool's hook fee).
 * The buy itself then goes through the normal buy path (src/agent/buy.ts):
 * builder gate, sizing, risk limits, call first, sendTx and all its guards.
 */
import type { CopyTradeConfig } from '../risk.js';
import { shortWallet } from './discover.js';

export interface CopyBuy {
  wallet: string;
  boughtAt: number;
  /** HYPE wei paid, the hook fee included; null when unknown. */
  quoteWei: bigint | null;
  tokenAmount: bigint | null;
}

export interface CopyRuleInput {
  token: string;
  nowSec: number;
  buys: readonly CopyBuy[];
  cfg: Pick<CopyTradeConfig, 'minWallets' | 'maxAgeSec' | 'maxRunUpPct'>;
  alreadyBought: boolean;
  /** The stored scan: null when the scanner never stored one. */
  signal: { onchain_status: string; builder_verdict: string | null } | null;
  /** HYPE per token the agent would pay now (a fresh buy quote at the copy size), null when unknown. */
  pricePaidNow: number | null;
}

export type CopyDecision =
  | {
      ok: true;
      wallets: string[];
      entryPrice: number;
      runUpPct: number;
      /** Seconds since the newest and the oldest followed buy. */
      newestAgeSec: number;
      oldestAgeSec: number;
      reason: string;
    }
  | { ok: false; reason: string; stable: boolean; wallets: string[] };

/** HYPE per token of a buy (quote / tokens, both 18 decimals), or null. */
export function paidPrice(quoteWei: bigint | null, tokenAmount: bigint | null): number | null {
  if (quoteWei === null || tokenAmount === null || quoteWei <= 0n || tokenAmount <= 0n) return null;
  const p = Number(quoteWei) / Number(tokenAmount);
  return Number.isFinite(p) && p > 0 ? p : null;
}

export function copyReason(n: number, wallets: readonly string[], extra: string): string {
  const list = wallets.slice(0, 3).map(shortWallet).join(', ');
  return `Copy buy: following ${n} top wallet${n === 1 ? '' : 's'} (${list}${wallets.length > 3 ? ', ...' : ''}); ${extra}`;
}

export function copyDecision(i: CopyRuleInput): CopyDecision {
  const fresh = i.buys.filter((b) => b.boughtAt <= i.nowSec + 5 && i.nowSec - b.boughtAt <= i.cfg.maxAgeSec);
  const firstByWallet = new Map<string, CopyBuy>();
  for (const b of [...fresh].sort((a, b) => a.boughtAt - b.boughtAt)) {
    const w = b.wallet.toLowerCase();
    if (!firstByWallet.has(w)) firstByWallet.set(w, b);
  }
  const wallets = [...firstByWallet.keys()];
  const no = (reason: string, stable: boolean): CopyDecision => ({ ok: false, reason: `Copy skip: ${reason}`, stable, wallets });

  if (wallets.length < i.cfg.minWallets) {
    return no(`${wallets.length} top wallet${wallets.length === 1 ? '' : 's'} bought in the last ${i.cfg.maxAgeSec} s (need ${i.cfg.minWallets})`, false);
  }
  if (i.alreadyBought) return no('already bought this token: one buy per token', true);
  if (!i.signal) return no('no stored on-chain scan for this token', false);
  if (i.signal.onchain_status !== 'pass') return no(`on-chain ${i.signal.onchain_status}: only on-chain passes are copied`, true);
  if (i.signal.builder_verdict === 'red_flag') return no('builder red flag: never copied', true);

  const prices = [...firstByWallet.values()].map((b) => paidPrice(b.quoteWei, b.tokenAmount)).filter((p): p is number => p !== null);
  if (prices.length === 0) return no('the followed wallets\' entry price is unknown', false);
  if (i.pricePaidNow === null || !(i.pricePaidNow > 0)) return no('no buy quote now: price unknown', false);
  const entryPrice = Math.min(...prices);
  const runUpPct = (i.pricePaidNow / entryPrice - 1) * 100;
  if (runUpPct > i.cfg.maxRunUpPct) {
    return no(`price is ${runUpPct.toFixed(1)}% above the top wallets' entry (limit ${i.cfg.maxRunUpPct}%)`, false);
  }
  const ages = [...firstByWallet.values()].map((b) => Math.max(0, i.nowSec - b.boughtAt));
  const newestAgeSec = Math.min(...ages);
  const oldestAgeSec = Math.max(...ages);
  const move = runUpPct >= 0 ? `${runUpPct.toFixed(1)}% above` : `${Math.abs(runUpPct).toFixed(1)}% below`;
  return {
    ok: true,
    wallets,
    entryPrice,
    runUpPct,
    newestAgeSec,
    oldestAgeSec,
    reason: copyReason(wallets.length, wallets, `newest buy ${newestAgeSec} s ago, price ${move} their entry`),
  };
}
