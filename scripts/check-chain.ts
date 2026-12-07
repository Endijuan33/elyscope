/**
 * Phase 0: read-only chain + Montra verification. Sends nothing, signs nothing, holds no key.
 *
 * 1. Every configured RPC (the Alchemy URL first when ALCHEMY_KEY is set, then
 *    RPC_URLS) must answer chain id 99901; prints its block number and gas
 *    price. Only an RPC's host is ever printed, never its path (it can carry a key).
 * 2. Reads the Montra registry for every key plus hooks(), prints every
 *    address, flags any mismatch with src/montra/addresses.ts and explains it,
 *    and checks isKnownHook for the pinned LaunchHook.
 * 3. The factory: launches on or off, launch fee, rows, module sets.
 * 4. Cross-checks the registry against Montra's API (/api/config): warnings only.
 * 5. Every pinned contract has bytecode.
 * 6. Re-downloads https://montramarkets.xyz/docs/abis.json, writes
 *    abis/<Name>.json (and abis/events.json) when changed, and reports whether
 *    the build differs from the one src/montra/abis was generated from.
 *
 * Exit code 1 if any check fails.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, formatEther, formatGwei, http, zeroAddress, type Abi } from 'viem';
import { publicClient } from '../src/chain.js';
import { config, type Address } from '../src/config.js';
import { errMsg } from '../src/log.js';
import * as typedAbis from '../src/montra/abis/index.js';
import { launchFactoryAbi, launchpadRegistryAbi } from '../src/montra/abis/index.js';
import { MONTRA } from '../src/montra/addresses.js';
import { registryGet } from '../src/montra/core.js';
import { listRows } from '../src/montra/launch.js';

const EXPECTED_CHAIN_ID = 99901;
/** The build src/montra/abis was generated from (the "from" of abis.json at the time). */
const ABIS_GENERATED_FROM = 'elysium-launchpad-contract 971ade7';
const ABIS_URL = 'https://montramarkets.xyz/docs/abis.json';
const EVENTS_URL = 'https://montramarkets.xyz/docs/abis/events.json';
const CANONICAL_PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

const REGISTRY_KEYS = [
  'factory',
  'router',
  'lens',
  'quoteRegistry',
  'protocolVault',
  'feeMarket',
  'routeFiller',
  'buybackFiller',
  'poolManager',
  'custodian',
  'universalRouter',
  'permit2',
  'quoter',
  'gatewayRouter',
  'montra',
] as const;
type RegistryKey = (typeof REGISTRY_KEYS)[number];

const PINNED: Partial<Record<RegistryKey, keyof typeof MONTRA>> = {
  factory: 'LaunchFactory',
  router: 'LaunchRouter',
  lens: 'LaunchLens',
  poolManager: 'PoolManager',
};

const MISMATCH_EXPLAINED: Partial<Record<RegistryKey, string>> = {
  factory:
    'The factory proxy never moves (docs), so the registry was repointed. Launching refuses (sender checkLaunch) until a human reviews it and updates src/montra/addresses.ts.',
  router:
    'The registry names another LaunchRouter. Trading refuses (sender checkSwap) until a human reviews it and updates src/montra/addresses.ts.',
  lens: 'The lens is replaceable (docs: "stateless reads, replaceable, so read it here"). Reads already use the registry lens (core montraAddresses), so nothing breaks; update src/montra/addresses.ts to match.',
  poolManager: 'Uniswap v4 PoolManager should never change. Review before trading anything.',
};

/** Registry key -> the key Montra's /api/config uses for the same contract. */
const API_KEYS: Partial<Record<RegistryKey, string>> = {
  factory: 'factory',
  router: 'router',
  lens: 'lens',
  quoteRegistry: 'quoteRegistry',
  protocolVault: 'vault',
  feeMarket: 'feeMarket',
  routeFiller: 'routeFiller',
  buybackFiller: 'buybackFiller',
  poolManager: 'poolManager',
  custodian: 'custodian',
  universalRouter: 'universalRouter',
  permit2: 'permit2',
  quoter: 'quoter',
  gatewayRouter: 'gatewayRouter',
};

