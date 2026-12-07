/**
 * Phase 5: launch the token with the 50/50 FeeSplitter.
 *
 *   pnpm launch:test --tier 2             5a: dry run of the throwaway TESTSPLIT launch
 *   pnpm launch:test --tier 2 --confirm   5a: the throwaway launch, recipients [TEST_BUYBACK, TEST_AGENT]
 *   pnpm launch --tier 2                  5b: dry run of the real launch (prints every argument, simulates)
 *   pnpm launch --tier 2 --confirm        5b: the real launch, recipients [BUYBACK, AGENT]
 *
 * --tier <pct> is required: there is no default, the tier is locked at launch.
 * Other options: --dry-run (the default) | --confirm, --name, --symbol, --description,
 * --image <png|jpg|webp|gif, 2 MB max>, --website, --twitter, --telegram, --discord,
 * --first-buy <hype> (default 0, capped by risk.launch.maxFirstBuyHype),
 * --supply <whole tokens> (default 0: the row's own), --salt <0x + 64 hex>,
 * --anti-snipe <seconds> (default none), --config-id <id> (only to choose
 * between several matching rows).
 *
 * The row is read from the factory (configCount/getConfig through listRows):
 * the enabled, HYPE-paired row of that tier with no anti-snipe fee, or with
 * exactly the --anti-snipe window asked for. A configId is never hard-coded.
 * Shares are always [5000, 5000]. The send goes through sendTx() purpose
 * 'launch', which re-checks recipients, shares, the first-buy cap and value.
 *
 * Dry run: placeholder metadata URIs, sendTx simulates (eth_call). It refuses
 * to run while DRY_RUN=false, because sendTx would then really send.
 * Live: needs --confirm, DRY_RUN=false, no KILL, the DEPLOYER key in this
 * process, AND you typing both recipient addresses back. Only then are the
 * image and the metadata uploaded (right before sending, as the Montra docs
 * advise) and the launch sent. Afterwards it reads TokenLaunched and
 * FeeSplitterDeployed from the receipt, reads the splitter back (recipients(),
 * shares()), the pool (fee locked, recipient = splitter), the Montra API
 * (recipientKind 'splitter'), and appends all of it, with the tx hash, to
 * docs/LAUNCH.md (docs/LAUNCH-TEST.md for --test).
 *
 * WHAT IS IRREVERSIBLE
 * - The launch transaction. Once mined, the token, its HYPE pool and the
 *   locked liquidity exist for good: no owner, no admin, no undo.
 * - The fee split. The FeeSplitter is deployed with these two addresses and
 *   [5000, 5000]. The shares can never change. Each recipient can only hand
 *   its own slot on (rotate()) with its own key, so a mistyped address, or one
 *   whose key is lost, takes that half of the fees away forever.
 * - The fee tier. With a splitter as recipient the pool's fee is locked from
 *   launch (feeLocked): nobody can lower it, ever.
 * - Name, symbol, image, description, links and metadata URI, the pair (HYPE)
 *   and the supply: fixed at launch.
 * - The launch fee and the gas: spent, even if you launch again.
 * Harmless: the dry run, the uploads (cleared after about an hour if no launch
 * names them), the read-back checks and the LAUNCH.md entry.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { formatEther, formatUnits, isAddress, parseEther, type Hex } from 'viem';
import { addressUrl, txUrl } from '../src/chain.js';
import { config, type Address } from '../src/config.js';
import { heldRoles, type WalletRole } from '../src/env.js';
import { eqAddr, groupDigits, isEntryPoint, plain, sleep } from '../src/jobs/util.js';
import { errMsg } from '../src/log.js';
import { MONTRA } from '../src/montra/addresses.js';
import { getToken, uploadImage, uploadMetadata } from '../src/montra/api.js';
import {
  buildLaunch,
  launchStatus,
  listRows,
  parseLaunchLogs,
  predictToken,
  type LaunchInput,
  type LaunchResult,
  type LaunchRow,
} from '../src/montra/launch.js';
import { getPoolInfo } from '../src/montra/pool.js';
import { readSplitter, type SplitterState } from '../src/montra/splitter.js';
import { loadRisk } from '../src/risk.js';
import { liveAllowedNow, sendTx } from '../src/sender.js';

export const USAGE =
  'usage: pnpm launch --tier <pct> [--dry-run | --confirm] [--test] [--name N] [--symbol S] [--description D] [--image file] ' +
  '[--website U] [--twitter U] [--telegram U] [--discord U] [--first-buy <hype>] [--supply <whole tokens>] [--salt 0x..] ' +
  '[--anti-snipe <seconds>] [--config-id <id>]';

export const DRY_RUN_URIS = {
  metadataURI: 'ipfs://dry-run-placeholder-metadata',
  logo: 'ipfs://dry-run-placeholder-image',
} as const;

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const SHARES: [number, number] = [5000, 5000];

export class UsageError extends Error {}

export interface LaunchArgs {
  tier: number;
  test: boolean;
  confirm: boolean;
  name: string;
  symbol: string;
  description: string;
  image: string;
  socials: { telegram: string; twitter: string; discord: string; website: string; extra: string };
  firstBuyHype: string;
  /** Whole tokens; 0 = the row's own supply. */
  supplyTokens: bigint;
  salt: Hex | null;
  /** Anti-snipe window in seconds; null = a row with no anti-snipe fee. */
  antiSnipeSec: number | null;
  configId: bigint | null;
}

