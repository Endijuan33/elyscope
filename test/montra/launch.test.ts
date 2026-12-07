import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/chain.js', async () => (await import('./helpers/fake-rpc.js')).chainModule());

import { decodeFunctionData, type Hex, type Log } from 'viem';
import { launchFactoryAbi } from '../../src/montra/abis/index.js';
import { MONTRA } from '../../src/montra/addresses.js';
import {
  buildLaunch,
  launchStatus,
  listRows,
  MULTICALL3,
  parseLaunchLogs,
  predictToken,
  type LaunchInput,
} from '../../src/montra/launch.js';
import { fake, fixture, revert } from './helpers/fake-rpc.js';

interface Capture {
  getConfig_0: Hex;
  getConfig_3: Hex;
  getConfig_26: Hex;
  getConfig_40: Hex;
  getModuleSet_0: Hex;
  launchEnabled: Hex;
  launchFee: Hex;
  predict: { sender: Hex; salt: Hex; configId: string; result: Hex };
}
const cap = fixture<Capture>('chain/capture.json');
type Receipt = { logs: Array<Record<string, unknown>> };
const toLogs = (r: Receipt): Log[] =>
  r.logs.map((l) => ({ ...l, blockNumber: BigInt(String(l.blockNumber)) })) as unknown as Log[];
const hermesLaunch = toLogs(fixture<Receipt>('chain/receipt_launch_hermes.json'));
const hydeLaunch = toLogs(fixture<Receipt>('chain/receipt_launch_hyde.json'));
const hermesCollect = toLogs(fixture<Receipt>('chain/receipt_collect_hermes.json'));

const BUYBACK = '0x2222222222222222222222222222222222222222';
const AGENT = '0x1111111111111111111111111111111111111111';
const TOKEN_MASTER = '0x10B0292Fb853966d3039D80BbEF98B1A9507F55F';
const SPLITTER_MASTER = '0x02590b55416E03FE7a3413b4e8A6BbD7E9326A6B';
const KNTQ = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0';

/** Rows 0..3 of a fake factory answer with the real rows 0, 3, 26 and 40. */
const ROWS: Hex[] = [cap.getConfig_0, cap.getConfig_3, cap.getConfig_26, cap.getConfig_40];

function installFactory(): void {
  fake.on(MONTRA.LaunchFactory, launchFactoryAbi, 'configCount', () => BigInt(ROWS.length));
  fake.onRaw(MONTRA.LaunchFactory, launchFactoryAbi, 'getConfig', (data) => {
    const { args } = decodeFunctionData({ abi: launchFactoryAbi, data });
    return ROWS[Number(args?.[0])] ?? revert('0x');
  });
  fake.onRaw(MONTRA.LaunchFactory, launchFactoryAbi, 'getModuleSet', () => cap.getModuleSet_0);
  fake.onRaw(MONTRA.LaunchFactory, launchFactoryAbi, 'launchEnabled', () => cap.launchEnabled);
  fake.onRaw(MONTRA.LaunchFactory, launchFactoryAbi, 'launchFee', () => cap.launchFee);
  fake.onRaw(MONTRA.LaunchFactory, launchFactoryAbi, 'predictTokenAddress', (data) => {
    const { args } = decodeFunctionData({ abi: launchFactoryAbi, data });
    expect(args).toEqual([cap.predict.sender, cap.predict.salt, BigInt(cap.predict.configId)]);
    return cap.predict.result;
  });
}

beforeEach(() => {
  fake.reset();
  installFactory();
});

