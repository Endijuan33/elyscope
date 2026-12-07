import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/chain.js', async () => (await import('./helpers/fake-rpc.js')).chainModule());

import { hexToBigInt, LimitExceededRpcError, numberToHex, type Hex } from 'viem';
import {
  FACTORY_DEPLOY_BLOCK,
  fetchLaunchEvents,
  isRangeError,
  latestBlock,
  MAX_CHUNK_BLOCKS,
  START_WINDOW_BLOCKS,
  startBlock,
} from '../../src/montra/events.js';
import { fake, fixture, rpcError, type RpcLog } from './helpers/fake-rpc.js';

const cap = fixture<{ launchLogs: { fromBlock: string; toBlock: string; logs: RpcLog[] } }>('chain/capture.json');
const FROM = BigInt(cap.launchLogs.fromBlock);
const TO = BigInt(cap.launchLogs.toBlock);
const REAL = cap.launchLogs.logs;

const getLogsRanges = (): Array<[bigint, bigint]> =>
  fake.requests
    .filter((r) => r.method === 'eth_getLogs')
    .map((r) => {
      const f = (r.params as Array<{ fromBlock: Hex; toBlock: Hex }>)[0]!;
      return [hexToBigInt(f.fromBlock), hexToBigInt(f.toBlock)];
    });

beforeEach(() => {
  fake.reset();
  fake.logs = [...REAL];
});

describe('fetchLaunchEvents', () => {
  it('decodes every real TokenLaunched in the range with the event ABI', async () => {
    const events = await fetchLaunchEvents(FROM, TO);
    expect(events).toHaveLength(REAL.length);
    const first = REAL[0]!;
    const e = events.find((x) => x.txHash === first.transactionHash)!;
    expect(e.token.toLowerCase()).toBe(`0x${first.topics[1]!.slice(26)}`);
    expect(e.creator.toLowerCase()).toBe(`0x${first.topics[2]!.slice(26)}`);
    expect(e.poolId).toBe(first.topics[3]);
    expect(e.blockNumber).toBe(hexToBigInt(first.blockNumber as Hex));
    expect(e.logIndex).toBe(Number(first.logIndex));
    expect(e.configId).toBe(2n);
    expect(e.quote).toBe('0x0000000000000000000000000000000000000000');
    expect(e.quoteIsCurrency0).toBe(true);
    expect(e.supply).toBe(10n ** 27n);
    expect(typeof e.startTick).toBe('number');
    expect(typeof e.feeLocked).toBe('boolean');
    expect(e.firstBuyIn).toBe(0n);
  });

  it('returns chain order (block, then log index) whatever order the RPC answers in', async () => {
    const a = REAL[3]!;
    fake.logs = [
      ...[...REAL].reverse(),
      { ...a, logIndex: numberToHex(Number(a.logIndex) + 7), transactionHash: `0x${'aa'.repeat(32)}` },
    ];
    const events = await fetchLaunchEvents(FROM, TO);
    expect(events).toHaveLength(REAL.length + 1);
    for (let i = 1; i < events.length; i++) {
      const p = events[i - 1]!;
      const c = events[i]!;
      expect(p.blockNumber < c.blockNumber || (p.blockNumber === c.blockNumber && p.logIndex < c.logIndex)).toBe(true);
    }
  });

  it('chunks at 10,000 blocks and halves on a range refusal, covering every block exactly once', async () => {
    fake.maxLogRange = 1_000n;
    const from = FROM - 12_000n; // 15,001 blocks: more than one full chunk
    const events = await fetchLaunchEvents(from, TO);
    expect(events).toHaveLength(REAL.length);
    const ok = getLogsRanges().filter(([a, b]) => b - a + 1n <= 1_000n);
    expect(getLogsRanges()[0]).toEqual([from, from + MAX_CHUNK_BLOCKS - 1n]);
    expect(ok[0]![0]).toBe(from);
    for (let i = 1; i < ok.length; i++) expect(ok[i]![0]).toBe(ok[i - 1]![1] + 1n);
    expect(ok[ok.length - 1]![1]).toBe(TO);
  });

  it('retries a transient failure and still returns everything', async () => {
    fake.failNextGetLogs = 1;
    expect(await fetchLaunchEvents(FROM, TO)).toHaveLength(REAL.length);
  });

  it('throws rather than skip blocks when a chunk keeps failing', async () => {
    fake.failNextGetLogs = 10;
    await expect(fetchLaunchEvents(FROM, TO)).rejects.toThrow(/could not be read/);
  });

  it('an empty or inverted range is no events and no request', async () => {
    expect(await fetchLaunchEvents(TO, FROM)).toEqual([]);
    expect(fake.requests).toHaveLength(0);
  });
});

describe('latestBlock / startBlock', () => {
  it('startBlock is a recent window, never before the factory was deployed', async () => {
    fake.head = 18_780_000n;
    expect(await latestBlock()).toBe(18_780_000n);
    expect(await startBlock()).toBe(18_780_000n - START_WINDOW_BLOCKS);
    fake.head = FACTORY_DEPLOY_BLOCK + 10n;
    expect(await startBlock()).toBe(FACTORY_DEPLOY_BLOCK);
  });
});

describe('isRangeError', () => {
  it('knows the RPC range refusals and nothing else', () => {
    expect(isRangeError(new LimitExceededRpcError(new Error('x')))).toBe(true);
    expect(isRangeError(rpcError(-32005, 'query exceeds max block range 10000'))).toBe(true);
    expect(isRangeError(rpcError(-32602, 'block range is too wide'))).toBe(true);
    expect(isRangeError(rpcError(-32000, 'query returned more than 10000 results'))).toBe(true);
    expect(isRangeError(rpcError(-32603, 'upstream request timed out'))).toBe(false);
    expect(isRangeError(new Error('fetch failed'))).toBe(false);
  });
});
