/**
 * Liquidates the retired agent wallet (AGENT_OLD, see scripts/rotate-agent.ts)
 * into the new AGENT wallet. Owner decision 2026-12-07: "sell all tokens, add
 * the fresh wallet". Run ONLY by the owner, by hand; no service imports it, and
 * only this package script holds the AGENT_OLD key.
 *
 *   pnpm liquidate-old                                  dry run: a table, sends nothing
 *   pnpm liquidate-old --confirm --to <AGENT_ADDRESS>   sells everything, then sweeps
 *
 * 1. Finds every token AGENT_OLD may hold: tokens in the database (positions of
 *    any status, trades, the old agent's trade and approve sends) and the
 *    wallet's trades on the Montra API, then reads each one's balanceOf on chain.
 * 2. Dry run (default): prints token, balance, the sell quote in HYPE and what
 *    happens to it. Nothing is signed or sent.
 * 3. --confirm with --to equal to the configured NEW AGENT_ADDRESS (typed by the
 *    owner, checked here and again by the send function): for each token, an
 *    approval of the LaunchRouter when the allowance is short (purpose 'approve'),
 *    then a sale of the whole balance to AGENT_OLD itself (purpose 'liquidate':
 *    pinned router, slippage cap, deadline; NOT under neverSellAtLoss, this is the
 *    owner's explicit liquidation). A size the pool refuses is halved down to 1/16;
 *    a token the pool refuses entirely is reported and skipped.
 * 4. Then sweeps AGENT_OLD's HYPE minus gas to AGENT_ADDRESS (purpose 'sweep').
 *    When a token could not be sold, risk.gasReserveHype stays behind so it can
 *    still be sold later. No sweep while a sale has no receipt yet.
 *
 * Every send goes through sendTx() and is journaled in `sends`. KILL refuses
 * everything; DRY_RUN=true (startup or .env) turns every send into a simulation.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatEther, getAddress, isAddress, parseEther } from 'viem';
import { publicClient } from '../src/chain.js';
import { config, type Address } from '../src/config.js';
import { db } from '../src/db.js';
import { heldRoles } from '../src/env.js';
import { errMsg } from '../src/log.js';
import { getWalletTrades } from '../src/montra/api.js';
import { MONTRA } from '../src/montra/addresses.js';
import { minOut } from '../src/montra/core.js';
import { buildApprove, buildSell, deadlineIn, getPoolInfo, quoteSell, tokenAllowance, tokenBalance, type PoolInfo } from '../src/montra/pool.js';
import { loadRisk, type Risk } from '../src/risk.js';
import { liveAllowedNow, sendTx, type TxOutcome } from '../src/sender.js';
import { isKilled } from '../src/state.js';
import { fmtAmount } from '../src/units.js';

export const USAGE = 'usage: pnpm liquidate-old [--confirm --to <new AGENT_ADDRESS>] [--no-api]';

/** A full sale the pool refuses is tried at 1/2, 1/4, 1/8 and 1/16 of the balance. */
const CHUNK_STEPS = 4;
/** Sale deadline in seconds (the send function allows at most 30 minutes). */
const DEADLINE_SEC = 300;
/** The sweep leaves this many times its own gas behind: the signed gas limit is 1.2x and fees move. */
const SWEEP_GAS_HEADROOM = 3n;

export class UsageError extends Error {}

export interface LiquidateArgs {
  confirm: boolean;
  to: string | null;
  api: boolean;
}

export function parseArgs(argv: string[]): LiquidateArgs {
  const a: LiquidateArgs = { confirm: false, to: null, api: true };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    if (x === '--confirm') a.confirm = true;
    else if (x === '--no-api') a.api = false;
    else if (x === '--to') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError('--to needs an address');
      a.to = v;
      i++;
    } else throw new UsageError(`unknown argument ${x}`);
  }
  if (a.to !== null && !a.confirm) throw new UsageError('--to only goes with --confirm');
  return a;
}