describe('factory reads', () => {
  it('listRows maps every row (real rows) with its module set, in one multicall', async () => {
    const rows = await listRows();
    expect(rows.map((r) => r.configId)).toEqual([0n, 1n, 2n, 3n]);
    expect(rows.map((r) => r.totalFeePips)).toEqual([10_000, 50_000, 20_000, 10_000]);
    expect(rows.map((r) => r.tierPct)).toEqual([1, 5, 2, 1]);
    expect(rows[0]).toEqual({
      configId: 0n,
      moduleSetId: 0n,
      quote: '0x0000000000000000000000000000000000000000',
      quoteIsNative: true,
      totalFeePips: 10_000,
      tierPct: 1,
      enabled: true,
      hook: MONTRA.LaunchHook,
      tokenMaster: TOKEN_MASTER,
      splitterMaster: SPLITTER_MASTER,
      baseSupply: 10n ** 27n,
      earlyBuyFeeStartPips: 0,
      earlyBuyFeeWindow: 0,
    });
    // Real row 26: HYPE, 2%, anti-snipe 99% over 300 s.
    expect(rows[2]).toMatchObject({ earlyBuyFeeStartPips: 990_000, earlyBuyFeeWindow: 300, quoteIsNative: true });
    // Real row 40: KNTQ-quoted and switched off.
    expect(rows[3]).toMatchObject({ quote: KNTQ, quoteIsNative: false, enabled: false });
    const multicalls = fake.requests.filter(
      (r) => r.method === 'eth_call' && (r.params as Array<{ to: string }>)[0]!.to.toLowerCase() === MULTICALL3.toLowerCase(),
    );
    expect(multicalls).toHaveLength(1);
  });

  it('listRows falls back to plain reads when the multicall fails', async () => {
    fake.failCallsTo.set(MULTICALL3.toLowerCase(), 1);
    const rows = await listRows();
    expect(rows).toHaveLength(4);
    expect(fake.callCount(MONTRA.LaunchFactory, launchFactoryAbi, 'getConfig')).toBe(4);
  });

  it('launchStatus and predictToken read the pinned factory', async () => {
    expect(await launchStatus()).toEqual({ enabled: true, fee: 0n });
    const predicted = await predictToken(cap.predict.sender, cap.predict.salt, BigInt(cap.predict.configId));
    expect(predicted.toLowerCase()).toBe(`0x${cap.predict.result.slice(26)}`);
  });
});

describe('buildLaunch', () => {
  const input: LaunchInput = {
    name: 'Elyscope',
    symbol: 'ESCOPE',
    metadataURI: 'ipfs://bafkreimeta',
    logo: 'ipfs://bafkreilogo',
    description: 'Signals and a risk-capped agent on Elysium.',
    socials: { telegram: 'https://t.me/x', twitter: 'https://x.com/x', discord: '', website: 'https://elyscope.fun', extra: '' },
    configId: 1n,
    supply: 0n,
    salt: `0x${'ab'.repeat(32)}`,
    feeRecipients: [BUYBACK, AGENT],
    feeShares: [5000, 5000],
    firstBuyAmount: 0n,
    firstBuyMinOut: 0n,
  };

  it('encodes launch(LaunchParams) with the twelve fields in ABI order and a zero permit', () => {
    const tx = buildLaunch(input, 123n);
    expect(tx.to).toBe(MONTRA.LaunchFactory);
    expect(tx.value).toBe(123n);
    expect(tx.data.slice(0, 10)).toBe('0x579ba2d5'); // the selector the docs give
    const d = decodeFunctionData({ abi: launchFactoryAbi, data: tx.data });
    expect(d.functionName).toBe('launch');
    const p = (d.args as readonly [Record<string, unknown>])[0];
    expect(Object.keys(p)).toEqual([
      'name',
      'symbol',
      'metadataURI',
      'profile',
      'configId',
      'supply',
      'salt',
      'feeRecipients',
      'feeShares',
      'firstBuyAmount',
      'firstBuyMinOut',
      'permit',
    ]);
    expect(p).toEqual({
      name: 'Elyscope',
      symbol: 'ESCOPE',
      metadataURI: 'ipfs://bafkreimeta',
      profile: {
        logo: 'ipfs://bafkreilogo',
        description: 'Signals and a risk-capped agent on Elysium.',
        socials: { telegram: 'https://t.me/x', twitter: 'https://x.com/x', discord: '', website: 'https://elyscope.fun', extra: '' },
      },
      configId: 1n,
      supply: 0n,
      salt: input.salt,
      feeRecipients: [BUYBACK, AGENT],
      feeShares: [5000, 5000],
      firstBuyAmount: 0n,
      firstBuyMinOut: 0n,
      permit: { deadline: 0n, v: 0, r: `0x${'00'.repeat(32)}`, s: `0x${'00'.repeat(32)}` },
    });
  });

  it('refuses inputs no launch should be sent with (a launch is permanent)', () => {
    expect(() => buildLaunch({ ...input, feeShares: [5000, 4999] }, 0n)).toThrow(/sum to 10000/);
    expect(() => buildLaunch({ ...input, feeShares: [10_000] }, 0n)).toThrow(/differ in length/);
    expect(() => buildLaunch({ ...input, feeRecipients: [AGENT, AGENT] }, 0n)).toThrow(/duplicate/);
    expect(() => buildLaunch({ ...input, feeRecipients: [BUYBACK, '0x0000000000000000000000000000000000000000'] }, 0n)).toThrow(
      /nonzero/,
    );
    expect(() => buildLaunch({ ...input, name: ' ' }, 0n)).toThrow(/name/);
    expect(() => buildLaunch({ ...input, salt: '0x1234' }, 0n)).toThrow(/salt/);
  });
});