const VALUE_FLAGS = new Set([
  '--anti-snipe',
  '--tier',
  '--name',
  '--symbol',
  '--description',
  '--image',
  '--website',
  '--twitter',
  '--telegram',
  '--discord',
  '--first-buy',
  '--supply',
  '--salt',
  '--config-id',
]);
const BOOL_FLAGS = new Set(['--test', '--dry-run', '--confirm']);

export function parseArgs(argv: string[]): LaunchArgs {
  const v = new Map<string, string>();
  const b = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (BOOL_FLAGS.has(a)) {
      b.add(a);
      continue;
    }
    if (VALUE_FLAGS.has(a)) {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) throw new UsageError(`${a} needs a value`);
      v.set(a, val);
      i++;
      continue;
    }
    throw new UsageError(`unknown argument: ${a}`);
  }
  if (!v.has('--tier')) {
    throw new UsageError('--tier <pct> is required, for example --tier 2. There is no default: the fee tier is locked at launch.');
  }
  const tier = Number(v.get('--tier'));
  if (!Number.isFinite(tier) || tier <= 0 || tier >= 100) throw new UsageError('--tier must be a percentage such as 1, 2 or 3');
  if (b.has('--dry-run') && b.has('--confirm')) throw new UsageError('--dry-run and --confirm cannot be used together');
  const test = b.has('--test');
  for (const f of ['--name', '--symbol']) {
    if (test && v.has(f) && v.get(f) !== 'TESTSPLIT') throw new UsageError('--test always launches TESTSPLIT (name and symbol)');
  }
  const firstBuyHype = v.get('--first-buy') ?? '0';
  if (!/^\d+(\.\d{1,18})?$/.test(firstBuyHype)) throw new UsageError('--first-buy must be a HYPE amount such as 0 or 0.05');
  const supply = v.get('--supply') ?? '0';
  if (!/^\d+$/.test(supply)) throw new UsageError('--supply must be a whole number of tokens');
  const salt = v.get('--salt') ?? null;
  if (salt !== null && !/^0x[0-9a-fA-F]{64}$/.test(salt)) throw new UsageError('--salt must be 0x followed by 64 hex digits');
  const configId = v.get('--config-id') ?? null;
  if (configId !== null && !/^\d+$/.test(configId)) throw new UsageError('--config-id must be a number');
  const antiSnipe = v.get('--anti-snipe') ?? null;
  if (antiSnipe !== null && !/^[1-9]\d*$/.test(antiSnipe)) throw new UsageError('--anti-snipe must be a window in whole seconds, such as 60');

  return {
    tier,
    test,
    confirm: b.has('--confirm'),
    name: test ? 'TESTSPLIT' : (v.get('--name') ?? 'Elyscope'),
    symbol: test ? 'TESTSPLIT' : (v.get('--symbol') ?? 'ESCOPE'),
    description:
      v.get('--description') ??
      (test
        ? 'Throwaway test token for the Elyscope fee split. Not a project token. Do not buy.'
        : 'Elyscope: on-chain and builder checks on every Montra launch, a public trading agent, and a buyback and burn funded by its fees.'),
    image: v.get('--image') ?? 'assets/brand/logo-eye-512.png',
    socials: {
      website: v.get('--website') ?? (test ? '' : config.siteUrl),
      twitter: v.get('--twitter') ?? '',
      telegram: v.get('--telegram') ?? '',
      discord: v.get('--discord') ?? '',
      extra: '',
    },
    firstBuyHype,
    supplyTokens: BigInt(supply),
    salt: salt as Hex | null,
    antiSnipeSec: antiSnipe === null ? null : Number(antiSnipe),
    configId: configId === null ? null : BigInt(configId),
  };
}