const problems: string[] = [];
const warnings: string[] = [];
const fail = (msg: string): void => {
  problems.push(msg);
};
const warn = (msg: string): void => {
  warnings.push(msg);
};
const eq = (a?: string | null, b?: string | null): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const pad = (s: string, n: number): string => s.padEnd(n);

/** Never print an RPC path: hosted RPC URLs carry an API key in it. */
function maskRpc(u: string): string {
  try {
    const url = new URL(u);
    return `${url.host}${url.pathname.length > 1 || url.search ? '/***' : ''}`;
  } catch {
    return '***';
  }
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function codeSize(address: Address): Promise<number> {
  const code = await publicClient.getCode({ address });
  return code && code !== '0x' ? (code.length - 2) / 2 : 0;
}

async function checkRpcs(): Promise<void> {
  console.log('rpc (each configured endpoint, host only)');
  for (const url of config.rpcUrls) {
    const label = pad(maskRpc(url), 34);
    try {
      const client = createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 1 }) });
      const [chainId, block, gas] = await Promise.all([client.getChainId(), client.getBlockNumber(), client.getGasPrice()]);
      const ok = chainId === EXPECTED_CHAIN_ID;
      if (!ok) fail(`${maskRpc(url)} answers chain id ${chainId}, expected ${EXPECTED_CHAIN_ID}`);
      console.log(`  ${label} chainId ${chainId} ${ok ? 'OK' : 'MISMATCH'}  block #${block}  gas ${formatGwei(gas)} gwei`);
    } catch (e) {
      warn(`${maskRpc(url)} did not answer: ${errMsg(e)}`);
      console.log(`  ${label} no answer: ${errMsg(e)}`);
    }
  }
}

async function checkChain(): Promise<void> {
  const [chainId, block, gas] = await Promise.all([
    publicClient.getChainId(),
    publicClient.getBlock({ blockTag: 'latest' }),
    publicClient.getGasPrice(),
  ]);
  console.log('chain (through the failover client)');
  const ok = chainId === EXPECTED_CHAIN_ID && config.chainId === EXPECTED_CHAIN_ID;
  if (chainId !== EXPECTED_CHAIN_ID) fail(`chain id ${chainId}, expected ${EXPECTED_CHAIN_ID}`);
  if (config.chainId !== EXPECTED_CHAIN_ID) fail(`CHAIN_ID in .env is ${config.chainId}, expected ${EXPECTED_CHAIN_ID}`);
  console.log(`  chainId          ${chainId} ${ok ? 'OK' : 'MISMATCH'}`);
  console.log(`  block number     #${block.number} at ${new Date(Number(block.timestamp) * 1000).toISOString()}`);
  console.log(`  gas price        ${formatGwei(gas)} gwei (${gas} wei)`);
}

