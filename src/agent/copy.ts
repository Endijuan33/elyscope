/**
 * The copy-trade buy source (separate from the signal buys of buyPass):
 * fresh buys of the followed top wallets (copy_signals, written by the copy
 * watcher) become copy candidates under src/copy/rules.ts, and a candidate is
 * bought through the SAME path as a signal: evaluateSignal (pool re-read,
 * builder gate, sizing, risk limits, the call posted first) and sendTx() with
 * all its guards. Only the size differs (risk.copyTrade.sizeUsd) and the
 * journal and the call say "Copy buy: following N top wallets".
 *
 * Off unless risk.copyTrade.enabled: then nothing here reads, journals or buys.
 */
import type { Address } from '../config.js';
import { errMsg, logger } from '../log.js';
import { getPoolInfo, quoteBuy } from '../montra/pool.js';
import { copyTradeConfig } from '../risk.js';
import { isKilled, isPaused } from '../state.js';
import { copyDecision, type CopyBuy } from '../copy/rules.js';
import { alreadyBought, freshCopySignals, recordCopyBuy, type CopySignalRow } from '../copy/store.js';
import { evaluateSignal } from './buy.js';
import type { TickContext } from './context.js';
import { NO_META, journalSteps } from './journal.js';
import type { BuyPassResult } from './loop.js';
import { AGENT_PARAMS } from './params.js';
import { metaOf, signalByToken } from './signals.js';
import { usdToWei } from './sizing.js';

const log = logger('agent');

// token -> inputs of its last copy evaluation and whether that answer is stable.
const copyCache = new Map<string, { key: string; at: number; stable: boolean }>();

/** Tests only. */
export function resetCopyCacheForTest(): void {
  copyCache.clear();
}

const big = (v: string | null): bigint | null => {
  if (v === null || !/^\d+$/.test(v)) return null;
  return BigInt(v);
};

/** HYPE per token the agent would pay now at `sizeWei` (a fresh buy quote), or null. */
async function pricePaidNow(token: Address, sizeWei: bigint): Promise<{ price: number | null; note: string | null }> {
  try {
    const info = await getPoolInfo(token);
    if (!info) return { price: null, note: 'not a Montra launch pool' };
    const q = await quoteBuy(info, sizeWei);
    if (!q.ok || q.amountOut <= 0n) return { price: null, note: q.ok ? 'buy quote returned zero' : q.reason };
    return { price: Number(sizeWei) / Number(q.amountOut), note: null };
  } catch (e) {
    return { price: null, note: `pool read failed: ${errMsg(e)}` };
  }
}

export async function copyPass(ctx: TickContext): Promise<BuyPassResult> {
  const res: BuyPassResult = { candidates: 0, evaluated: 0, bought: 0, errors: [] };
  const cfg = copyTradeConfig(ctx.risk);
  if (!cfg.enabled) return res;

  const byToken = new Map<string, CopySignalRow[]>();
  for (const r of freshCopySignals(ctx.now - cfg.maxAgeSec, cfg.topN)) {
    let list = byToken.get(r.token);
    if (!list) byToken.set(r.token, (list = []));
    list.push(r);
  }

  for (const [tokenKey, rows] of byToken) {
    if (isKilled() || isPaused()) break;
    const token = tokenKey as Address;
    const wallets = new Set(rows.map((r) => r.wallet));
    if (wallets.size < cfg.minWallets) continue;
    // One buy per token: a token the agent holds or bought is not a candidate (no journal noise).
    if (alreadyBought(token, ctx.dryRun)) continue;
    res.candidates += 1;

    const sig = signalByToken(token);
    const key = [
      ctx.dryRun ? 'paper' : 'live',
      [...wallets].sort().join(','),
      sig?.updated_at ?? '',
      sig?.builder_verdict ?? '',
      cfg.minWallets,
      cfg.maxAgeSec,
      cfg.maxRunUpPct,
      cfg.sizeUsd,
    ].join('|');
    const seen = copyCache.get(token);
    if (seen && seen.key === key && (seen.stable || ctx.now - seen.at < AGENT_PARAMS.reevaluateSec)) continue;

    try {
      const sizeUsd = Math.min(cfg.sizeUsd, ctx.risk.maxTradeUsd);
      const sizeWei = ctx.price ? usdToWei(sizeUsd, ctx.price.usd) : null;
      const now = sizeWei !== null ? await pricePaidNow(token, sizeWei) : { price: null, note: 'HYPE/USD price unknown' };
      const buys: CopyBuy[] = rows.map((r) => ({ wallet: r.wallet, boughtAt: r.bought_at, quoteWei: big(r.quote_wei), tokenAmount: big(r.token_amount) }));
      const decision = copyDecision({
        token,
        nowSec: ctx.now,
        buys,
        cfg,
        alreadyBought: false,
        signal: sig ? { onchain_status: sig.onchain_status, builder_verdict: sig.builder_verdict } : null,
        pricePaidNow: now.price,
      });
      res.evaluated += 1;
      if (!decision.ok) {
        const reason = now.note && /price unknown/.test(decision.reason) ? `${decision.reason} (${now.note})` : decision.reason;
        journalSteps(token, sig ? metaOf(sig) : NO_META, [{ stage: 'copy', action: 'skip', reason, data: { wallets: decision.wallets } }], ctx.dryRun);
        copyCache.set(token, { key, at: ctx.now, stable: decision.stable });
        continue;
      }
      const r = await evaluateSignal(sig!, ctx, {
        copy: {
          wallets: decision.wallets,
          sizeUsd,
          reason: decision.reason,
          data: { runUpPct: Number(decision.runUpPct.toFixed(2)), entryPrice: decision.entryPrice, newestAgeSec: decision.newestAgeSec },
        },
      });
      journalSteps(r.token, r.meta, r.steps, ctx.dryRun, r.bought);
      if (r.bought && r.positionId !== undefined) {
        recordCopyBuy(r.positionId, token, decision.wallets, ctx.dryRun, ctx.now);
        res.bought += 1;
      }
      copyCache.set(token, { key, at: ctx.now, stable: r.stable });
    } catch (e) {
      copyCache.set(token, { key, at: ctx.now, stable: false });
      res.errors.push(`copy decision for ${token}: ${errMsg(e)}`);
      log.error('copy decision failed', { token, error: errMsg(e) });
    }
  }
  return res;
}