const eq = (a?: string | null, b?: string | null): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Every token the old agent wallet may hold, with where it was found. */
export async function candidateTokens(old: Address, useApi: boolean): Promise<{ tokens: Map<string, Set<string>>; notes: string[] }> {
  const tokens = new Map<string, Set<string>>();
  const notes: string[] = [];
  const add = (t: string | null | undefined, source: string): void => {
    if (!t || !isAddress(t)) return;
    const k = t.toLowerCase();
    if (!tokens.has(k)) tokens.set(k, new Set());
    tokens.get(k)!.add(source);
  };
  const d = db();
  for (const r of d.prepare('select distinct lower(token) t from positions').all() as Array<{ t: string }>) add(r.t, 'positions');
  for (const r of d.prepare('select distinct lower(token) t from trades').all() as Array<{ t: string }>) add(r.t, 'trades');
  for (const r of d
    .prepare(`select distinct lower(ref) t from sends where role in ('AGENT','AGENT_OLD') and purpose in ('trade_buy','trade_sell','approve','liquidate') and ref is not null`)
    .all() as Array<{ t: string }>) {
    add(r.t, 'sends');
  }
  if (useApi) {
    try {
      const trades = await getWalletTrades(old);
      if (trades === null) notes.push('Montra API: no wallet trades answer (database tokens only)');
      else for (const t of trades) add(t.token, 'montra api');
    } catch (e) {
      notes.push(`Montra API: wallet trades not readable (${errMsg(e)}), database tokens only`);
    }
  }
  return { tokens, notes };
}

export interface Holding {
  token: Address;
  symbol: string | null;
  balance: bigint | null;
  info: PoolInfo | null;
  /** What one sale sells: the whole balance, or the largest chunk the pool takes. */
  amount: bigint;
  quote: bigint | null;
  /** True when this token is sold on --confirm. */
  sellable: boolean;
  note: string;
}

async function sellable(info: PoolInfo, balance: bigint): Promise<{ amount: bigint; quote: bigint } | { reason: string }> {
  let amount = balance;
  let last = '';
  for (let step = 0; step <= CHUNK_STEPS && amount > 0n; step++, amount /= 2n) {
    let q;
    try {
      q = await quoteSell(info, amount);
    } catch (e) {
      return { reason: `sell quote unknown (${errMsg(e)}): skipped, run again later` };
    }
    if (q.ok) return { amount, quote: q.amountOut };
    if (q.notSellableYet) return { reason: `nothing is sellable yet: ${q.reason}` };
    last = q.reason;
  }
  return { reason: `the pool refuses even 1/${2 ** CHUNK_STEPS} of the balance: ${last}` };
}

/** Balances, pools and quotes for every candidate token. Read-only. */
export async function survey(old: Address, tokens: Iterable<string>): Promise<{ held: Holding[]; checked: number }> {
  const held: Holding[] = [];
  let checked = 0;
  const sym = db().prepare('select symbol from signals where token = ?');
  for (const t of tokens) {
    checked += 1;
    const token = t.toLowerCase() as Address;
    const symbol = ((sym.get(token) as { symbol: string | null } | undefined)?.symbol ?? null)?.replace(/^\$+/, '') ?? null;
    const h: Holding = { token, symbol, balance: null, info: null, amount: 0n, quote: null, sellable: false, note: '' };
    try {
      h.balance = await tokenBalance(token, old);
    } catch (e) {
      held.push({ ...h, note: `balance unknown (${errMsg(e)}): skipped, run again later` });
      continue;
    }
    if (h.balance <= 0n) continue;
    h.amount = h.balance;
    if (eq(token, config.token)) {
      held.push({ ...h, note: 'the project token: never liquidated' });
      continue;
    }
    try {
      h.info = await getPoolInfo(token);
    } catch (e) {
      held.push({ ...h, note: `pool read failed (${errMsg(e)}): skipped, run again later` });
      continue;
    }
    if (!h.info) {
      held.push({ ...h, note: 'not a Montra launch token: skipped' });
      continue;
    }
    if (!h.info.quoteIsNative || !h.info.quoteIsCurrency0) {
      held.push({ ...h, note: 'not paired with native HYPE: skipped' });
      continue;
    }
    const s = await sellable(h.info, h.balance);
    if ('reason' in s) {
      held.push({ ...h, note: s.reason });
      continue;
    }
    h.amount = s.amount;
    h.quote = s.quote;
    h.sellable = true;
    h.note = s.amount < h.balance ? `the pool takes only ${fmtAmount(s.amount)} now: that part sells` : 'sells in full';
    held.push(h);
  }
  return { held, checked };
}

const pad = (s: string, n: number): string => (s.length >= n ? s : s + ' '.repeat(n - s.length));

