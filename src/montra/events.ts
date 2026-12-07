/**
 * TokenLaunched log polling on the LaunchFactory proxy (phase 1 watcher).
 * Docs: docs/montra/pages/21-events-to-index.md. Event ABI: src/montra/abis/LaunchFactory.ts.
 *
 * As-built notes (measured on chain 2026-12-06):
 * - Blocks are about 0.11 s apart and the factory sees roughly 330 launches an
 *   hour (997 TokenLaunched in the last 100,000 blocks).
 * - eth_getLogs range: rpc.montramarkets.xyz refuses more than 10,000 blocks
 *   (-32005 "query exceeds max block range 10000"); rpc.elysium.kinetiq.xyz
 *   answered 100,000. Chunks start at 10,000 blocks and halve on a range error.
 * - The factory proxy was deployed in block 588,508 (2026-11-04T22:43:01Z),
 *   found by binary search over historical eth_getCode. Scanning from there is
 *   ~1,820 chunks, too slow for a first start, so startBlock() is a recent
 *   window (START_WINDOW_BLOCKS, about 3 hours) never earlier than deployment.
 * - fetchLaunchEvents never returns a partial range: if a chunk still fails
 *   after retries it throws, so a watcher keeps its cursor and misses nothing.
 *
 * INTERFACE OWNED BY CORE (keep these names and shapes). Bodies: montra layer.
 */
import { BaseError, getAbiItem, type Hex } from 'viem';
import { publicClient } from '../chain.js';
import type { Address } from '../config.js';
import { errMsg, logger } from '../log.js';
import { launchFactoryAbi } from './abis/index.js';
import { MONTRA } from './addresses.js';

export interface LaunchEvent {
  token: Address;
  creator: Address;
  poolId: Hex;
  configId: bigint;
  quote: Address;
  quoteIsCurrency0: boolean;
  supply: bigint;
  startTick: number;
  feeRecipient: Address;
  feeLocked: boolean;
  firstBuyIn: bigint;
  firstBuyOut: bigint;
  blockNumber: bigint;
  txHash: Hex;
  logIndex: number;
}

const log = logger('montra-events');

/** The LaunchFactory proxy's deployment block on Elysium: no launch comes before it. */
export const FACTORY_DEPLOY_BLOCK = 588_508n;
/** First start without a cursor: this many blocks back from the head (about 3 hours at 0.11 s blocks). */
export const START_WINDOW_BLOCKS = 100_000n;
/** eth_getLogs chunk to start with (the tightest public RPC's limit). */
export const MAX_CHUNK_BLOCKS = 10_000n;
const MAX_FAILURES_PER_CHUNK = 3;
const RETRY_DELAY_MS = 500;

const TOKEN_LAUNCHED = getAbiItem({ abi: launchFactoryAbi, name: 'TokenLaunched' });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** True for an RPC's "too many blocks / too many results" refusal of eth_getLogs. */
export function isRangeError(err: unknown): boolean {
  const parts: string[] = [];
  let limitCode = false;
  const visit = (e: unknown): void => {
    if (!e || typeof e !== 'object') return;
    const o = e as { code?: unknown; message?: unknown; details?: unknown; shortMessage?: unknown };
    if (o.code === -32005) limitCode = true;
    for (const v of [o.message, o.details, o.shortMessage]) if (typeof v === 'string') parts.push(v);
  };
  if (err instanceof BaseError) {
    err.walk((e) => {
      visit(e);
      return false;
    });
  } else {
    visit(err);
  }
  if (limitCode) return true;
  return /block range|range (is )?too (large|wide|big)|max(imum)? (block )?range|exceeds? (the )?(max|limit)|too many (blocks|results|logs)|more than \d+ (results|logs|blocks)|limit exceeded|query returned more than/i.test(
    parts.join(' | '),
  );
}

export async function latestBlock(): Promise<bigint> {
  return publicClient.getBlockNumber({ cacheTime: 0 });
}

/** First block worth scanning when there is no saved cursor (the factory proxy's deployment, or a recent window). */
export async function startBlock(): Promise<bigint> {
  const head = await latestBlock();
  const recent = head > START_WINDOW_BLOCKS ? head - START_WINDOW_BLOCKS : 0n;
  return recent > FACTORY_DEPLOY_BLOCK ? recent : FACTORY_DEPLOY_BLOCK;
}

/** TokenLaunched logs in [fromBlock, toBlock], chunked to respect RPC range limits, in chain order. */
export async function fetchLaunchEvents(fromBlock: bigint, toBlock: bigint): Promise<LaunchEvent[]> {
  if (toBlock < fromBlock) return [];
  const out: LaunchEvent[] = [];
  let chunk = MAX_CHUNK_BLOCKS;
  let start = fromBlock;
  let failures = 0;
  while (start <= toBlock) {
    const end = start + chunk - 1n < toBlock ? start + chunk - 1n : toBlock;
    try {
      const logs = await publicClient.getLogs({
        address: MONTRA.LaunchFactory,
        event: TOKEN_LAUNCHED,
        fromBlock: start,
        toBlock: end,
        strict: true,
      });
      for (const l of logs) {
        if (l.removed || l.blockNumber === null || l.transactionHash === null || l.logIndex === null) continue;
        if (l.address.toLowerCase() !== MONTRA.LaunchFactory.toLowerCase()) continue;
        const a = l.args;
        out.push({
          token: a.token,
          creator: a.creator,
          poolId: a.poolId,
          configId: a.configId,
          quote: a.quote,
          quoteIsCurrency0: a.quoteIsCurrency0,
          supply: a.supply,
          startTick: a.startTick,
          feeRecipient: a.feeRecipient,
          feeLocked: a.feeLocked,
          firstBuyIn: a.firstBuyIn,
          firstBuyOut: a.firstBuyOut,
          blockNumber: l.blockNumber,
          txHash: l.transactionHash,
          logIndex: l.logIndex,
        });
      }
      start = end + 1n;
      failures = 0;
    } catch (e) {
      if (isRangeError(e) && chunk > 1n) {
        chunk = chunk / 2n;
        log.debug('getLogs range refused, halving the chunk', { blocks: chunk.toString() });
        continue;
      }
      failures++;
      if (failures >= MAX_FAILURES_PER_CHUNK) {
        throw new Error(`TokenLaunched logs for blocks ${start}-${end} could not be read: ${errMsg(e)}`);
      }
      log.warn('getLogs failed, retrying', { fromBlock: start.toString(), toBlock: end.toString(), error: errMsg(e) });
      await sleep(RETRY_DELAY_MS * failures);
    }
  }
  out.sort((x, y) => (x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1));
  return out;
}
