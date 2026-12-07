/**
 * The hourly smart wallet discovery run: read the universe and its new trades
 * from Montra, score every wallet over the lookback (src/copy/discover.ts),
 * check the best candidates once more (a token creator on Montra, a contract
 * on chain: both never followed) and store the ranking. Read-only towards the
 * chain and Montra; writes only the copy tables and the trade cache.
 */
import { publicClient } from '../chain.js';
import { config, type Address } from '../config.js';
import { now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { getWalletLaunchCount } from '../montra/api.js';
import { cacheDb, loadTokens, loadTrades, type CacheDb } from './cache.js';
import { rankWallets, walletStats, type WalletStats } from './discover.js';
import { pool, pruneCache, refreshUniverse, syncTrades, throttle } from './montra.js';
import { COPY_PARAMS } from './params.js';
import { probeSqd } from './sqd.js';
import { saveRanking, type DiscoveryMeta } from './store.js';

const log = logger('copy');

/** Every wallet this project controls: never followed. */
export function ownWallets(): Set<string> {
  const out = new Set<string>();
  for (const a of [...Object.values(config.wallets), config.costsAddress, config.token, config.splitter]) {
    if (a) out.add(a.toLowerCase());
  }
  return out;
}

/** EIP-7702 delegated accounts carry 0xef0100 + address as code: still a person's wallet. */
export function isContractCode(code: string | undefined | null): boolean {
  if (!code || code === '0x') return false;
  return !/^0xef0100[0-9a-fA-F]{40}$/.test(code);
}

export type Verifier = (wallet: string) => Promise<string | null>;

/** Why a candidate is never followed after the API and chain checks, or null. Unknown answers do not exclude. */
export const verifyWallet: Verifier = async (wallet) => {
  await throttle();
  const launches = await getWalletLaunchCount(wallet as Address);
  if (launches !== null && launches > 0) return `token creator (${launches} launch${launches === 1 ? '' : 'es'} on Montra)`;
  try {
    const code = await publicClient.getCode({ address: wallet as Address });
    if (isContractCode(code)) return 'a contract, not a wallet';
  } catch (e) {
    log.warn('copy: getCode failed', { wallet, error: errMsg(e) });
  }
  return null;
};

/** Runs the verifier over the best candidates; returns those that pass, in order. */
export async function verifyRanked(ranked: readonly WalletStats[], verify: Verifier, limit: number = COPY_PARAMS.verifyCandidates): Promise<WalletStats[]> {
  const head = ranked.slice(0, limit);
  const verdicts = new Map<string, string | null>();
  await pool(head, COPY_PARAMS.concurrency, async (s) => {
    verdicts.set(s.wallet, await verify(s.wallet));
  });
  const out: WalletStats[] = [];
  for (const s of head) {
    const why = verdicts.get(s.wallet) ?? null;
    if (why) s.excluded = why;
    else out.push(s);
  }
  return out;
}

export interface DiscoveryResult extends DiscoveryMeta {
  ranking: WalletStats[];
  requests: number;
  newTrades: number;
}

let sqdNote: string | null = null;

/** One discovery run. Never throws for an API failure (a failed page waits for the next run). */
export async function runDiscovery(
  o: { nowSec?: number; d?: CacheDb; verify?: Verifier; onProgress?: (done: number, total: number) => void; stop?: () => boolean } = {},
): Promise<DiscoveryResult | null> {
  const t = o.nowSec ?? now();
  const d = o.d ?? cacheDb();
  if (sqdNote === null) sqdNote = (await probeSqd(config.chainId)).note;
  const lookback = COPY_PARAMS.lookbackSec;
  const uni = await refreshUniverse({ nowSec: t, lookbackSec: lookback, d, stop: o.stop });
  const sync = await syncTrades({ nowSec: t, windowStart: t - lookback, listedSince: t - lookback, d, onProgress: o.onProgress, stop: o.stop });
  // Stopped half way: keep the last ranking rather than store one from partial data.
  if (o.stop?.()) return null;
  pruneCache(t, d);
  const trades = loadTrades(t - lookback, t + 1, d);
  const stats = walletStats(trades, loadTokens(d), { fromT: t - lookback, toT: t + 1, exclude: ownWallets() });
  const ranked = await verifyRanked(rankWallets(stats.values()), o.verify ?? verifyWallet);
  const excluded: Record<string, number> = {};
  for (const s of stats.values()) {
    if (!s.excluded) continue;
    const k = s.excluded.replace(/\d+/g, 'N');
    excluded[k] = (excluded[k] ?? 0) + 1;
  }
  const meta: DiscoveryMeta = {
    at: t,
    method: COPY_PARAMS.method,
    source: 'Montra API trades (HYPE-quoted launches)',
    sqd: sqdNote,
    lookbackSec: lookback,
    universe: (d.prepare('select count(*) n from copy_tokens where listed_at >= ?').get(t - lookback) as { n: number }).n,
    trades: trades.length,
    wallets: stats.size,
    eligible: [...stats.values()].filter((s) => s.excluded === null && s.ineligible === null).length,
    ranked: ranked.length,
    excluded,
  };
  saveRanking(ranked, meta, t);
  log.info('copy discovery done', { ...meta, universeListed: uni.listed, requests: uni.requests + sync.requests, newTrades: sync.newTrades, failed: sync.failed });
  return { ...meta, ranking: ranked, requests: uni.requests + sync.requests, newTrades: sync.newTrades };
}