/** The dry-run table: token, symbol, balance, sell quote in HYPE, worst fill allowed, what happens. */
export function formatTable(held: Holding[], risk: Risk): string[] {
  const lines = [
    `${pad('token', 43)} ${pad('symbol', 10)} ${pad('balance', 20)} ${pad('sell quote HYPE', 16)} ${pad('min out HYPE', 14)} note`,
  ];
  for (const h of held) {
    lines.push(
      `${pad(h.token, 43)} ${pad(h.symbol ?? '?', 10)} ${pad(h.balance === null ? 'unknown' : fmtAmount(h.balance), 20)} ` +
        `${pad(h.quote === null ? '-' : fmtAmount(h.quote, 6), 16)} ${pad(h.quote === null ? '-' : fmtAmount(minOut(h.quote, risk.slippageBps), 6), 14)} ${h.note}`,
    );
  }
  return lines;
}

export interface SaleResult {
  token: Address;
  status: TxOutcome['status'] | 'skipped';
  reason: string;
  txHash?: string;
}

async function sellOne(old: Address, h: Holding, risk: Risk): Promise<SaleResult> {
  const info = h.info!;
  let allowance: bigint | null;
  try {
    allowance = await tokenAllowance(h.token, old, MONTRA.LaunchRouter);
  } catch {
    allowance = null;
  }
  let quoted = h.quote!;
  if (allowance === null || allowance < h.amount) {
    const ap = buildApprove(h.token, MONTRA.LaunchRouter, h.balance ?? h.amount);
    const out = await sendTx({ role: 'AGENT_OLD', purpose: 'approve', to: ap.to, data: ap.data, value: ap.value, ref: h.token });
    if (!out.ok) return { token: h.token, status: out.status, reason: `approve ${out.status}: ${out.reason ?? ''}`.trim(), txHash: out.txHash };
    try {
      const q = await quoteSell(info, h.amount);
      if (!q.ok) return { token: h.token, status: 'skipped', reason: `sell quote refused after the approval: ${q.reason}` };
      quoted = q.amountOut;
    } catch (e) {
      return { token: h.token, status: 'skipped', reason: `sell quote unknown after the approval (${errMsg(e)})` };
    }
  }
  const tx = buildSell(info, h.amount, minOut(quoted, risk.slippageBps), old, deadlineIn(DEADLINE_SEC));
  const out = await sendTx({ role: 'AGENT_OLD', purpose: 'liquidate', to: tx.to, data: tx.data, value: tx.value, ref: h.token });
  const got = out.amountOut ?? out.quoted;
  return {
    token: h.token,
    status: out.status,
    reason: out.ok ? `sold ${fmtAmount(h.amount)} tokens for ${got === undefined ? 'unknown' : fmtAmount(got, 6)} HYPE` : (out.reason ?? out.status),
    txHash: out.txHash,
  };
}

/** The HYPE the sweep moves: the balance less its gas (with headroom) and `keep`. Null when nothing is left. */
export function sweepAmount(balance: bigint, gasLimit: bigint, gasPrice: bigint, keep: bigint): bigint | null {
  const v = balance - gasLimit * gasPrice * SWEEP_GAS_HEADROOM - keep;
  return v > 0n ? v : null;
}

