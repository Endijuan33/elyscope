/**
 * A fake Elysium JSON-RPC endpoint for unit tests: no network. It answers the
 * few methods the montra layer uses from fixtures, behind a real viem client,
 * so viem's own encoding, decoding and error wrapping run as in production.
 * Errors are thrown as viem RpcRequestError, exactly what the http transport
 * throws for a JSON-RPC error (reverts carry their data the same way).
 *
 * Use from a test file:
 *   vi.mock('../../src/chain.js', async () => (await import('./helpers/fake-rpc.js')).chainModule());
 *   import { fake } from './helpers/fake-rpc.js';
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  hexToBigInt,
  hexToString,
  multicall3Abi,
  numberToHex,
  RpcRequestError,
  toFunctionSelector,
  type Abi,
  type Hex,
} from 'viem';
import { launchpadRegistryAbi } from '../../../src/montra/abis/index.js';
import { MONTRA } from '../../../src/montra/addresses.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'montra');

export function fixture<T = unknown>(relPath: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, relPath), 'utf8')) as T;
}

/** Throws what a node returns for a revert: JSON-RPC error code 3 with the revert data. */
export function revert(data: Hex = '0x'): never {
  throw new RpcRequestError({
    body: {},
    error: { code: 3, message: 'execution reverted', data },
    url: 'https://fake-rpc.invalid',
  });
}

export function rpcError(code: number, message: string): RpcRequestError {
  return new RpcRequestError({ body: {}, error: { code, message }, url: 'https://fake-rpc.invalid' });
}

export interface RpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  transactionIndex: string;
  blockHash: string;
  logIndex: string;
  removed: boolean;
}

type RawHandler = (data: Hex) => Hex;

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

export class FakeRpc {
  handlers = new Map<string, RawHandler>();
  codes = new Map<string, Hex>();
  logs: RpcLog[] = [];
  head = 18_780_000n;
  headTimestamp = 1_796_592_000n;
  /** eth_getLogs refuses wider ranges with -32005, like rpc.montramarkets.xyz. */
  maxLogRange: bigint | null = null;
  /** The next N eth_getLogs calls fail with an internal error. */
  failNextGetLogs = 0;
  /** The next N eth_call to these addresses (lowercase) fail with a transport-like error. */
  failCallsTo = new Map<string, number>();
  requests: Array<{ method: string; params: unknown }> = [];

  readonly client = createPublicClient({
    transport: custom({ request: (args: { method: string; params?: unknown }) => this.request(args) }, { retryCount: 0 }),
  });

  reset(): void {
    this.handlers.clear();
    this.codes.clear();
    this.logs = [];
    this.head = 18_780_000n;
    this.headTimestamp = 1_796_592_000n;
    this.maxLogRange = null;
    this.failNextGetLogs = 0;
    this.failCallsTo.clear();
    this.requests = [];
  }

  /** Answer `functionName` on `address` with raw return data (or throw revert()). */
  onRaw(address: string, abi: Abi, functionName: string, handler: RawHandler): this {
    const item = abi.find((x) => x.type === 'function' && x.name === functionName);
    if (!item || item.type !== 'function') throw new Error(`no function ${functionName} in abi`);
    this.handlers.set(`${address.toLowerCase()}:${toFunctionSelector(item)}`, handler);
    return this;
  }

  /** Answer `functionName` on `address` with a value encoded by the ABI. `fn` gets the decoded args. */
  on(address: string, abi: Abi, functionName: string, fn: (args: readonly unknown[]) => unknown): this {
    return this.onRaw(address, abi, functionName, (data) => {
      const { args } = decodeFunctionData({ abi, data });
      const result = fn((args ?? []) as readonly unknown[]);
      return encodeFunctionResult({ abi, functionName, result } as never);
    });
  }

  callCount(address: string, abi: Abi, functionName: string): number {
    const item = abi.find((x) => x.type === 'function' && x.name === functionName);
    if (!item || item.type !== 'function') return 0;
    const sel = toFunctionSelector(item);
    return this.requests.filter((r) => {
      if (r.method !== 'eth_call') return false;
      const p = (r.params as Array<{ to: string; data: string }>)[0]!;
      return p.to.toLowerCase() === address.toLowerCase() && p.data.startsWith(sel);
    }).length;
  }

  private call(to: string, data: Hex): Hex {
    const left = this.failCallsTo.get(to.toLowerCase()) ?? 0;
    if (left > 0) {
      this.failCallsTo.set(to.toLowerCase(), left - 1);
      throw rpcError(-32603, 'upstream request timed out');
    }
    if (to.toLowerCase() === MULTICALL3.toLowerCase()) return this.multicall(data);
    const handler = this.handlers.get(`${to.toLowerCase()}:${data.slice(0, 10)}`);
    if (!handler) throw new Error(`fake rpc: no handler for eth_call to ${to} selector ${data.slice(0, 10)}`);
    return handler(data);
  }