describe('parseLaunchLogs (real receipts)', () => {
  it('reads TokenLaunched and FeeSplitterDeployed from a split launch (HERMES)', () => {
    const r = parseLaunchLogs(hermesLaunch);
    expect(r).not.toBeNull();
    expect(r!.token.toLowerCase()).toBe('0x1de6dc5e51967671bbc85244a5ce29aef141b7d9');
    expect(r!.poolId).toBe('0x3fe54b898fbf73073b994e23112fee747657b97f5fdcca27424a1c00b4d641a8');
    expect(r!.creator.toLowerCase()).toBe('0x5de2e99dc37431b8aa15419d50345a38e030cd18');
    expect(r!.configId).toBe(3n);
    expect(r!.feeRecipient.toLowerCase()).toBe('0x3ebd5cfb130cbf604847f530197c9ffd5d505062');
    expect(r!.feeLocked).toBe(true);
    expect(r!.firstBuyIn).toBe(10n ** 18n);
    expect(r!.firstBuyOut).toBe(21_979_765_599_457_067_780_739_644n);
    expect(r!.splitter?.toLowerCase()).toBe('0x3ebd5cfb130cbf604847f530197c9ffd5d505062');
    expect(r!.splitterRecipients?.map((a) => a.toLowerCase())).toEqual([
      '0x60fb766829a5352a06a372df150693037f16cec8',
      '0xe05e05dc80572e8a946442ecfa6f9a7de02965f3',
    ]);
    expect(r!.splitterShares).toEqual([2174, 7826]);
  });

  it('a launch paying the creator has no splitter (HYDE)', () => {
    const r = parseLaunchLogs(hydeLaunch);
    expect(r).not.toBeNull();
    expect(r!.token.toLowerCase()).toBe('0x4d77d438985aadd5cd672f7f7c2fd0262b03c3ec');
    expect(r!.firstBuyIn).toBe(10n ** 18n);
    expect(r!.splitter).toBeNull();
    expect(r!.splitterRecipients).toBeNull();
    expect(r!.splitterShares).toBeNull();
  });

  it('null for a receipt with no launch, and a TokenLaunched from any other contract is ignored', () => {
    expect(parseLaunchLogs(hermesCollect)).toBeNull();
    const spoofed = hermesLaunch.map((l) => ({ ...l, address: '0x9999999999999999999999999999999999999999' })) as unknown as Log[];
    expect(parseLaunchLogs(spoofed)).toBeNull();
  });
});
