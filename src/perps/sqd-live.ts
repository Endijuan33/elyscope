/**
 * The tracked whales' fills from the SQD portal in real time: every minute,
 * the blocks since the last one read (kv perps:sqd_block). The portal counts
 * as live when its last block is less than SQD_LIVE_LAG_SEC old; otherwise the
 * public trade stream (src/perps/trades.ts) is the source for the context.
 */
import { kvGet, kvSet } from '../db.js';
import { logger } from '../log.js';
import { flowBuckets, saveFlow, sqdHead, streamFills } from './sqd.js';

const log = logger('perps-sqd-live');

export const SQD_LIVE_LAG_SEC = 180;
const KEY = 'perps:sqd_block';

export class SqdLive {
  /** ms of the last block read, and since when the feed has been live without a gap. */
  lastBlockTime: number | null = null;
  liveSince: number | null = null;

  async poll(whales: string[], perpCoins: ReadonlySet<string>): Promise<void> {
    if (!whales.length) return;
    let from = Number(kvGet(KEY) ?? NaN) + 1;
    if (!Number.isFinite(from)) {
      const head = await sqdHead();
      if (head === null) return this.down();
      from = head - 1_000;
    }
    const r = await streamFills(from, null, whales);
    if (!r.ok) {
      log.warn('sqd poll failed', { reason: r.reason });
      return this.down();
    }
    saveFlow(flowBuckets(r.chunk.fills, perpCoins), 'sqd');
    if (r.chunk.lastBlock !== null) kvSet(KEY, String(r.chunk.lastBlock));
    if (r.chunk.lastTime !== null) this.lastBlockTime = r.chunk.lastTime;
    if (this.lastBlockTime !== null && Date.now() - this.lastBlockTime < SQD_LIVE_LAG_SEC * 1000) this.liveSince ??= Date.now();
    else this.down();
  }

  private down(): void {
    this.liveSince = null;
  }

  coveredFor(ms: number): boolean {
    return this.liveSince !== null && Date.now() - this.liveSince >= ms;
  }
}