export interface LaunchPlan {
  args: LaunchArgs;
  mode: 'dry-run' | 'live';
  row: LaunchRow;
  launchEnabled: boolean;
  launchFee: bigint;
  deployer: Address;
  recipients: [Address, Address];
  labels: [string, string];
  shares: [number, number];
  firstBuy: bigint;
  firstBuyMinOut: bigint;
  /** As passed to launch(): 0 = the row's own. */
  supply: bigint;
  salt: Hex;
  predictedToken: Address;
  value: bigint;
  imagePath: string;
  /** Each one blocks a live launch. */
  problems: string[];
  warnings: string[];
}

const resolveImage = (p: string): string => (isAbsolute(p) ? p : join(config.root, p));

/** A short list: the factory has hundreds of rows. */
function describeRows(rows: LaunchRow[], max = 12): string {
  if (!rows.length) return 'none';
  const shown = rows.slice(0, max).map((r) => `${r.tierPct}% (config id ${r.configId})`).join(', ');
  return rows.length > max ? `${shown} and ${rows.length - max} more` : shown;
}

const hasAntiSnipe = (r: LaunchRow): boolean => r.earlyBuyFeeStartPips > 0;

export async function buildPlan(args: LaunchArgs): Promise<LaunchPlan> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const deployer = config.wallets.DEPLOYER;
  if (!deployer) throw new Error('DEPLOYER_ADDRESS is not set: run pnpm gen-wallets on the VPS first');
  const roles: [WalletRole, WalletRole] = args.test ? ['TEST_BUYBACK', 'TEST_AGENT'] : ['BUYBACK', 'AGENT'];
  const r0 = config.wallets[roles[0]];
  const r1 = config.wallets[roles[1]];
  if (!r0 || !r1) {
    const missing = !r0 ? roles[0] : roles[1];
    throw new Error(`${missing}_ADDRESS is not set${args.test ? ' (pnpm gen-wallets:test writes it to .env.test; use pnpm launch:test)' : ''}`);
  }
  if (eqAddr(r0, r1)) problems.push('the two fee recipients are the same address');
  if (eqAddr(r0, deployer) || eqAddr(r1, deployer)) warnings.push('a fee recipient is the DEPLOYER wallet');
  if (!args.test && config.token) problems.push(`TOKEN_ADDRESS is already set (${config.token}): the real token was launched`);
  if (args.test && config.testToken) warnings.push(`TEST_TOKEN_ADDRESS is already set (${config.testToken}): this is another test launch`);

  const rows = await listRows();
  const hypeRows = rows.filter((r) => r.enabled && r.quoteIsNative);
  const tierRows = hypeRows.filter((r) => Math.abs(r.tierPct - args.tier) < 1e-9);
  // No anti-snipe fee unless one is asked for, and then exactly that window.
  const candidates =
    args.antiSnipeSec === null
      ? tierRows.filter((r) => !hasAntiSnipe(r))
      : tierRows.filter((r) => hasAntiSnipe(r) && r.earlyBuyFeeWindow === args.antiSnipeSec);
  const what = `enabled HYPE-paired ${args.tier}% row ${args.antiSnipeSec === null ? 'without an anti-snipe fee' : `with a ${args.antiSnipeSec} s anti-snipe window`}`;
  const windows = [...new Set(tierRows.filter(hasAntiSnipe).map((r) => r.earlyBuyFeeWindow))].sort((a, b) => a - b);
  let row: LaunchRow | undefined;
  if (args.configId !== null) {
    row = candidates.find((r) => r.configId === args.configId);
    if (!row) {
      throw new Error(`--config-id ${args.configId} is not an ${what} (those are: ${candidates.map((r) => r.configId).join(', ') || 'none'})`);
    }
  } else if (candidates.length === 1) {
    row = candidates[0];
  } else if (candidates.length === 0) {
    throw new Error(
      `no ${what}. Enabled HYPE-paired rows without an anti-snipe fee: ${describeRows(hypeRows.filter((r) => !hasAntiSnipe(r)))}.` +
        (windows.length ? ` Anti-snipe windows offered for ${args.tier}%: ${windows.map((w) => `${w} s`).join(', ')} (--anti-snipe <seconds>).` : ''),
    );
  } else {
    throw new Error(`${candidates.length} rows match (an ${what}: config ids ${candidates.map((r) => r.configId).join(', ')}): review them and pass --config-id`);
  }
  if (!row) throw new Error('no row selected');
  if (hasAntiSnipe(row)) {
    warnings.push(
      `anti-snipe fee: buys pay up to ${row.earlyBuyFeeStartPips / 1e4}% right after launch, falling to ${row.tierPct}% over ${row.earlyBuyFeeWindow} s; Elyscope's own scanner skips the token while that window is open`,
    );
  }

  if (args.tier >= 5) {
    warnings.push(
      `the ${args.tier}% tier is 5% or more: Elyscope's own scanner refuses pools with a fee tier of 5% and above, so this token would never pass its own signal checks`,
    );
  }
  if (!eqAddr(row.hook, MONTRA.LaunchHook)) {
    warnings.push(`the row's hook ${row.hook} is not the pinned LaunchHook ${MONTRA.LaunchHook}: check it against the registry first`);
  }

  const status = await launchStatus();
  if (!status.enabled) problems.push('launches are switched off on the factory (launchEnabled() is false)');

  const risk = loadRisk();
  const firstBuy = parseEther(args.firstBuyHype);
  if (firstBuy > parseEther(String(risk.launch.maxFirstBuyHype))) {
    problems.push(`first buy ${args.firstBuyHype} HYPE is above risk.launch.maxFirstBuyHype (${risk.launch.maxFirstBuyHype} HYPE)`);
  }
  if (args.supplyTokens > 0n && (args.supplyTokens < 1_000_000_000n || args.supplyTokens > 1_000_000_000_000_000n)) {
    problems.push('--supply must be 1 billion to 1 quadrillion whole tokens (or 0 for the row\'s own)');
  }

  const imagePath = resolveImage(args.image);
  if (!existsSync(imagePath)) problems.push(`image file not found: ${args.image}`);
  else if (statSync(imagePath).size > MAX_IMAGE_BYTES) problems.push(`image ${args.image} is larger than 2 MB`);
  else {
    try {
      contentTypeOf(imagePath);
    } catch (e) {
      problems.push(errMsg(e));
    }
  }

  const salt = args.salt ?? (`0x${randomBytes(32).toString('hex')}` as Hex);
  const predictedToken = await predictToken(deployer, salt, row.configId);
  return {
    args,
    mode: args.confirm ? 'live' : 'dry-run',
    row,
    launchEnabled: status.enabled,
    launchFee: status.fee,
    deployer,
    recipients: [r0, r1],
    labels: [roles[0], roles[1]],
    shares: [...SHARES],
    firstBuy,
    // The first buy lands inside the launch transaction: nobody can trade ahead of it.
    firstBuyMinOut: 0n,
    supply: args.supplyTokens * 10n ** 18n,
    salt,
    predictedToken,
    // HYPE-paired row: value = launch fee + first buy.
    value: status.fee + firstBuy,
    imagePath,
    problems,
    warnings,
  };
}

