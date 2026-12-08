/**
 * Backfills the tracked whales' Hyperliquid fills from the SQD portal
 * (dataset hyperliquid-fills) into per coin and minute buckets, cached per
 * block range so a rerun only fetches what is missing. Read-only, no key
 * needed (SQD_API_KEY, when set, raises the portal's limits).
 *
 *   pnpm perps-sqd-backfill --days 30            # into data/perps-sqd
 *   pnpm perps-sqd-backfill --days 30 --db       # also into the database (perps_whale_flow, source sqd)
 *
 * The wallet list is today's public leaderboard (largest accounts that traded
 * in the last week), saved once in data/perps-sqd/whales.json: using today's
 * list on old fills favours wallets that are still big (survivorship).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { leaderboard } from '../src/perps/api.js';
import { loadPerps } from '../src/perps/config.js';
import { flowBuckets, saveFlow, sqdHead, streamFills, type FlowBucket } from '../src/perps/sqd.js';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}
const out = (s: string): void => void process.stdout.write(`${s}\n`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const DIR = arg('--data') ?? join(config.root, 'data', 'perps-sqd');
const DAYS = Number(arg('--days') ?? 14);
/** About 14 HyperCore blocks a second (measured 2026-12-07): 400k blocks is about 8 hours (--chunk to change). */
const CHUNK = Number(arg('--chunk') ?? 400_000);
const BLOCKS_PER_SEC = 14;

export interface ChunkFile {
  fromBlock: number;
  toBlock: number;
  fromTime: number | null;
  toTime: number | null;
  fills: number;
  buckets: FlowBucket[];
}

async function main(): Promise<void> {
  mkdirSync(join(DIR, 'chunks'), { recursive: true });
  const wf = join(DIR, 'whales.json');
  if (!existsSync(wf)) {
    const cfg = loadPerps().whales;
    const rows = await leaderboard(cfg.minAccountUsd, cfg.topWallets);
    if (!rows) throw new Error('leaderboard not readable');
    writeFileSync(wf, JSON.stringify(rows.map((r) => r.address)));
  }
  const whales = JSON.parse(readFileSync(wf, 'utf8')) as string[];
  const head = await sqdHead();
  if (head === null) throw new Error('SQD head not readable');
  const first = head - DAYS * 86400 * BLOCKS_PER_SEC;
  out(`# ${whales.length} wallets, blocks ${first} to ${head} (about ${DAYS} days), chunks of ${CHUNK}`);
  const done = new Set(readdirSync(join(DIR, 'chunks')).map((f) => Number(f.replace('.json', ''))));
  for (let from = Math.floor(first / CHUNK) * CHUNK; from + CHUNK <= head; from += CHUNK) {
    if (done.has(from)) continue;
    const to = from + CHUNK - 1;
    const file: ChunkFile = { fromBlock: from, toBlock: to, fromTime: null, toTime: null, fills: 0, buckets: [] };
    const merged = new Map<string, FlowBucket>();
    let fills = 0;
    let cursor = from;
    while (cursor <= to) {
      const r = await streamFills(cursor, to, whales);
      if (!r.ok) {
        const wait = r.retryAfterMs ?? 15_000;
        out(`# ${r.reason}, waiting ${Math.round(wait / 1000)} s`);
        await sleep(wait);
        continue;
      }
      fills += r.chunk.fills.length;
      for (const b of flowBuckets(r.chunk.fills, null)) {
        const k = `${b.coin}|${b.minute}`;
        const m = merged.get(k);
        if (m) {
          m.buy += b.buy;
          m.sell += b.sell;
          m.n += b.n;
        } else merged.set(k, b);
      }
      if (r.chunk.lastTime !== null) {
        file.toTime = r.chunk.lastTime;
        file.fromTime ??= r.chunk.fills[0]?.time ?? r.chunk.lastTime;
      }
      if (r.chunk.lastBlock === null || r.chunk.lastBlock >= to) break;
      cursor = r.chunk.lastBlock + 1;
      await sleep(1_000);
    }
    file.fills = fills;
    file.buckets = [...merged.values()];
    writeFileSync(join(DIR, 'chunks', `${from}.json`), JSON.stringify(file));
    if (process.argv.includes('--db')) saveFlow(file.buckets, 'sqd');
    out(`chunk ${from}: ${fills} fills${file.toTime ? `, up to ${new Date(file.toTime).toISOString()}` : ''}`);
    await sleep(2_000);
  }
  out('done');
}

main().catch((e: unknown) => {
  process.stderr.write(`sqd backfill failed: ${String(e)}\n`);
  process.exitCode = 1;
});
