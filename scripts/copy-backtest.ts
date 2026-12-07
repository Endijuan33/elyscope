/**
 * Copy-trading backtest over the cached Montra trades (fill the cache first:
 * `pnpm copy-discover --fill-days 10`). Read-only: no key, no transaction.
 *
 *   pnpm copy-backtest --days 3                 # the last 3 days, 7-day lookback
 *   pnpm copy-backtest --days 3 --unbiased      # also every buy the followed wallets made outside the universe
 *
 * The universe is today's boards, so it favours tokens that are still alive.
 * --unbiased reads each followed wallet's own swaps over the test window and
 * adds every Montra token they bought (dead ones included) with its full
 * history, so the copy side sees what they really bought, not only survivors.
 */
import type { Address } from '../src/config.js';
import { getToken, getWalletSwaps } from '../src/montra/api.js';
import { hourlyTopLists, runBacktest, type BacktestConfig, type BacktestSummary } from '../src/copy/backtest.js';
import { cacheDb, loadTokens, loadTrades } from '../src/copy/cache.js';
import { setCopyRequestRate, syncToken, throttle } from '../src/copy/montra.js';
import { COPY_PARAMS } from '../src/copy/params.js';
import { ownWallets } from '../src/copy/refresh.js';

const ZERO = '0x0000000000000000000000000000000000000000';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

const out = (s: string): void => {
  process.stdout.write(`${s}\n`);
};

/** Adds the tokens the followed wallets bought outside the universe, with their whole history. */
async function addWalletTokens(wallets: Set<string>, start: number, end: number): Promise<number> {
  const d = cacheDb();
  const known = new Set((d.prepare('select token from copy_tokens').all() as Array<{ token: string }>).map((r) => r.token));
  const extra = new Set<string>();
  for (const w of wallets) {
    let cursor: string | null = null;
    for (let page = 0; page < 30; page++) {
      await throttle();
      const r = await getWalletSwaps(w as Address, cursor, 100);
      if (!r) break;
      let older = false;
      for (const s of r.swaps) {
        if (s.timestamp !== null && s.timestamp < start) older = true;
        if (s.timestamp === null || s.timestamp < start || s.timestamp >= end) continue;
        if (s.kind !== 'montra' || s.inToken !== ZERO || !s.outToken) continue;
        if (!known.has(s.outToken)) extra.add(s.outToken);
      }
      if (older || !r.next) break;
      cursor = r.next;
    }
  }
  out(`unbiased: ${extra.size} tokens bought by the followed wallets outside the universe`);
  const ins = d.prepare(
    `insert or ignore into copy_tokens (token, symbol, creator, launched_at, fee_pips, swaps, last_trade_at, github, listed_at)
     values (?, ?, ?, ?, ?, ?, null, ?, 0)`,
  );
  let added = 0;
  for (const token of extra) {
    await throttle();
    const card = await getToken(token as Address);
    if (!card || !card.quote?.native) continue;
    ins.run(token, card.symbol, card.creator, card.launchedAt, card.totalFeePips, card.swaps, card.links.github.length > 0 ? 1 : 0);
    const windowStart = Math.min(start - COPY_PARAMS.lookbackSec, card.launchedAt ?? start);
    const r = await syncToken(d, { token, max_id: null }, { nowSec: end, windowStart });
    if (r.ok) added += 1;
  }
  return added;
}

function row(label: string, s: BacktestSummary, sizeUsd: number): string {
  const usd = (x: number): string => `${x >= 0 ? '+' : '-'}$${Math.abs(x * sizeUsd).toFixed(2)}`;
  const pct = (x: number | null): string => (x === null ? 'n/a' : `${(x * 100).toFixed(0)}%`);
  const mult = (x: number | null): string => (x === null ? 'n/a' : `${x.toFixed(2)}x`);
  return [
    label.padEnd(44),
    String(s.trades).padStart(6),
    String(s.tpHits).padStart(5),
    pct(s.tpRate).padStart(6),
    usd(s.realizedPnl).padStart(10),
    usd(s.markPnl).padStart(10),
    mult(s.medianMaxMultiple).padStart(8),
    mult(s.medianEndMultiple).padStart(8),
    String(s.skippedRunUp).padStart(6),
    String(s.skippedCap).padStart(5),
  ].join(' ');
}