async function checkRegistry(): Promise<Record<RegistryKey, Address>> {
  const [size, owner] = await Promise.all([
    codeSize(MONTRA.Registry),
    publicClient.readContract({ address: MONTRA.Registry, abi: launchpadRegistryAbi, functionName: 'owner' }),
  ]);
  if (!size) fail('the Montra registry has no code');
  console.log(`registry ${MONTRA.Registry} (hard-coded, ${size} bytes of code), owner (governor) ${owner}`);
  const values = await Promise.all(REGISTRY_KEYS.map((k) => registryGet(k)));
  const reg = Object.fromEntries(REGISTRY_KEYS.map((k, i) => [k, values[i]!])) as Record<RegistryKey, Address>;
  for (const key of REGISTRY_KEYS) {
    const value = reg[key];
    const notes: string[] = [];
    const pinnedName = PINNED[key];
    if (eq(value, zeroAddress)) notes.push('unset (zero)');
    else if (eq(value, MONTRA.Registry)) notes.push("withdrawn (the registry's own address means none)");
    if (pinnedName) {
      if (eq(value, MONTRA[pinnedName])) {
        notes.push(`OK, matches addresses.ts ${pinnedName}`);
      } else {
        notes.push(`MISMATCH with addresses.ts ${pinnedName} ${MONTRA[pinnedName]}`);
        fail(`registry ${key} ${value} differs from addresses.ts ${pinnedName} ${MONTRA[pinnedName]}: ${MISMATCH_EXPLAINED[key]}`);
      }
    }
    if (key === 'custodian') {
      if (eq(value, reg.poolManager)) notes.push('= poolManager, as on v4');
      else {
        notes.push('differs from poolManager');
        warn(`registry custodian ${value} is not the poolManager: docs say on v4 it is the PoolManager itself`);
      }
    }
    if (key === 'permit2' && eq(value, CANONICAL_PERMIT2)) notes.push('canonical Permit2');
    if (key === 'montra') notes.push('the official MONTRA token');
    console.log(`  ${pad(key, 16)} ${value}${notes.length ? `  ${notes.join('; ')}` : ''}`);
  }
  for (const [key, pinnedName] of Object.entries(PINNED) as Array<[RegistryKey, keyof typeof MONTRA]>) {
    if (!eq(reg[key], MONTRA[pinnedName])) console.log(`  -> ${key}: ${MISMATCH_EXPLAINED[key]}`);
  }

  const [hooks, pinnedKnown] = await Promise.all([
    publicClient.readContract({ address: MONTRA.Registry, abi: launchpadRegistryAbi, functionName: 'hooks' }),
    publicClient.readContract({
      address: MONTRA.Registry,
      abi: launchpadRegistryAbi,
      functionName: 'isKnownHook',
      args: [MONTRA.LaunchHook],
    }),
  ]);
  console.log(`  ${pad('hooks()', 16)} ${hooks.length ? hooks.join(', ') : '(none)'}`);
  const listed = hooks.some((h) => eq(h, MONTRA.LaunchHook));
  console.log(
    `  ${pad('isKnownHook', 16)} pinned LaunchHook ${MONTRA.LaunchHook}: ${pinnedKnown ? 'true' : 'FALSE'}${listed ? ', listed in hooks()' : ', NOT in hooks()'}`,
  );
  if (!pinnedKnown || !listed) {
    fail('the pinned LaunchHook is not a known hook of the registry: hooks are never removed (docs), so review addresses.ts');
  }
  if (hooks.length > 1) {
    console.log('  -> more than one hook is listed: pools are trusted by isKnownHook, a launch takes its row\'s hook.');
  }
  return reg;
}

async function checkFactory(hooks: Set<string>): Promise<void> {
  const f = MONTRA.LaunchFactory;
  const [enabled, fee, count, setCount] = await Promise.all([
    publicClient.readContract({ address: f, abi: launchFactoryAbi, functionName: 'launchEnabled' }),
    publicClient.readContract({ address: f, abi: launchFactoryAbi, functionName: 'launchFee' }),
    publicClient.readContract({ address: f, abi: launchFactoryAbi, functionName: 'configCount' }),
    publicClient.readContract({ address: f, abi: launchFactoryAbi, functionName: 'moduleSetCount' }),
  ]);
  console.log(`factory ${f}`);
  console.log(`  launchEnabled ${enabled}, launchFee ${formatEther(fee)} HYPE, configCount ${count}, moduleSetCount ${setCount}`);
  for (let i = 0n; i < setCount; i++) {
    const m = await publicClient.readContract({ address: f, abi: launchFactoryAbi, functionName: 'getModuleSet', args: [i] });
    const known = hooks.has(m.hook.toLowerCase());
    const [masterCode, splitterCode] = await Promise.all([codeSize(m.tokenMaster), codeSize(m.splitterMaster)]);
    console.log(
      `  moduleSet ${i}: hook ${m.hook} (${known ? 'known' : 'NOT KNOWN'}), tokenMaster ${m.tokenMaster} (${masterCode} bytes), splitterMaster ${m.splitterMaster} (${splitterCode} bytes)`,
    );
    if (m.exists && !known) warn(`module set ${i} names hook ${m.hook}, which the registry does not list`);
  }
  try {
    const rows = await listRows();
    const enabledRows = rows.filter((r) => r.enabled);
    const plainHype = enabledRows.filter((r) => r.quoteIsNative && r.earlyBuyFeeWindow === 0);
    console.log(
      `  rows: ${rows.length} (${enabledRows.length} enabled, ${enabledRows.filter((r) => r.quoteIsNative).length} of them HYPE-quoted)`,
    );
    console.log(
      `  HYPE rows, enabled, no anti-snipe: ${plainHype.map((r) => `id ${r.configId} = ${r.tierPct}%`).join(', ') || 'none'}`,
    );
  } catch (e) {
    warn(`could not read the factory rows: ${errMsg(e)}`);
  }
}

