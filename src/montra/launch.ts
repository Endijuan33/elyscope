/**
 * LaunchFactory reads, the launch call builder and receipt parsing (phase 5).
 * Docs: docs/montra/pages/15-build-on-montra.md ("Launch a token"), 19-contract-reference.md.
 * Read rows with configCount()/getConfig(id); never hard-code a configId.
 *
 * As-built notes (checked on chain 2026-12-06):
 * - Every read goes to the pinned factory proxy (MONTRA.LaunchFactory), the
 *   one the send function lets a launch go to.
 * - The factory has 646 rows, so listRows reads them through Multicall3
 *   (canonical address, code present on Elysium) in a few eth_calls, and falls
 *   back to plain reads, ten at a time, if that fails.
 * - In a launch receipt the creator's first buy is logged before TokenLaunched,
 *   and FeeSplitterDeployed comes from the factory before the hook's
 *   registration. Only logs emitted by the pinned factory are trusted.
 *
 * INTERFACE OWNED BY CORE (keep these names and shapes). Bodies: montra layer.
 */
import { encodeFunctionData, parseEventLogs, zeroAddress, zeroHash, type Hex, type Log } from 'viem';
import { publicClient } from '../chain.js';
import type { Address } from '../config.js';
import { errMsg, logger } from '../log.js';
import { launchFactoryAbi } from './abis/index.js';
import { MONTRA } from './addresses.js';
import type { TxCall } from './core.js';

export interface LaunchRow {
  configId: bigint;
  moduleSetId: bigint;
  quote: Address;
  quoteIsNative: boolean;
  totalFeePips: number;
  /** totalFeePips / 1e4, e.g. 2 for the 2% tier. */
  tierPct: number;
  enabled: boolean;
  hook: Address;
  tokenMaster: Address;
  splitterMaster: Address;
  baseSupply: bigint;
  earlyBuyFeeStartPips: number;
  earlyBuyFeeWindow: number;
}

export interface LaunchInput {
  name: string;
  symbol: string;
  metadataURI: string;
  logo: string;
  description: string;
  socials: { telegram: string; twitter: string; discord: string; website: string; extra: string };
  configId: bigint;
  supply: bigint;
  salt: Hex;
  feeRecipients: Address[];
  feeShares: number[];
  firstBuyAmount: bigint;
  firstBuyMinOut: bigint;
}

export interface LaunchResult {
  token: Address;
  poolId: Hex;
  creator: Address;
  configId: bigint;
  feeRecipient: Address;
  feeLocked: boolean;
  firstBuyIn: bigint;
  firstBuyOut: bigint;
  splitter: Address | null;
  splitterRecipients: Address[] | null;
  splitterShares: number[] | null;
}

const log = logger('montra-launch');

/** Multicall3 at its canonical address (3,808 bytes of code on Elysium, checked 2026-12-06). */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MAX_ROWS = 10_000;
const PLAIN_READ_CONCURRENCY = 10;

const eqAddr = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

type LaunchConfig = Awaited<ReturnType<typeof readConfig>>;
type ModuleSet = Awaited<ReturnType<typeof readModuleSet>>;

function readConfig(id: bigint) {
  return publicClient.readContract({ address: MONTRA.LaunchFactory, abi: launchFactoryAbi, functionName: 'getConfig', args: [id] });
}

function readModuleSet(id: bigint) {
  return publicClient.readContract({ address: MONTRA.LaunchFactory, abi: launchFactoryAbi, functionName: 'getModuleSet', args: [id] });
}

async function readConfigs(ids: bigint[]): Promise<LaunchConfig[]> {
  if (ids.length === 0) return [];
  try {
    return await publicClient.multicall({
      contracts: ids.map((id) => ({
        address: MONTRA.LaunchFactory,
        abi: launchFactoryAbi,
        functionName: 'getConfig' as const,
        args: [id] as const,
      })),
      allowFailure: false,
      multicallAddress: MULTICALL3,
      batchSize: 16_384,
    });
  } catch (e) {
    log.warn('multicall of factory rows failed, reading them one by one', { error: errMsg(e) });
  }
  const out: LaunchConfig[] = [];
  for (let i = 0; i < ids.length; i += PLAIN_READ_CONCURRENCY) {
    out.push(...(await Promise.all(ids.slice(i, i + PLAIN_READ_CONCURRENCY).map((id) => readConfig(id)))));
  }
  return out;
}

/** Pure: one factory row and its module set as a LaunchRow. */
export function toLaunchRow(configId: bigint, cfg: LaunchConfig, mods: ModuleSet): LaunchRow {
  return {
    configId,
    moduleSetId: cfg.moduleSetId,
    quote: cfg.quote,
    quoteIsNative: eqAddr(cfg.quote, zeroAddress),
    totalFeePips: cfg.totalFeePips,
    tierPct: cfg.totalFeePips / 1e4,
    enabled: cfg.enabled,
    hook: mods.hook,
    tokenMaster: mods.tokenMaster,
    splitterMaster: mods.splitterMaster,
    baseSupply: cfg.baseSupply,
    earlyBuyFeeStartPips: cfg.earlyBuyFeeStartPips,
    earlyBuyFeeWindow: cfg.earlyBuyFeeWindow,
  };
}