export function contentTypeOf(path: string): string {
  const types: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
  const t = types[extname(path).toLowerCase()];
  if (!t) throw new Error(`image must be PNG, JPEG, WebP or GIF: ${path}`);
  return t;
}

export function launchInput(plan: LaunchPlan, uris: { metadataURI: string; logo: string }): LaunchInput {
  return {
    name: plan.args.name,
    symbol: plan.args.symbol,
    metadataURI: uris.metadataURI,
    logo: uris.logo,
    description: plan.args.description,
    socials: { ...plan.args.socials },
    configId: plan.row.configId,
    supply: plan.supply,
    salt: plan.salt,
    feeRecipients: [...plan.recipients],
    feeShares: [...plan.shares],
    firstBuyAmount: plan.firstBuy,
    firstBuyMinOut: plan.firstBuyMinOut,
  };
}

/** Every launch() argument, plus value and what it is checked against, as text lines. */
export function formatTable(plan: LaunchPlan, uris?: { metadataURI: string; logo: string }): string[] {
  const a = plan.args;
  const r = plan.row;
  const pending = plan.mode === 'live' ? 'uploaded right before sending' : undefined;
  const rows: Array<[string, string]> = [
    ['mode', plan.mode === 'live' ? 'LIVE: sends the launch, irreversible' : 'DRY RUN: simulation only, nothing is sent'],
    ['launch', a.test ? 'phase 5a throwaway test token' : 'phase 5b, the real token'],
    ['name', a.name],
    ['symbol', a.symbol],
    ['metadataURI', uris?.metadataURI ?? pending ?? `${DRY_RUN_URIS.metadataURI} (placeholder)`],
    ['profile.logo', uris?.logo ?? pending ?? `${DRY_RUN_URIS.logo} (placeholder)`],
    ['image file', a.image],
    ['profile.description', a.description],
    ['socials.website', a.socials.website || '(empty)'],
    ['socials.twitter', a.socials.twitter || '(empty)'],
    ['socials.telegram', a.socials.telegram || '(empty)'],
    ['socials.discord', a.socials.discord || '(empty)'],
    ['socials.extra', a.socials.extra || '(empty)'],
    ['configId', String(r.configId)],
    ['fee tier', `${r.tierPct}% (${r.totalFeePips} pips), HYPE-paired, row enabled, fee locked from launch`],
    ['hook', `${r.hook}${eqAddr(r.hook, MONTRA.LaunchHook) ? ' (the pinned LaunchHook)' : ' (NOT the pinned LaunchHook)'}`],
    [
      'anti-snipe fee',
      r.earlyBuyFeeStartPips > 0 ? `starts at ${r.earlyBuyFeeStartPips / 1e4}% and falls to the tier over ${r.earlyBuyFeeWindow} s` : 'none',
    ],
    [
      'supply',
      plan.supply === 0n
        ? `0 = the row's own: ${groupDigits(formatUnits(r.baseSupply, 18))} tokens`
        : `${groupDigits(formatUnits(plan.supply, 18))} tokens`,
    ],
    ['salt', plan.salt],
    ['feeRecipients[0]', `${plan.recipients[0]}  ${plan.labels[0]}`],
    ['feeRecipients[1]', `${plan.recipients[1]}  ${plan.labels[1]}`],
    ['feeShares', `[${plan.shares[0]}, ${plan.shares[1]}] = 50% / 50%, permanent`],
    ['firstBuyAmount', plan.firstBuy === 0n ? '0 HYPE (no first buy)' : `${formatEther(plan.firstBuy)} HYPE`],
    ['firstBuyMinOut', `${plan.firstBuyMinOut} (no minimum: the first buy is inside the launch transaction)`],
    ['permit', 'none (all zero)'],
    ['launch fee', `${formatEther(plan.launchFee)} HYPE (launchFee())`],
    ['launches enabled', plan.launchEnabled ? 'yes (launchEnabled())' : 'NO (launchEnabled() is false)'],
    ['value', `${formatEther(plan.value)} HYPE = launch fee + first buy`],
    ['sender', `${plan.deployer}  DEPLOYER`],
    ['predicted token', `${plan.predictedToken} (predictTokenAddress for this sender, salt and config)`],
  ];
  const width = Math.max(...rows.map(([k]) => k.length));
  const lines = [`Elyscope launch: ${a.name} (${a.symbol})`, ...rows.map(([k, val]) => `  ${k.padEnd(width)}  ${val}`)];
  for (const w of plan.warnings) lines.push(`WARNING: ${w}`);
  for (const p of plan.problems) lines.push(`BLOCKED: ${p}`);
  return lines.map(plain);
}

