import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/chain.js', async () => (await import('./helpers/fake-rpc.js')).chainModule());

import { decodeFunctionData, type Hex, type Log } from 'viem';
import { feeSplitterAbi } from '../../src/montra/abis/index.js';
import { MONTRA } from '../../src/montra/addresses.js';
import { buildCollect, buildDistribute, owedTo, parseCollected, readSplitter } from '../../src/montra/splitter.js';
import { fake, fixture } from './helpers/fake-rpc.js';

type Capture = Record<string, Hex>;
const cap = fixture<Capture>('chain/capture.json');
const collectReceipt = fixture<{ logs: Array<Record<string, unknown>> }>('chain/receipt_collect_hermes.json');
const collectLogs = collectReceipt.logs.map((l) => ({ ...l, blockNumber: BigInt(String(l.blockNumber)) })) as unknown as Log[];

const SPLITTER = '0x3ebd5cfb130cbf604847f530197c9ffd5d505062';
const R1 = '0x60fb766829a5352a06a372df150693037f16cec8';
const R2 = '0xe05e05dc80572e8a946442ecfa6f9a7de02965f3';
const AGENT = '0x1111111111111111111111111111111111111111';

beforeEach(() => {
  fake.reset();
  for (const fn of ['recipients', 'shares', 'token', 'quote', 'poolId', 'feeSource', 'totalOwed'] as const) {
    fake.onRaw(SPLITTER, feeSplitterAbi, fn, () => cap[`splitter_${fn}`]!);
  }
  // On chain both recipients had collected everything (owed 0); answer non-zero to see the keying.
  fake.on(SPLITTER, feeSplitterAbi, 'owed', ([who]) => (String(who).toLowerCase() === R1 ? 7n : 0n));
});

describe('readSplitter (real HERMES splitter reads)', () => {
  it('reads recipients, shares, token, quote, pool, fee source and what each is owed', async () => {
    const s = await readSplitter(SPLITTER);
    expect(s.address).toBe(SPLITTER);
    expect(s.recipients.map((a) => a.toLowerCase())).toEqual([R1, R2]);
    expect(s.shares).toEqual([2174, 7826]);
    expect(s.token.toLowerCase()).toBe('0x1de6dc5e51967671bbc85244a5ce29aef141b7d9');
    expect(s.quote).toBe('0x0000000000000000000000000000000000000000');
    expect(s.poolId).toBe('0x3fe54b898fbf73073b994e23112fee747657b97f5fdcca27424a1c00b4d641a8');
    expect(s.feeSource).toBe(MONTRA.LaunchHook);
    expect(s.totalOwed).toBe(0n);
    expect(s.owed).toEqual({ [R1]: 7n, [R2]: 0n });
  });

  it('owedTo reads owed(address)', async () => {
    expect(await owedTo(SPLITTER, R1)).toBe(7n);
  });

  it('a failed read throws (never a made-up 0)', async () => {
    fake.failCallsTo.set(SPLITTER, 1);
    await expect(readSplitter(SPLITTER)).rejects.toThrow();
  });
});

describe('builders (decoded back)', () => {
  it('distribute() and collect(to, amount) on the splitter, no value', () => {
    const d = buildDistribute(SPLITTER);
    expect(d).toMatchObject({ to: SPLITTER, value: 0n });
    expect(decodeFunctionData({ abi: feeSplitterAbi, data: d.data })).toEqual({ functionName: 'distribute', args: undefined });
    const c = buildCollect(SPLITTER, AGENT, 123n);
    expect(c).toMatchObject({ to: SPLITTER, value: 0n });
    expect(decodeFunctionData({ abi: feeSplitterAbi, data: c.data })).toEqual({ functionName: 'collect', args: [AGENT, 123n] });
  });
});

describe('parseCollected (real collect receipt)', () => {
  it("returns the amount of the recipient's Collected event, case-insensitively", () => {
    expect(parseCollected(collectLogs, R1)).toBe(BigInt('0x195c2a086eb2d725f'));
    expect(parseCollected(collectLogs, R1.toUpperCase().replace('0X', '0x') as `0x${string}`)).toBe(BigInt('0x195c2a086eb2d725f'));
  });

  it('null when the recipient did not collect in this receipt', () => {
    expect(parseCollected(collectLogs, R2)).toBeNull();
    expect(parseCollected([], R1)).toBeNull();
  });
});