/** Every row of the factory's menu, ids 0 to configCount() - 1, enabled or not. Throws on RPC failure. */
export async function listRows(): Promise<LaunchRow[]> {
  const count = await publicClient.readContract({
    address: MONTRA.LaunchFactory,
    abi: launchFactoryAbi,
    functionName: 'configCount',
  });
  if (count > BigInt(MAX_ROWS)) throw new Error(`factory.configCount() is ${count}, more than ${MAX_ROWS}: refusing to read them all`);
  const ids = Array.from({ length: Number(count) }, (_, i) => BigInt(i));
  const rows = await readConfigs(ids);
  const sets = new Map<bigint, ModuleSet>();
  for (const id of new Set(rows.map((r) => r.moduleSetId))) sets.set(id, await readModuleSet(id));
  return rows.map((row, i) => toLaunchRow(ids[i]!, row, sets.get(row.moduleSetId)!));
}

export async function launchStatus(): Promise<{ enabled: boolean; fee: bigint }> {
  const [enabled, fee] = await Promise.all([
    publicClient.readContract({ address: MONTRA.LaunchFactory, abi: launchFactoryAbi, functionName: 'launchEnabled' }),
    publicClient.readContract({ address: MONTRA.LaunchFactory, abi: launchFactoryAbi, functionName: 'launchFee' }),
  ]);
  return { enabled, fee };
}

/** factory.predictTokenAddress(sender, salt, configId): the address `sender` launching with `salt` gets. */
export async function predictToken(sender: Address, salt: Hex, configId: bigint): Promise<Address> {
  return publicClient.readContract({
    address: MONTRA.LaunchFactory,
    abi: launchFactoryAbi,
    functionName: 'predictTokenAddress',
    args: [sender, salt, configId],
  });
}

/** Throws when the input cannot be a valid launch: a launch is permanent, so refuse early and loudly. */
function checkInput(input: LaunchInput): void {
  if (!input.name.trim()) throw new Error('buildLaunch: name is empty');
  if (!input.symbol.trim()) throw new Error('buildLaunch: symbol is empty');
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.salt)) throw new Error('buildLaunch: salt must be 32 bytes');
  const r = input.feeRecipients;
  const s = input.feeShares;
  if (r.length !== s.length) throw new Error('buildLaunch: feeRecipients and feeShares differ in length');
  if (r.length > 4) throw new Error('buildLaunch: at most 4 fee recipients');
  if (r.length > 0) {
    if (s.some((x) => !Number.isInteger(x) || x <= 0 || x > 10_000)) throw new Error('buildLaunch: each share must be 1 to 10000');
    if (s.reduce((a, b) => a + b, 0) !== 10_000) throw new Error('buildLaunch: feeShares must sum to 10000');
    if (r.some((a) => !/^0x[0-9a-fA-F]{40}$/.test(a) || eqAddr(a, zeroAddress))) {
      throw new Error('buildLaunch: every fee recipient must be a nonzero address');
    }
    if (new Set(r.map((a) => a.toLowerCase())).size !== r.length) throw new Error('buildLaunch: duplicate fee recipient');
  }
  if (input.configId < 0n || input.supply < 0n || input.firstBuyAmount < 0n || input.firstBuyMinOut < 0n) {
    throw new Error('buildLaunch: negative amount');
  }
}

/**
 * LaunchFactory.launch(LaunchParams), the twelve fields in ABI order, permit all zero.
 * `value` is the launch fee plus, on a native-quoted row, firstBuyAmount.
 */
export function buildLaunch(input: LaunchInput, value: bigint): TxCall {
  checkInput(input);
  const data = encodeFunctionData({
    abi: launchFactoryAbi,
    functionName: 'launch',
    args: [
      {
        name: input.name,
        symbol: input.symbol,
        metadataURI: input.metadataURI,
        profile: {
          logo: input.logo,
          description: input.description,
          socials: {
            telegram: input.socials.telegram,
            twitter: input.socials.twitter,
            discord: input.socials.discord,
            website: input.socials.website,
            extra: input.socials.extra,
          },
        },
        configId: input.configId,
        supply: input.supply,
        salt: input.salt,
        feeRecipients: input.feeRecipients,
        feeShares: input.feeShares,
        firstBuyAmount: input.firstBuyAmount,
        firstBuyMinOut: input.firstBuyMinOut,
        permit: { deadline: 0n, v: 0, r: zeroHash, s: zeroHash },
      },
    ],
  });
  return { to: MONTRA.LaunchFactory, data, value };
}

/** TokenLaunched (+ FeeSplitterDeployed when the fee is split) from a launch receipt. */
export function parseLaunchLogs(logs: Log[]): LaunchResult | null {
  const factoryLogs = logs.filter((l) => typeof l.address === 'string' && eqAddr(l.address, MONTRA.LaunchFactory));
  const events = parseEventLogs({
    abi: launchFactoryAbi,
    logs: factoryLogs,
    eventName: ['TokenLaunched', 'FeeSplitterDeployed'],
    strict: true,
  });
  let launched: Extract<(typeof events)[number], { eventName: 'TokenLaunched' }> | undefined;
  for (const e of events) {
    if (e.eventName === 'TokenLaunched') {
      launched = e;
      break;
    }
  }
  if (!launched) return null;
  const a = launched.args;
  let split: Extract<(typeof events)[number], { eventName: 'FeeSplitterDeployed' }> | undefined;
  for (const e of events) {
    if (e.eventName === 'FeeSplitterDeployed' && e.args.poolId.toLowerCase() === a.poolId.toLowerCase()) {
      split = e;
      break;
    }
  }
  return {
    token: a.token,
    poolId: a.poolId,
    creator: a.creator,
    configId: a.configId,
    feeRecipient: a.feeRecipient,
    feeLocked: a.feeLocked,
    firstBuyIn: a.firstBuyIn,
    firstBuyOut: a.firstBuyOut,
    splitter: split ? split.args.splitter : null,
    splitterRecipients: split ? [...split.args.recipients] : null,
    splitterShares: split ? [...split.args.shares] : null,
  };
}
