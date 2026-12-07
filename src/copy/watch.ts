/**
 * The copy watcher: polls the followed wallets' latest Montra trades (every
 * COPY_PARAMS.watchEveryMs) and records their fresh HYPE-quoted buys in
 * copy_signals. The agent loop turns those into copy candidates
 * (src/agent/copy.ts). Read-only towards Montra; never trades.
 */
import type { Address } from '../config.js';
import { now } from '../db.js';
import { getWalletTrades } from '../montra/api.js';
import { pool, throttle, tradeIsHype, tradePrice } from './montra.js';
import { COPY_PARAMS } from './params.js';
import { pruneCopySignals, recordCopySignal, topWallets } from './store.js';

export interface WatchResult {
  wallets: number;
  failed: number;
  newBuys: number;
}

/** One poll of the top `topN` wallets. Buys older than `maxAgeSec` (plus a minute) are not recorded. */
export async function pollTopWallets(o: { topN: number; maxAgeSec: number; nowSec?: number }): Promise<WatchResult> {
  const t = o.nowSec ?? now();
  const wallets = topWallets(o.topN).map((w) => w.wallet);
  const res: WatchResult = { wallets: wallets.length, failed: 0, newBuys: 0 };
  await pool(wallets, COPY_PARAMS.concurrency, async (w) => {
    await throttle();
    const trades = await getWalletTrades(w as Address);
    if (trades === null) {
      res.failed += 1;
      return;
    }
    for (const tr of trades) {
      if (tr.side !== 'buy' || !tr.token || tr.timestamp === null) continue;
      if (t - tr.timestamp > o.maxAgeSec + 60) continue;
      if (!tradeIsHype(tr)) continue;
      const added = recordCopySignal(
        { wallet: w, token: tr.token, txHash: tr.txHash, boughtAt: tr.timestamp, quoteWei: tr.quoteAmount, tokenAmount: tr.tokenAmount, price: tradePrice(tr) },
        t,
      );
      if (added) res.newBuys += 1;
    }
  });
  pruneCopySignals(t - 7 * 86_400);
  return res;
}