export type Ask = (question: string) => Promise<string>;

/** The operator types both recipient addresses back. Lowercase or the exact checksummed form; anything else refuses. */
export async function confirmRecipients(plan: LaunchPlan, ask: Ask): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (let i = 0; i < 2; i++) {
    const expected = plan.recipients[i]!;
    const typed = (await ask(`Type fee recipient ${i + 1} (${plan.labels[i]}) exactly, from your own records: `)).trim();
    if (!isAddress(typed, { strict: true }) || typed.toLowerCase() !== expected.toLowerCase()) {
      return { ok: false, reason: `fee recipient ${i + 1} (${plan.labels[i]}) does not match what you typed` };
    }
  }
  return { ok: true };
}

export interface Check {
  name: string;
  /** null = could not be read (unknown, not a pass). */
  ok: boolean | null;
  detail: string;
}

export interface VerifyResult {
  ok: boolean;
  checks: Check[];
  state: SplitterState | null;
  token: Address | null;
}

/**
 * The read-back checks after a launch (and pnpm verify-splitter): the splitter's
 * recipients() and shares(), the pool (recipient = splitter, fee locked,
 * HYPE-paired, known hook) and the Montra API (recipientKind 'splitter').
 */
export async function verifySplitter(opts: {
  splitter: Address;
  expected: [Address, Address];
  labels?: [string, string];
  token?: Address | null;
  apiRetries?: number;
  apiDelayMs?: number;
}): Promise<VerifyResult> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean | null, detail: string): void => {
    checks.push({ name, ok, detail });
  };
  const labels = opts.labels ?? ['recipient 1', 'recipient 2'];
  let state: SplitterState | null = null;
  try {
    state = await readSplitter(opts.splitter);
  } catch (e) {
    add('splitter readable', null, errMsg(e));
  }
  let token: Address | null = opts.token ?? null;
  if (state) {
    const want = opts.expected.map((x) => x.toLowerCase()).join(', ');
    const got = state.recipients.map((x) => x.toLowerCase()).join(', ');
    add(
      'recipients()',
      state.recipients.length === 2 && state.recipients.every((x, i) => eqAddr(x, opts.expected[i])),
      `[${state.recipients.join(', ')}]${got === want ? ` = [${labels.join(', ')}]` : `, expected [${opts.expected.join(', ')}]`}`,
    );
    add('shares()', state.shares.length === 2 && state.shares[0] === 5000 && state.shares[1] === 5000, `[${state.shares.join(', ')}]`);
    if (token) add('splitter token', eqAddr(state.token, token), `${state.token}`);
    token = token ?? state.token;
    add('splitter quote is HYPE', /^0x0{40}$/i.test(state.quote), state.quote);
  }
  if (token) {
    try {
      const info = await getPoolInfo(token);
      if (!info) add('pool', false, `${token} is not a Montra launch token`);
      else {
        add('pool recipient is the splitter', eqAddr(info.recipient, opts.splitter), info.recipient);
        add('fee locked (feeLocked)', info.feeLocked === true, String(info.feeLocked));
        add('HYPE-paired', info.quoteIsNative, info.quote);
        add('known hook', info.hookKnown, info.hook);
      }
    } catch (e) {
      add('pool readable', null, errMsg(e));
    }
    const retries = opts.apiRetries ?? 0;
    let api = null as Awaited<ReturnType<typeof getToken>>;
    for (let i = 0; i <= retries; i++) {
      try {
        api = await getToken(token);
      } catch {
        api = null;
      }
      if (api?.recipientKind === 'splitter') break;
      if (i < retries) await sleep(opts.apiDelayMs ?? 5000);
    }
    if (!api) add('API recipientKind', null, 'the Montra API did not answer for this token (it may not be indexed yet)');
    else {
      add('API recipientKind', api.recipientKind === 'splitter', String(api.recipientKind));
      if (api.splitter) add('API splitter', eqAddr(api.splitter, opts.splitter), api.splitter);
      const feeFixed = (api.raw as { pool?: { feeFixed?: unknown } } | null)?.pool?.feeFixed;
      if (typeof feeFixed === 'boolean') add('API pool.feeFixed', feeFixed, String(feeFixed));
    }
  } else {
    add('token', null, 'token address unknown');
  }
  return { ok: checks.length > 0 && checks.every((c) => c.ok === true), checks, state, token };
}