  private multicall(data: Hex): Hex {
    const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
    if (functionName !== 'aggregate3') throw new Error(`fake rpc: multicall3.${functionName} not supported`);
    const calls = args[0] as ReadonlyArray<{ target: Hex; allowFailure: boolean; callData: Hex }>;
    const result = calls.map((c) => {
      try {
        return { success: true, returnData: this.call(c.target, c.callData) };
      } catch (e) {
        const revertData = (e as { data?: Hex }).data;
        if (!c.allowFailure) throw e;
        return { success: false, returnData: revertData ?? '0x' };
      }
    });
    return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result });
  }

  private block(): Record<string, unknown> {
    const zero32 = `0x${'00'.repeat(32)}`;
    return {
      number: numberToHex(this.head),
      hash: `0x${'11'.repeat(32)}`,
      parentHash: zero32,
      timestamp: numberToHex(this.headTimestamp),
      nonce: '0x0000000000000000',
      sha3Uncles: zero32,
      logsBloom: `0x${'00'.repeat(256)}`,
      transactionsRoot: zero32,
      stateRoot: zero32,
      receiptsRoot: zero32,
      miner: '0x0000000000000000000000000000000000000000',
      difficulty: '0x0',
      totalDifficulty: '0x0',
      extraData: '0x',
      size: '0x0',
      gasLimit: '0x0',
      gasUsed: '0x0',
      baseFeePerGas: '0x0',
      transactions: [],
      uncles: [],
    };
  }

  private getLogs(filter: { address?: string | string[]; topics?: Array<string | string[] | null>; fromBlock: Hex; toBlock: Hex }): RpcLog[] {
    const from = hexToBigInt(filter.fromBlock);
    const to = hexToBigInt(filter.toBlock);
    if (this.failNextGetLogs > 0) {
      this.failNextGetLogs--;
      throw rpcError(-32603, 'upstream request timed out');
    }
    if (this.maxLogRange !== null && to - from + 1n > this.maxLogRange) {
      throw rpcError(-32005, `query exceeds max block range ${this.maxLogRange}`);
    }
    const addresses = filter.address === undefined ? null : [filter.address].flat().map((a) => a.toLowerCase());
    const topic0 = filter.topics?.[0];
    const topic0s = topic0 === undefined || topic0 === null ? null : [topic0].flat().map((t) => t.toLowerCase());
    return this.logs.filter((l) => {
      const bn = hexToBigInt(l.blockNumber as Hex);
      if (bn < from || bn > to) return false;
      if (addresses && !addresses.includes(l.address.toLowerCase())) return false;
      if (topic0s && !topic0s.includes((l.topics[0] ?? '').toLowerCase())) return false;
      return true;
    });
  }

  async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    this.requests.push({ method, params });
    const p = (params ?? []) as unknown[];
    switch (method) {
      case 'eth_chainId':
        return numberToHex(99901);
      case 'eth_blockNumber':
        return numberToHex(this.head);
      case 'eth_getBlockByNumber':
        return this.block();
      case 'eth_getCode':
        return this.codes.get(String(p[0]).toLowerCase()) ?? '0x';
      case 'eth_call': {
        const tx = p[0] as { to: string; data: Hex };
        return this.call(tx.to, tx.data);
      }
      case 'eth_getLogs':
        return this.getLogs(p[0] as Parameters<FakeRpc['getLogs']>[0]);
      default:
        throw rpcError(-32601, `fake rpc: method ${method} not supported`);
    }
  }
}

export const fake = new FakeRpc();

/** Registry answers as on chain (checked 2026-12-06): every key, and hooks() = [LaunchHook]. */
export const REGISTRY_VALUES: Record<string, string> = {
  factory: MONTRA.LaunchFactory,
  router: MONTRA.LaunchRouter,
  lens: MONTRA.LaunchLens,
  poolManager: MONTRA.PoolManager,
  quoteRegistry: '0x91756E3174d58482FbE59E1162573A69519c60Eb',
  universalRouter: '0xA13f7611115752DEB2B13813BDDE16A5073e4b45',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  quoter: '0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5',
  montra: '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327',
};

export function installRegistry(rpc: FakeRpc = fake, hooks: string[] = [MONTRA.LaunchHook]): void {
  rpc.on(MONTRA.Registry, launchpadRegistryAbi, 'get', ([key]) => {
    const name = hexToString(key as Hex, { size: 32 }).replace(/\0+$/, '');
    return REGISTRY_VALUES[name] ?? '0x0000000000000000000000000000000000000000';
  });
  rpc.on(MONTRA.Registry, launchpadRegistryAbi, 'hooks', () => hooks);
  rpc.on(MONTRA.Registry, launchpadRegistryAbi, 'isKnownHook', ([h]) =>
    hooks.some((x) => x.toLowerCase() === String(h).toLowerCase()),
  );
}

/** The module that replaces src/chain.js in tests. */
export function chainModule(): Record<string, unknown> {
  const EXPLORER = 'https://elysium.kinetiq.xyz/explorer';
  return {
    publicClient: fake.client,
    transport: custom({ request: (args: { method: string; params?: unknown }) => fake.request(args) }),
    elysium: { id: 99901, name: 'Elysium' },
    EXPLORER,
    txUrl: (h: string) => `${EXPLORER}/tx/${h}`,
    addressUrl: (a: string) => `${EXPLORER}/address/${a}`,
    montraTokenUrl: (t: string) => `https://montramarkets.xyz/token/${t.toLowerCase()}`,
  };
}