async function crossCheckApi(reg: Record<RegistryKey, Address>, hooks: readonly string[]): Promise<void> {
  console.log(`api cross-check (${config.montraApi}/api/config, warnings only)`);
  let api: { chainId?: unknown; contracts?: Record<string, unknown> };
  try {
    api = (await fetchJson(`${config.montraApi}/api/config`)) as typeof api;
  } catch (e) {
    warn(`Montra API /api/config did not answer: ${errMsg(e)}`);
    console.log(`  no answer: ${errMsg(e)}`);
    return;
  }
  const c = api.contracts ?? {};
  const diffs: string[] = [];
  if (api.chainId !== EXPECTED_CHAIN_ID) diffs.push(`chainId ${String(api.chainId)}`);
  if (!eq(c.registry as string, MONTRA.Registry)) diffs.push(`registry ${String(c.registry)}`);
  let compared = 1;
  for (const [key, apiKey] of Object.entries(API_KEYS) as Array<[RegistryKey, string]>) {
    compared++;
    const apiValue = c[apiKey];
    const want = reg[key];
    const apiNone = apiValue === null || apiValue === undefined;
    const regNone = eq(want, zeroAddress) || eq(want, MONTRA.Registry);
    if (apiNone && regNone) continue;
    if (!eq(apiValue as string, want)) diffs.push(`${key}: registry ${want}, api ${String(apiValue)}`);
  }
  const apiHooks = Array.isArray(c.hooks) ? (c.hooks as string[]).map((h) => h.toLowerCase()).sort() : [];
  const regHooks = hooks.map((h) => h.toLowerCase()).sort();
  if (apiHooks.join() !== regHooks.join()) diffs.push(`hooks: registry [${regHooks.join(', ')}], api [${apiHooks.join(', ')}]`);
  if (diffs.length) {
    for (const d of diffs) warn(`API /api/config differs from the chain: ${d}`);
    console.log(`  differs from the chain on: ${diffs.join('; ')}`);
  } else {
    console.log(`  the API names the same ${compared} addresses and hooks as the registry`);
  }
}

async function checkBytecode(): Promise<void> {
  console.log('pinned contracts (src/montra/addresses.ts) have bytecode');
  for (const [name, address] of Object.entries(MONTRA)) {
    const size = await codeSize(address);
    if (!size) fail(`${name} ${address} has no code`);
    console.log(`  ${pad(name, 16)} ${address}  ${size ? `${size} bytes` : 'NO CODE'}`);
  }
}

function typedAbiFor(name: string): unknown {
  const exportName = `${name.charAt(0).toLowerCase()}${name.slice(1)}Abi`;
  return (typedAbis as Record<string, unknown>)[exportName];
}

/** Writes `text` to abis/<file> unless the file already holds exactly that. Returns what happened. */
function writeIfChanged(dir: string, file: string, text: string): 'unchanged' | 'updated' | 'new' {
  const path = join(dir, file);
  const existed = existsSync(path);
  if (existed && readFileSync(path, 'utf8') === text) return 'unchanged';
  writeFileSync(path, text);
  return existed ? 'updated' : 'new';
}