export function checkLines(checks: Check[]): string[] {
  return checks.map((c) => plain(`${c.ok === true ? 'PASS   ' : c.ok === false ? 'FAIL   ' : 'UNKNOWN'} ${c.name}: ${c.detail}`));
}

function appendLaunchDoc(path: string, plan: LaunchPlan, entry: {
  txHash: Hex;
  status: string;
  uris: { metadataURI: string; logo: string };
  result: LaunchResult | null;
  verify: VerifyResult | null;
  note?: string;
}): void {
  const r = entry.result;
  const lines: string[] = [];
  if (!existsSync(path)) {
    lines.push(
      plan.args.test ? '# Elyscope throwaway test launch (phase 5a)' : '# Elyscope launch record (phase 5b)',
      '',
      'Appended by scripts/launch.ts. Every value below comes from the transaction receipt, the chain or the Montra API.',
      '',
    );
  }
  const cell = (s: string): string => s.replace(/\|/g, '\\|');
  const rows: Array<[string, string]> = [
    ['status', entry.status],
    ['launch tx', `${entry.txHash} (${txUrl(entry.txHash)})`],
    ['name / symbol', `${plan.args.name} / ${plan.args.symbol}`],
    ['token', r ? `${r.token} (${addressUrl(r.token)})` : 'unknown (TokenLaunched not found in the receipt)'],
    ['predicted token', plan.predictedToken],
    ['pool id', r?.poolId ?? 'unknown'],
    ['splitter', r?.splitter ? `${r.splitter} (${addressUrl(r.splitter)})` : 'unknown (FeeSplitterDeployed not found)'],
    ['config id / tier', `${plan.row.configId} / ${plan.row.tierPct}%`],
    ['fee recipients', `${plan.recipients[0]} (${plan.labels[0]}), ${plan.recipients[1]} (${plan.labels[1]})`],
    ['fee shares', `${plan.shares[0]} / ${plan.shares[1]}`],
    ['event recipients', r?.splitterRecipients ? r.splitterRecipients.join(', ') : 'unknown'],
    ['event shares', r?.splitterShares ? r.splitterShares.join(' / ') : 'unknown'],
    ['fee locked (event)', r ? String(r.feeLocked) : 'unknown'],
    ['first buy in / out', r ? `${formatEther(r.firstBuyIn)} HYPE / ${formatUnits(r.firstBuyOut, 18)} tokens` : 'unknown'],
    ['launch fee / value', `${formatEther(plan.launchFee)} HYPE / ${formatEther(plan.value)} HYPE`],
    ['creator (DEPLOYER)', r?.creator ?? plan.deployer],
    ['salt', plan.salt],
    ['metadata URI', entry.uris.metadataURI],
    ['logo', entry.uris.logo],
  ];
  lines.push(`## ${new Date().toISOString()} ${plan.args.test ? 'TEST launch' : 'launch'}: ${plan.args.symbol}`, '', '| field | value |', '| --- | --- |');
  for (const [k, val] of rows) lines.push(`| ${cell(k)} | ${cell(val)} |`);
  lines.push('');
  if (entry.verify) {
    lines.push('Read-back checks:', '');
    for (const l of checkLines(entry.verify.checks)) lines.push(`- ${l}`);
    lines.push('');
  }
  if (entry.note) lines.push(entry.note, '');
  if (r?.token && r.splitter) {
    lines.push(
      'Set in .env on the VPS:',
      '',
      '```',
      plan.args.test ? `TEST_TOKEN_ADDRESS=${r.token}` : `TOKEN_ADDRESS=${r.token}`,
      plan.args.test ? `TEST_SPLITTER_ADDRESS=${r.splitter}` : `SPLITTER_ADDRESS=${r.splitter}`,
      '```',
      '',
    );
  }
  appendFileSync(path, plain(lines.join('\n')) + '\n');
}