/** The whole run. Returns the exit code; `out` prints a line. */
export async function main(argv: string[], out: (line: string) => void = console.log): Promise<number> {
  let args: LiquidateArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    out(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const old = config.wallets.AGENT_OLD;
  const agent = config.wallets.AGENT;
  if (!old) {
    out('AGENT_OLD_ADDRESS is not configured: run pnpm rotate-agent first');
    return 2;
  }
  if (!agent) {
    out('AGENT_ADDRESS is not configured');
    return 2;
  }
  if (eq(old, agent)) {
    out('AGENT_ADDRESS equals AGENT_OLD_ADDRESS: run pnpm rotate-agent first');
    return 2;
  }
  let risk: Risk;
  try {
    risk = loadRisk();
  } catch (e) {
    out(`risk config invalid: ${errMsg(e)}`);
    return 2;
  }
  if (args.confirm) {
    if (!args.to || !isAddress(args.to) || !eq(args.to, agent)) {
      out(`--to must be the configured new AGENT_ADDRESS (${getAddress(agent)}), typed in full: nothing sent`);
      return 2;
    }
    if (isKilled()) {
      out('KILL file present: nothing may be sent');
      return 2;
    }
    if (liveAllowedNow() && !heldRoles().includes('AGENT_OLD')) {
      out('this process does not hold the AGENT_OLD key: run it as pnpm liquidate-old');
      return 2;
    }
  }

  out(`AGENT_OLD ${getAddress(old)} -> new AGENT ${getAddress(agent)}`);
  const { tokens, notes } = await candidateTokens(old, args.api);
  for (const n of notes) out(`note: ${n}`);
  const { held, checked } = await survey(old, tokens.keys());
  let hype: bigint | null = null;
  try {
    hype = await publicClient.getBalance({ address: old });
  } catch (e) {
    out(`note: HYPE balance unknown (${errMsg(e)})`);
  }
  out(`HYPE balance: ${hype === null ? 'unknown' : `${formatEther(hype)} HYPE`}`);
  out(`${checked} tokens checked, ${held.length} held:`);
  for (const l of formatTable(held, risk)) out(`  ${l}`);
  const toSell = held.filter((h) => h.sellable);
  const total = toSell.reduce((a, h) => a + (h.quote ?? 0n), 0n);
  out(`total sell quote: ${fmtAmount(total, 6)} HYPE for ${toSell.length} of ${held.length} tokens (worst fill allowed: ${risk.slippageBps / 100}% under the quote)`);
  const leftover = held.some((h) => !h.sellable || h.amount < (h.balance ?? 0n));

  if (!args.confirm) {
    out(
      `then a sweep of the HYPE minus gas${leftover ? ` and a ${risk.gasReserveHype} HYPE reserve (a token stays unsold)` : ''} to ${getAddress(agent)}`,
    );
    out(`DRY RUN: nothing was sent. To liquidate: pnpm liquidate-old --confirm --to ${getAddress(agent)}`);
    return 0;
  }

  const live = liveAllowedNow();
  out(live ? 'LIVE: sending now' : 'DRY_RUN is on: every send below is only simulated, nothing leaves this machine');
  const results: SaleResult[] = [];
  for (const h of toSell) {
    if (isKilled()) {
      out('KILL appeared: stopping');
      return 1;
    }
    let r: SaleResult;
    try {
      r = await sellOne(old, h, risk);
    } catch (e) {
      r = { token: h.token, status: 'skipped', reason: `error: ${errMsg(e)}` };
    }
    results.push(r);
    out(`  ${h.symbol ?? h.token} ${r.status}: ${r.reason}${r.txHash ? ` (tx ${r.txHash})` : ''}`);
  }
  for (const h of held.filter((x) => !x.sellable)) out(`  ${h.symbol ?? h.token} skipped: ${h.note}`);

  if (results.some((r) => r.status === 'sent')) {
    out('a sale has no receipt yet: no sweep now. Run pnpm liquidate-old again once it is settled.');
    return 1;
  }
  const unsold = leftover || results.some((r) => r.status !== 'confirmed' && r.status !== 'simulated');
  let balance: bigint;
  let gasPrice: bigint;
  let gasLimit: bigint;
  try {
    balance = await publicClient.getBalance({ address: old });
    gasPrice = await publicClient.getGasPrice();
    gasLimit = await publicClient.estimateGas({ account: old, to: agent, value: 1n }).catch(() => 21_000n);
  } catch (e) {
    out(`sweep: balance or gas price unknown (${errMsg(e)}): no sweep, run again later`);
    return 1;
  }
  const keep = unsold ? parseEther(String(risk.gasReserveHype)) : 0n;
  const value = sweepAmount(balance, gasLimit, gasPrice, keep);
  if (value === null) {
    out(`sweep: nothing to move (balance ${formatEther(balance)} HYPE${keep > 0n ? `, keeping ${formatEther(keep)} HYPE for the unsold tokens` : ''})`);
    return unsold ? 1 : 0;
  }
  const sw = await sendTx({ role: 'AGENT_OLD', purpose: 'sweep', to: agent, value });
  out(
    `sweep ${formatEther(value)} HYPE to ${getAddress(agent)}: ${sw.status}${sw.txHash ? ` (tx ${sw.txHash})` : ''}${sw.reason ? `: ${sw.reason}` : ''}` +
      (keep > 0n ? ` (kept ${formatEther(keep)} HYPE in AGENT_OLD for the unsold tokens)` : ''),
  );
  if (sw.ok && sw.status === 'confirmed') {
    out(`Next: stop the agent, pnpm reset-ledger --apply, then pnpm capital add --type start --tx ${sw.txHash}`);
  }
  return sw.ok && !unsold ? 0 : 1;
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const strip = (p: string): string => p.replace(/\.(c|m)?(t|j)s$/, '');
  return strip(resolve(entry)) === strip(fileURLToPath(import.meta.url));
})();

if (isMain) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      console.error(`liquidate-old error: ${errMsg(e)}`);
      process.exit(1);
    });
}
