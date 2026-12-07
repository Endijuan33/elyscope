/**
 * Phase 3a: writes docs/dryrun-report.md for the last 24 h (or --hours N) from
 * the journal only (signals, decisions, trades, positions). Read-only on the
 * database, no network, sends nothing.
 *
 *   pnpm dryrun-report
 *   pnpm dryrun-report --hours 48 --out /tmp/report.md
 */
import { writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { formatEther } from 'viem';
import { buildDryrunReport } from '../src/agent/report.js';
import { config } from '../src/config.js';
import { now } from '../src/db.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const hours = Number(arg('--hours') ?? 24);
if (!(Number.isFinite(hours) && hours > 0)) {
  console.error('--hours must be a positive number');
  process.exit(1);
}
const outArg = arg('--out');
const out = outArg ? (isAbsolute(outArg) ? outArg : join(process.cwd(), outArg)) : join(config.root, 'docs', 'dryrun-report.md');

const to = now();
const from = to - Math.round(hours * 3600);
const { stats, markdown } = buildDryrunReport(from, to);
writeFileSync(out, markdown);

console.log(`wrote ${out}`);
console.log(
  [
    `signals ${stats.signals.total} (pass ${stats.signals.pass})`,
    `evaluated ${stats.evaluatedTokens}`,
    `buys ${stats.buys.count}`,
    `sells ${stats.sells.count}`,
    `realized ${formatEther(stats.realized.pnlWei)} HYPE on ${stats.realized.closed} closed`,
    `risk refusals ${stats.riskRefusals.reduce((a, r) => a + r.count, 0)}`,
  ].join(' | '),
);
