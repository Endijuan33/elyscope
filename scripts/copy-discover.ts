/**
 * One smart wallet discovery run, by hand (the agent service runs it hourly):
 * reads the Montra universe and its trades into the copy cache, scores every
 * wallet and stores the ranking. Read-only towards the chain and Montra: no
 * key, no transaction. Prints the ranking.
 *
 *   pnpm copy-discover                    # 7 days, as the agent does
 *   pnpm copy-discover --fill-days 10     # also fill the cache 10 days back (for the backtest)
 *   pnpm copy-discover --rps 8            # read faster (never on the server: the scanner shares the limit)
 */
import { config } from '../src/config.js';
import { now } from '../src/db.js';
import { cacheDb, cachePath } from '../src/copy/cache.js';
import { shortWallet } from '../src/copy/discover.js';
import { refreshUniverse, setCopyRequestRate, syncTrades } from '../src/copy/montra.js';
import { runDiscovery } from '../src/copy/refresh.js';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

const progress = (label: string) => {
  let last = 0;
  return (done: number, total: number): void => {
    if (Date.now() - last < 15_000 && done !== total) return;
    last = Date.now();
    process.stdout.write(`${label}: ${done}/${total} tokens\n`);
  };
};

async function main(): Promise<void> {
  const t = now();
  process.stdout.write(`database ${config.dbPath}\ncache ${cachePath()}\n`);
  const rps = Number(arg('--rps') ?? '0');
  if (rps > 0) setCopyRequestRate(Math.min(rps, 9));
  const fill = Number(arg('--fill-days') ?? '0');
  if (fill > 0) {
    const lookback = Math.round(fill * 86_400);
    const u = await refreshUniverse({ nowSec: t, lookbackSec: lookback });
    process.stdout.write(`universe (${fill} days): ${u.listed} tokens, ${u.requests} requests, ${u.failedPages} failed pages\n`);
    const s = await syncTrades({ nowSec: t, windowStart: t - lookback, listedSince: t - lookback, onProgress: progress('fill') });
    process.stdout.write(`fill: ${s.newTrades} new trades from ${s.fetchedTokens}/${s.tokens} tokens, ${s.requests} requests, ${s.failed} failed\n`);
  }
  const r = await runDiscovery({ nowSec: t, onProgress: progress('sync') });
  if (!r) return;
  const n = (cacheDb().prepare('select count(*) n from copy_trades').get() as { n: number }).n;
  process.stdout.write(
    `\n${r.sqd}\nmethod ${r.method}; universe ${r.universe} tokens; ${r.trades} trades in 7 days (${n} cached); ${r.wallets} wallets; ${r.eligible} eligible; ${r.ranked} ranked after the checks\nexcluded: ${JSON.stringify(r.excluded)}\n\n`,
  );
  process.stdout.write('rank  wallet          score  pnl HYPE  win rate  closed  tokens  3x  trades\n');
  r.ranking.slice(0, 30).forEach((s, i) => {
    process.stdout.write(
      `${String(i + 1).padStart(4)}  ${shortWallet(s.wallet).padEnd(14)}  ${s.score.toFixed(1).padStart(5)}  ${s.pnlHype.toFixed(2).padStart(8)}  ${s.winRate === null ? '   n/a' : `${(s.winRate * 100).toFixed(0)}%`.padStart(8)}  ${String(s.closedTrips).padStart(6)}  ${String(s.tokens).padStart(6)}  ${String(s.x3Entries).padStart(2)}  ${String(s.trades).padStart(6)}\n`,
    );
  });
}

main().catch((e: unknown) => {
  process.stderr.write(`copy-discover failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