async function refreshAbis(): Promise<void> {
  const dir = join(config.root, 'abis');
  mkdirSync(dir, { recursive: true });
  console.log(`abis (${ABIS_URL})`);
  let doc: { from?: unknown; contracts?: Record<string, Abi> };
  try {
    doc = (await fetchJson(ABIS_URL)) as typeof doc;
  } catch (e) {
    fail(`could not download abis.json: ${errMsg(e)}`);
    console.log(`  download failed: ${errMsg(e)}`);
    return;
  }
  const from = typeof doc.from === 'string' ? doc.from : '(missing)';
  const build = /elysium-launchpad-contract\s+([0-9a-f]{7,40})/i.exec(from)?.[0] ?? from;
  const sameBuild = build.toLowerCase() === ABIS_GENERATED_FROM.toLowerCase();
  console.log(`  from: "${from}"`);
  console.log(
    `  build ${sameBuild ? 'SAME as' : 'DIFFERS from'} the one src/montra/abis was generated from (${ABIS_GENERATED_FROM})`,
  );
  const contracts = doc.contracts ?? {};
  const drifted: string[] = [];
  for (const [name, abi] of Object.entries(contracts)) {
    const state = writeIfChanged(dir, `${name}.json`, JSON.stringify(abi, null, 2));
    const typed = typedAbiFor(name);
    const matches = typed !== undefined && JSON.stringify(typed) === JSON.stringify(abi);
    if (typed !== undefined && !matches) drifted.push(name);
    console.log(
      `  ${pad(`${name}.json`, 24)} ${pad(state, 9)} ${abi.length} entries, ${typed === undefined ? 'not in src/montra/abis' : matches ? 'same as src/montra/abis' : 'DIFFERS from src/montra/abis'}`,
    );
  }
  for (const name of ['LaunchpadRegistry', 'LaunchFactory', 'LaunchHook', 'LaunchRouter', 'LaunchLens', 'FeeSplitter', 'LaunchToken']) {
    if (!contracts[name]) fail(`abis.json has no ${name}`);
  }
  if (!sameBuild && drifted.length === 0) {
    warn(`abis.json now comes from "${build}", but every ABI src/montra/abis uses is unchanged`);
  }
  if (drifted.length) {
    fail(
      `ABI drift: ${drifted.join(', ')} differ from src/montra/abis (generated from ${ABIS_GENERATED_FROM}). Core must regenerate src/montra/abis before relying on them.`,
    );
  }
  try {
    const res = await fetch(EVENTS_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const parsed: unknown = JSON.parse(text);
    const state = writeIfChanged(dir, 'events.json', text);
    console.log(`  ${pad('events.json', 24)} ${pad(state, 9)} ${Array.isArray(parsed) ? parsed.length : 0} events`);
  } catch (e) {
    warn(`could not download events.json: ${errMsg(e)}`);
    console.log(`  events.json download failed: ${errMsg(e)}`);
  }
}

async function main(): Promise<void> {
  console.log('Elysium + Montra check (read-only: sends nothing, holds no key)');
  await checkRpcs();
  await checkChain();
  const reg = await checkRegistry();
  const hooks = await publicClient.readContract({ address: MONTRA.Registry, abi: launchpadRegistryAbi, functionName: 'hooks' });
  await checkFactory(new Set(hooks.map((h) => h.toLowerCase())));
  await crossCheckApi(reg, hooks);
  await checkBytecode();
  await refreshAbis();

  for (const w of warnings) console.log(`WARN  ${w}`);
  for (const p of problems) console.log(`FAIL  ${p}`);
  console.log(problems.length ? `RESULT FAILED (${problems.length} problem${problems.length > 1 ? 's' : ''})` : 'RESULT OK');
  process.exit(problems.length ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(`check-chain error: ${errMsg(e)}`);
  process.exit(1);
});
