/**
 * Backtest of the Hyperliquid perps score (src/perps/score.ts, Glint's rules)
 * on real Hyperliquid history: hourly candles (the last 5000 hours the API
 * keeps, about 208 days) and the hourly funding history. Read-only, no key.
 *
 *   pnpm perps-backtest                     # fetch (paced, cached in data/perps-backtest) and report
 *   pnpm perps-backtest --data <dir> --coins 50 --json out.json
 *   pnpm perps-backtest --sqd data/perps-sqd     # also the whale flow study on the SQD history
 *
 * The universe is today's top coins by volume (--coins, default 50), from which
 * every hour takes the top 30 by trailing 24 h volume: coins that were big
 * earlier but are delisted now are missing (survivorship). Open interest has
 * no history, so it is not used (the score never used it).
 *
 * Stop loss and take profit are picked on the first half of the period only
 * and then checked on the second half (walk forward), so the numbers reported
 * for the second half are out of sample.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { candles, fundingHistory, metaAndAssetCtxs } from '../src/perps/api.js';
import { hasEdge, runBacktest, stats, type BtCall, type BtStats } from '../src/perps/backtest.js';
import { HOUR_MS, type Candle } from '../src/perps/outcome.js';
import { simulatePaper, type FundingPoint, type PaperRules } from '../src/perps/paper.js';
import { BANDS } from '../src/perps/config.js';
import { addBuckets, whaleStudy, type FlowByCoinHour } from '../src/perps/whale-backtest.js';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}
const out = (s: string): void => void process.stdout.write(`${s}\n`);

const DIR = arg('--data') ?? join(config.root, 'data', 'perps-backtest');
const TOP = Number(arg('--coins') ?? 50);
const THRESHOLD = 50;
const BASE_PAPER: PaperRules = { notionalUsd: 30, leverage: 3, takeProfitPct: 5, stopLossPct: 5, maxHoldHours: 24, takerFeePct: 0.045 };
const CAPS = { cooldownHours: 12, maxPerHour: 2, maxPerDay: 8 };

async function fetchAll(): Promise<void> {
  mkdirSync(DIR, { recursive: true });
  const coinsFile = join(DIR, 'coins.json');
  if (!existsSync(coinsFile)) {
    const m = await metaAndAssetCtxs();
    if (!m) throw new Error('metaAndAssetCtxs failed');
    const coins = m.universe
      .map((u, i) => ({ coin: u.name, del: u.isDelisted === true, vol: Number(m.ctxs[i]?.dayNtlVlm) }))
      .filter((c) => !c.del && Number.isFinite(c.vol))
      .sort((a, b) => b.vol - a.vol)
      .slice(0, TOP)
      .map((c) => c.coin);
    writeFileSync(coinsFile, JSON.stringify(coins));
  }
  const coins = JSON.parse(readFileSync(coinsFile, 'utf8')) as string[];
  const end = Date.now();
  const start = end - 5000 * HOUR_MS;
  for (const coin of coins) {
    const f = join(DIR, `${coin}_candles.json`);
    if (existsSync(f)) continue;
    const c = await candles(coin, '1h', start, end);
    if (!c) throw new Error(`candles ${coin} failed`);
    writeFileSync(f, JSON.stringify(c.map((x) => ({ t: x.t, o: String(x.o), h: String(x.h), l: String(x.l), c: String(x.c), v: String(x.v), n: x.n }))));
    out(`# candles ${coin}: ${c.length}`);
  }
  for (const coin of coins) {
    const f = join(DIR, `${coin}_funding.json`);
    if (existsSync(f)) continue;
    const all: unknown[] = [];
    let t = start;
    for (;;) {
      const rows = await fundingHistory(coin, t, end);
      if (!rows) throw new Error(`funding ${coin} failed`);
      all.push(...rows);
      if (rows.length < 500) break;
      t = rows[rows.length - 1]!.time + 1;
    }
    writeFileSync(f, JSON.stringify(all));
    out(`# funding ${coin}: ${all.length}`);
  }
}

function load(): { candles: Record<string, Candle[]>; funding: Record<string, FundingPoint[]> } {
  const coins = JSON.parse(readFileSync(join(DIR, 'coins.json'), 'utf8')) as string[];
  const cs: Record<string, Candle[]> = {};
  const fs: Record<string, FundingPoint[]> = {};
  for (const coin of coins) {
    const cf = join(DIR, `${coin}_candles.json`);
    const ff = join(DIR, `${coin}_funding.json`);
    if (!existsSync(cf) || !existsSync(ff)) continue;
    const raw = JSON.parse(readFileSync(cf, 'utf8')) as Array<Record<string, string | number>>;
    cs[coin] = raw.map((c) => ({ t: Number(c.t), o: Number(c.o), h: Number(c.h), l: Number(c.l), c: Number(c.c), v: Number(c.v), n: Number(c.n) })).sort((a, b) => a.t - b.t);
    fs[coin] = (JSON.parse(readFileSync(ff, 'utf8')) as Array<{ time: number; fundingRate: string }>).map((f) => ({ time: f.time, rate: Number(f.fundingRate) }));
  }
  return { candles: cs, funding: fs };
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const pct = (v: number | null): string => (v === null ? 'unknown' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`);

function line(label: string, s: BtStats): string {
  return `${label.padEnd(22)} n=${String(s.n).padStart(5)}  hit(+5% in 24h)=${String(s.hits).padStart(4)}/${String(s.n).padEnd(5)} ${s.hitRatePct === null ? 'unknown' : `${s.hitRatePct.toFixed(1)}%`}  avg24h=${pct(s.avg24hPct)}  median24h=${pct(s.median24hPct)}  up24h=${s.up24hPct === null ? 'unknown' : `${s.up24hPct.toFixed(1)}%`}  paper avg ROE=${pct(s.paperAvgRoePct)} (${s.paperWins}/${s.paperClosed} won, sum $${s.paperSumUsd ?? 'unknown'})`;
}

async function main(): Promise<void> {
  if (!process.argv.includes('--no-fetch')) await fetchAll();
  const data = load();
  const coins = Object.keys(data.candles);
  out(`# ${coins.length} coins loaded from ${DIR}`);
  const report: Record<string, unknown> = {};

  const base = runBacktest({ ...data, topN: 30, threshold: THRESHOLD, ...CAPS, paper: BASE_PAPER });
  const mid = base.from + (base.to - base.from) / 2;
  out(`# period ${day(base.from)} to ${day(base.to)} (${Math.round((base.to - base.from) / HOUR_MS)} hours), first half until ${day(mid)}`);
  out(`# every qualifying hour (overlapping) and posted = after a ${CAPS.cooldownHours} h cooldown per coin, ${CAPS.maxPerHour}/hour, ${CAPS.maxPerDay}/day`);
  out('');
  out('## baseline: every gated top-30 coin hour, in the direction the score gave');
  out(line('baseline long', base.baseline.long));
  out(line('baseline short', base.baseline.short));
  report.baseline = base.baseline;
  report.period = { from: base.from, to: base.to };

  const groups: Record<string, BtCall[]> = {};
  const add = (k: string, c: BtCall): void => void (groups[k] ??= []).push(c);
  for (const c of base.calls) {
    add(`all ${c.direction}`, c);
    add(`all ${c.direction} ${c.band}`, c);
    if (c.posted) {
      add(`posted ${c.direction}`, c);
      add(`posted ${c.direction} ${c.band}`, c);
    }
    add(`${c.at < mid ? 'h1' : 'h2'} ${c.direction} ${c.band}`, c);
    add(`${c.at < mid ? 'h1' : 'h2'} ${c.direction}`, c);
    if (c.posted) {
      add(`${c.at < mid ? 'posted h1' : 'posted h2'} ${c.direction}`, c);
      add(`${c.at < mid ? 'posted h1' : 'posted h2'} ${c.direction} ${c.band}`, c);
    }
  }
  out('');
  out(`## calls at score >= ${THRESHOLD} (paper: $30 notional, 3x, stop 5%, take profit 5%, 24 h, fees and funding)`);
  const table: Record<string, BtStats> = {};
  for (const side of ['long', 'short'] as const) {
    for (const scope of ['all', 'posted', 'h1', 'h2', 'posted h1', 'posted h2']) {
      const k = `${scope} ${side}`;
      table[k] = stats(groups[k] ?? []);
      out(line(k, table[k]));
      for (const b of BANDS) {
        const kb = `${k} ${b}`;
        table[kb] = stats(groups[kb] ?? []);
        if (table[kb].n) out(line(`  ${kb}`, table[kb]));
      }
    }
  }
  report.table = table;

  // Edge per side and band, judged on all qualifying hours against the baseline, and stable in both halves.
  const edge: Record<string, boolean> = {};
  out('');
  out('## edge (beats the baseline of its side, positive avg 24 h move and paper ROE, n >= 30, in both halves)');
  for (const side of ['long', 'short'] as const) {
    for (const b of BANDS) {
      const all = table[`all ${side} ${b}`]!;
      const h1 = table[`h1 ${side} ${b}`]!;
      const h2 = table[`h2 ${side} ${b}`]!;
      const ok = hasEdge(all, base.baseline[side]) && hasEdge(h1, base.baseline[side], 15) && hasEdge(h2, base.baseline[side], 15);
      edge[`${side} ${b}`] = ok;
      out(`${side} ${b}: ${ok ? 'EDGE' : 'no edge'} (n=${all.n}, first half n=${h1.n}, second half n=${h2.n})`);
    }
  }
  report.edge = edge;

  // Stop loss and take profit: picked on the first half (posted calls of the edge bands), checked on the second.
  const edgeKeys = Object.entries(edge).filter(([, v]) => v).map(([k]) => k);
  const inEdge = (c: BtCall): boolean => edgeKeys.includes(`${c.direction} ${c.band}`);
  out('');
  out('## stop loss / take profit grid on the edge bands (posted calls), picked on the first half, checked on the second');
  const grid: Array<{ sl: number; tp: number; hold: number; h1: BtStats; h2: BtStats }> = [];
  const postedEdge = base.calls.filter((c) => c.posted && inEdge(c));
  // Re-simulates only the paper side of the same posted calls (the calls do not depend on the stop or the target).
  const resim = (paper: PaperRules): BtCall[] =>
    postedEdge.map((c) => {
      const after = data.candles[c.coin]!.filter((x) => x.t >= c.at && x.t < c.at + (paper.maxHoldHours + 2) * HOUR_MS);
      return { ...c, paper: simulatePaper(c.direction, c.entry, c.at, after, HOUR_MS, data.funding[c.coin] ?? [], paper, base.to) };
    });
  const meanSe = (rows: BtCall[]): string => {
    const r = rows.filter((c) => c.paper.closed).map((c) => c.paper.roePct!);
    const m = r.reduce((a, b) => a + b, 0) / Math.max(1, r.length);
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, r.length - 1));
    return `n=${r.length}, mean ROE ${m.toFixed(2)}%, standard error ${(sd / Math.sqrt(Math.max(1, r.length))).toFixed(2)}%`;
  };
  if (edgeKeys.length) {
    for (const sl of [2, 3, 4, 5, 6, 8, 10]) {
      for (const tp of [3, 5, 8, 10, 15, 20]) {
        for (const hold of [24, 48]) {
          const rows = resim({ ...BASE_PAPER, stopLossPct: sl, takeProfitPct: tp, maxHoldHours: hold });
          grid.push({ sl, tp, hold, h1: stats(rows.filter((c) => c.at < mid)), h2: stats(rows.filter((c) => c.at >= mid)) });
        }
      }
    }
    grid.sort((a, b) => (b.h1.paperAvgRoePct ?? -1e9) - (a.h1.paperAvgRoePct ?? -1e9));
    for (const g of grid.slice(0, 15)) {
      out(`stop ${g.sl}% tp ${g.tp}% hold ${g.hold}h: first half ROE ${pct(g.h1.paperAvgRoePct)} (${g.h1.paperWins}/${g.h1.paperClosed}, $${g.h1.paperSumUsd}), second half ROE ${pct(g.h2.paperAvgRoePct)} (${g.h2.paperWins}/${g.h2.paperClosed}, $${g.h2.paperSumUsd})`);
    }
    const best = grid[0]!;
    const rows = resim({ ...BASE_PAPER, stopLossPct: best.sl, takeProfitPct: best.tp, maxHoldHours: best.hold });
    out(`chosen on the first half: stop ${best.sl}%, take profit ${best.tp}%, hold ${best.hold} h`);
    out(`  first half (in sample): ${meanSe(rows.filter((c) => c.at < mid))}`);
    out(`  second half (out of sample): ${meanSe(rows.filter((c) => c.at >= mid))}`);
    for (const k of edgeKeys) {
      const part = rows.filter((c) => `${c.direction} ${c.band}` === k);
      out(`  ${k}: first half ${meanSe(part.filter((c) => c.at < mid))}; second half ${meanSe(part.filter((c) => c.at >= mid))}`);
      const closed = part.filter((c) => c.paper.closed);
      const by = (r: string): number => closed.filter((c) => c.paper.exitReason === r).length;
      out(`    exits: ${by('take_profit')} take profit, ${by('stop_loss')} stop loss, ${by('time')} time; result $${closed.reduce((a, c) => a + c.paper.pnlUsd!, 0).toFixed(2)} on $10 margin each`);
    }
    report.chosen = { sl: best.sl, tp: best.tp, hold: best.hold };
  } else out('no band has an edge: nothing to trade');
  report.grid = grid.slice(0, 40);

  // Whale flow from the SQD portal history (scripts/perps-sqd-backfill.ts), only where it exists.
  const sqdDir = arg('--sqd');
  if (sqdDir && existsSync(join(sqdDir, 'chunks'))) {
    const flow: FlowByCoinHour = new Map();
    let from = Infinity;
    let to = -Infinity;
    let fills = 0;
    for (const f of readdirSync(join(sqdDir, 'chunks'))) {
      const ch = JSON.parse(readFileSync(join(sqdDir, 'chunks', f), 'utf8')) as { fromTime: number | null; toTime: number | null; fills: number; buckets: Array<{ coin: string; minute: number; buy: number; sell: number }> };
      if (ch.fromTime === null || ch.toTime === null) continue;
      addBuckets(flow, ch.buckets);
      from = Math.min(from, ch.fromTime);
      to = Math.max(to, ch.toTime);
      fills += ch.fills;
    }
    // Whole hours only, and only hours with 24 h of candles after them.
    const start = Math.ceil(from / HOUR_MS) * HOUR_MS;
    const end = Math.min(Math.floor(to / HOUR_MS) * HOUR_MS, base.to - 25 * HOUR_MS);
    out('');
    out(`## whale flow (SQD hyperliquid-fills, tracked wallets): ${fills} fills, ${day(start)} ${new Date(start).toISOString().slice(11, 16)} to ${day(end)} ${new Date(end).toISOString().slice(11, 16)} UTC (${Math.round((end - start) / HOUR_MS)} hours)`);
    for (const minUsd of [100_000, 500_000]) {
      const w = whaleStudy(data.candles, base.calls, flow, start, end, minUsd);
      out(`# net flow of at least $${minUsd.toLocaleString('en-US')} in the hour before`);
      out(line('  calls, whales agree', w.calls.agree));
      out(line('  calls, whales disagree', w.calls.disagree));
      out(line('  calls, whales quiet', w.calls.quiet));
      out(line('  whales alone long', w.alone.long));
      out(line('  whales alone short', w.alone.short));
      out(line('  window baseline long', w.baseline.long));
      out(line('  window baseline short', w.baseline.short));
      const whales = (report.whales ??= {}) as Record<string, unknown>;
      whales[String(minUsd)] = w;
    }
  }
  const jf = arg('--json');
  if (jf) writeFileSync(jf, JSON.stringify(report, null, 1));
}

main().catch((e: unknown) => {
  process.stderr.write(`perps backtest failed: ${String(e)}\n`);
  process.exitCode = 1;
});