export interface LaunchDeps {
  ask: Ask;
  out(line: string): void;
  readImage(path: string): Uint8Array;
  launchDocPath(test: boolean): string;
  apiRetries?: number;
  apiDelayMs?: number;
}

export interface LaunchOutcome {
  status: 'simulated' | 'refused' | 'launched' | 'failed';
  reason?: string;
  txHash?: Hex;
  result?: LaunchResult | null;
  verify?: VerifyResult | null;
}

export async function runLaunch(args: LaunchArgs, deps: LaunchDeps): Promise<LaunchOutcome> {
  const refuse = (reason: string): LaunchOutcome => {
    deps.out(plain(`REFUSED: ${reason}`));
    return { status: 'refused', reason };
  };
  const plan = await buildPlan(args);
  for (const line of formatTable(plan)) deps.out(line);

  /** The launch call, or why it cannot be built. Only ever addressed to the pinned LaunchFactory. */
  const build = (uris: { metadataURI: string; logo: string }): ReturnType<typeof buildLaunch> | string => {
    try {
      const call = buildLaunch(launchInput(plan, uris), plan.value);
      return eqAddr(call.to, MONTRA.LaunchFactory) ? call : `the launch call is addressed to ${call.to}, not the pinned LaunchFactory`;
    } catch (e) {
      return `the launch call could not be built: ${errMsg(e)}`;
    }
  };

  if (!args.confirm) {
    if (liveAllowedNow()) {
      return refuse(
        'DRY_RUN is false in .env, so sendTx would really send. Set DRY_RUN=true for the dry run, or use --confirm for the real launch',
      );
    }
    const call = build(DRY_RUN_URIS);
    if (typeof call === 'string') return refuse(call);
    const out = await sendTx({ role: 'DEPLOYER', purpose: 'launch', to: call.to, data: call.data, value: call.value, ref: plan.predictedToken });
    if (out.status === 'simulated') {
      deps.out(plain(`DRY RUN OK: the launch passed the send function's checks and simulated (eth_call). Nothing was sent.${out.note ? ` Note: ${out.note}` : ''}`));
      if (plan.problems.length) deps.out('The BLOCKED lines above still stop a live launch.');
      return { status: 'simulated' };
    }
    return refuse(`the send function refused the simulated launch: ${out.reason ?? out.status}`);
  }

  if (plan.problems.length) return refuse(plan.problems.join('; '));
  if (!liveAllowedNow()) {
    return refuse('DRY_RUN is not false in .env (or a KILL file exists): nothing can be sent. Run without --confirm for the dry run');
  }
  if (!heldRoles().includes('DEPLOYER')) return refuse('this process does not hold the DEPLOYER key: use pnpm launch (ELYSCOPE_KEY_ROLES=DEPLOYER)');

  deps.out('');
  deps.out('This is IRREVERSIBLE: the token, its pool, the two fee recipients, the 5000 / 5000 split and the fee tier are fixed for good.');
  deps.out('Type both recipient addresses from your own records, not by copying them from the table above.');
  const confirmed = await confirmRecipients(plan, deps.ask);
  if (!confirmed.ok) return refuse(`${confirmed.reason}. Nothing was uploaded or sent.`);

  // Only now: the uploads, right before sending.
  let uris: { metadataURI: string; logo: string };
  try {
    const bytes = deps.readImage(plan.imagePath);
    const image = await uploadImage(bytes, contentTypeOf(plan.imagePath));
    const meta = await uploadMetadata({
      name: args.name,
      symbol: args.symbol,
      description: args.description,
      image: image.uri,
      ...(args.socials.website ? { website: args.socials.website } : {}),
      ...(args.socials.twitter ? { twitter: args.socials.twitter } : {}),
      ...(args.socials.telegram ? { telegram: args.socials.telegram } : {}),
      ...(args.socials.discord ? { discord: args.socials.discord } : {}),
    });
    uris = { metadataURI: meta.uri, logo: image.uri };
  } catch (e) {
    return refuse(`the image or metadata upload failed: ${errMsg(e)}. Nothing was sent; run it again.`);
  }
  deps.out(plain(`uploaded: image ${uris.logo}, metadata ${uris.metadataURI}`));

  const call = build(uris);
  if (typeof call === 'string') return refuse(`${call}. Nothing was sent.`);
  const out = await sendTx({ role: 'DEPLOYER', purpose: 'launch', to: call.to, data: call.data, value: call.value, ref: plan.predictedToken });
  const docPath = deps.launchDocPath(args.test);
  if (out.status !== 'confirmed') {
    if (out.txHash) {
      appendLaunchDoc(docPath, plan, { txHash: out.txHash, status: `${out.status}: ${out.reason ?? ''}`, uris, result: null, verify: null });
    }
    deps.out(plain(`launch ${out.status}: ${out.reason ?? ''}${out.txHash ? ` (tx ${out.txHash})` : ''}`));
    return { status: out.status === 'refused' ? 'refused' : 'failed', reason: out.reason, txHash: out.txHash };
  }

  const txHash = out.txHash!;
  deps.out(`launch confirmed: ${txHash}`);
  let result: LaunchResult | null = null;
  try {
    result = parseLaunchLogs(out.logs ?? []);
  } catch (e) {
    deps.out(plain(`could not parse the launch logs: ${errMsg(e)}`));
  }
  let verify: VerifyResult | null = null;
  let note: string | undefined;
  if (!result) note = 'TokenLaunched was not found in the receipt: check the transaction on the explorer by hand.';
  else if (!result.splitter) note = 'FeeSplitterDeployed was not found in the receipt: check the transaction on the explorer by hand.';
  else {
    if (!eqAddr(result.token, plan.predictedToken)) note = `the token ${result.token} differs from the predicted ${plan.predictedToken}`;
    verify = await verifySplitter({
      splitter: result.splitter,
      expected: plan.recipients,
      labels: plan.labels,
      token: result.token,
      apiRetries: deps.apiRetries ?? 6,
      apiDelayMs: deps.apiDelayMs ?? 5000,
    });
    for (const l of checkLines(verify.checks)) deps.out(l);
  }
  appendLaunchDoc(docPath, plan, { txHash, status: 'confirmed', uris, result, verify, note });
  if (note) deps.out(plain(`NOTE: ${note}`));
  deps.out(`recorded in ${docPath}`);
  if (result?.token && result.splitter) {
    deps.out(
      args.test
        ? `Set TEST_TOKEN_ADDRESS=${result.token} and TEST_SPLITTER_ADDRESS=${result.splitter} in .env`
        : `Set TOKEN_ADDRESS=${result.token} and SPLITTER_ADDRESS=${result.splitter} in .env`,
    );
  }
  return { status: 'launched', txHash, result, verify };
}

async function main(argv: string[]): Promise<number> {
  let args: LaunchArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      console.error(USAGE);
      return 2;
    }
    throw e;
  }
  // Opened only when a question is asked, so a dry run never waits on stdin.
  const io: { rl: ReturnType<typeof createInterface> | null } = { rl: null };
  try {
    const outcome = await runLaunch(args, {
      ask: (q) => {
        io.rl ??= createInterface({ input: process.stdin, output: process.stdout });
        return io.rl.question(q);
      },
      out: (line) => console.log(line),
      readImage: (p) => readFileSync(p),
      launchDocPath: (test) => join(config.root, 'docs', test ? 'LAUNCH-TEST.md' : 'LAUNCH.md'),
    });
    return outcome.status === 'simulated' || outcome.status === 'launched' ? 0 : 1;
  } finally {
    io.rl?.close();
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      console.error(`launch error: ${errMsg(e)}`);
      process.exit(1);
    });
}