async function main(): Promise<void> {
  const rps = Number(arg('--rps') ?? '0');
  if (rps > 0) setCopyRequestRate(Math.min(rps, 9));
  const days = Number(arg('--days') ?? '3');
  const sizeUsd = Number(arg('--size') ?? '5');
  const d = cacheDb();
  const maxT = (d.prepare('select max(t) t from copy_trades').get() as { t: number | null }).t;
  const minT = (d.prepare('select min(t) t from copy_trades').get() as { t: number | null }).t;
  if (maxT === null || minT === null) throw new Error('the copy cache is empty: run pnpm copy-discover --fill-days 10 first');
  const end = maxT + 1;
  const start = Math.floor((end - days * 86_400) / 3600) * 3600;
  const lookbackSec = COPY_PARAMS.lookbackSec;
  if (start - lookbackSec < minT - 3600) out(`note: the cache starts ${((start - lookbackSec - minT) / -3600).toFixed(1)} h after the first lookback start; early rankings see less history`);
  const universe = new Set((d.prepare('select token from copy_tokens where listed_at > 0').all() as Array<{ token: string }>).map((r) => r.token));
  const exclude = ownWallets();

  let trades = loadTrades(start - lookbackSec, end);
  let tokens = loadTokens();
  const base = { start, end, lookbackSec, topN: 20, exclude, rankTokens: universe };
  out(`window ${new Date(start * 1000).toISOString()} to ${new Date(end * 1000).toISOString()} (${days} days), lookback 7 days, ${trades.length} trades, ${universe.size} universe tokens`);
  let lists = hourlyTopLists(trades, tokens, base);
  const followed = new Set<string>();
  for (const l of lists.values()) for (const w of l) followed.add(w);
  out(`${lists.size} hourly rankings, ${followed.size} distinct wallets in the top 20 at some hour`);

  if (process.argv.includes('--unbiased')) {
    const added = await addWalletTokens(followed, start, end);
    out(`unbiased: ${added} tokens added with their trades`);
    trades = loadTrades(start - lookbackSec, end);
    tokens = loadTokens();
    lists = hourlyTopLists(trades, tokens, base);
  }

  const fees = new Map((d.prepare('select token, fee_pips from copy_tokens where fee_pips is not null').all() as Array<{ token: string; fee_pips: number }>).map((r) => [r.token, r.fee_pips]));
  const github = new Set((d.prepare('select token from copy_tokens where github = 1').all() as Array<{ token: string }>).map((r) => r.token));
  const cfg = (over: Partial<BacktestConfig>): BacktestConfig => ({
    ...base,
    topLists: lists,
    minWallets: 1,
    maxAgeSec: 120,
    maxRunUpPct: 30,
    latencySec: 20,
    maxOpenPositions: 10,
    parkAfterHours: 72,
    tpMultiple: 3,
    sellCostMultiple: 1.1,
    feePips: fees,
    defaultFeePips: 20_000,
    ...over,
  });
  const variants: Array<[string, Partial<BacktestConfig>]> = [
    ['1 wallet, run-up <= 30% (default)', {}],
    ['2 wallets, run-up <= 30%', { minWallets: 2 }],
    ['1 wallet, run-up <= 30%, GitHub link only', { tokenFilter: (t) => github.has(t) }],
    ['1 wallet, run-up <= 30%, no position cap', { maxOpenPositions: 1_000_000 }],
    ['1 wallet, universe tokens only (biased)', { tokenFilter: (t) => universe.has(t) }],
  ];
  out(`\nper copy: ${sizeUsd} USD at a constant HYPE price; realized = take-profit sales only; mark = realized + held at the last price`);
  out(`${'variant'.padEnd(44)} ${'trades'.padStart(6)} ${'3x'.padStart(5)} ${'3x %'.padStart(6)} ${'realized'.padStart(10)} ${'mark'.padStart(10)} ${'med max'.padStart(8)} ${'med end'.padStart(8)} ${'runup'.padStart(6)} ${'cap'.padStart(5)}`);
  for (const [label, over] of variants) {
    const r = runBacktest(trades, tokens, cfg(over));
    out(row(label, r.summary, sizeUsd));
    if (label.includes('(default)')) {
      const top = [...r.trades].sort((a, b) => b.maxMultiple - a.maxMultiple);
      out(`  default trades: ${r.trades.length}; best max ${top[0]?.maxMultiple.toFixed(2) ?? 'n/a'}x; ` +
        `ended below cost ${r.trades.filter((t) => !t.hitTp && t.endMultiple < 1).length}; still open < 24 h before the end ${r.trades.filter((t) => end - t.entryAt < 86_400 && !t.hitTp).length}`);
    }
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`copy-backtest failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
