/**
 * Phase 3b step 2a: a 0-value self transaction from the AGENT wallet, built
 * and sent ONLY through sendTx() (purpose 'self_test'), once per RPC, with the
 * time to confirmation. In dry-run sendTx only simulates: nothing leaves the
 * machine and the time is the simulation's.
 *
 *   pnpm self-test                                  # both public RPCs
 *   pnpm self-test --rpc https://rpc.montramarkets.xyz
 *   pnpm self-test --rpc alchemy                    # the Alchemy RPC from .env, key never printed
 *   pnpm self-test --confirm                        # required when live: sends a real 0-value tx
 *
 * Each RPC runs in its own child process, so that RPC is the only one the
 * send function can use (the RPC list is fixed when a process starts). The
 * parent never loads .env or a key; each child loads them itself.
 * Time measured: from the sendTx call to its outcome (checks, simulation,
 * send and receipt).
 */
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const DEFAULT_RPCS = ['https://rpc.elysium.kinetiq.xyz', 'https://rpc.montramarkets.xyz'];
const MARK = 'SELF_TEST_RESULT ';
const argv = process.argv.slice(2);
const has = (flag: string): boolean => argv.includes(flag);
const values = (name: string): string[] => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]!] : []));

interface Result {
  rpc: string;
  role: string;
  status: string;
  dryRun: boolean | null;
  ms: number | null;
  txHash: string | null;
  reason: string | null;
}

/** Host only: a hosted RPC URL carries its API key in the path. */
function maskRpc(u: string): string {
  try {
    const url = new URL(u);
    return `${url.protocol}//${url.host}${url.pathname.length > 1 ? '/***' : ''}`;
  } catch {
    return '***';
  }
}

async function child(): Promise<void> {
  const role = (values('--role')[0] ?? 'AGENT').toUpperCase();
  const emit = (r: Result): void => {
    process.stdout.write(`${MARK}${JSON.stringify(r)}\n`);
  };
  // Imported only here, after the parent pinned RPC_URLS / ALCHEMY_KEY for this run.
  const { config } = await import('../src/config.js');
  const { WALLET_ROLES } = await import('../src/env.js');
  const { errMsg } = await import('../src/log.js');
  const { liveAllowedNow, sendTx } = await import('../src/sender.js');
  const rpc = config.rpcUrls.length === 1 ? maskRpc(config.rpcUrls[0]!) : `${config.rpcUrls.length} RPCs`;
  const base: Result = { rpc, role, status: 'error', dryRun: null, ms: null, txHash: null, reason: null };
  if (config.rpcUrls.length !== 1) return emit({ ...base, reason: 'expected exactly one RPC for this run' });
  if (!(WALLET_ROLES as readonly string[]).includes(role)) return emit({ ...base, reason: `unknown role ${role}` });
  const walletRole = role as (typeof WALLET_ROLES)[number];
  const from = config.wallets[walletRole];
  if (!from) return emit({ ...base, reason: `${role}_ADDRESS is not configured` });
  if (liveAllowedNow() && !has('--confirm')) {
    return emit({ ...base, status: 'not_sent', dryRun: false, reason: 'live mode: pass --confirm to send a real 0-value transaction' });
  }
  try {
    const t0 = performance.now();
    const out = await sendTx({ role: walletRole, purpose: 'self_test', to: from, value: 0n, data: '0x', ref: 'self_test' });
    emit({
      ...base,
      status: out.status,
      dryRun: out.dryRun,
      ms: Math.round(performance.now() - t0),
      txHash: out.txHash ?? null,
      reason: out.reason ?? out.note ?? null,
    });
  } catch (e) {
    emit({ ...base, reason: errMsg(e) });
  }
}

function parent(): void {
  const targets = values('--rpc');
  const list = targets.length ? targets : DEFAULT_RPCS;
  const role = values('--role')[0] ?? 'AGENT';
  const script = fileURLToPath(import.meta.url);
  const results: Result[] = [];
  for (const target of list) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (target === 'alchemy') {
      env.RPC_URLS = '';
      delete env.ALCHEMY_KEY; // the child reads it from .env
    } else {
      env.RPC_URLS = target;
      env.ALCHEMY_KEY = ''; // set and empty: .env cannot add Alchemy in front of this RPC
    }
    const label = target === 'alchemy' ? 'alchemy (key hidden)' : maskRpc(target);
    const r = spawnSync(
      process.execPath,
      [...process.execArgv, script, '--child', '--role', role, ...(has('--confirm') ? ['--confirm'] : [])],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 300_000 },
    );
    const line = (r.stdout ?? '')
      .split('\n')
      .reverse()
      .find((l) => l.startsWith(MARK));
    if (!line) {
      results.push({ rpc: label, role, status: 'error', dryRun: null, ms: null, txHash: null, reason: r.error ? r.error.message : `child exited with ${r.status}` });
      continue;
    }
    const res = JSON.parse(line.slice(MARK.length)) as Result;
    results.push({ ...res, rpc: target === 'alchemy' ? label : res.rpc });
  }

  console.log('Elyscope self-test: 0-value self transaction through sendTx (purpose self_test)\n');
  const w = Math.max(3, ...results.map((r) => r.rpc.length));
  console.log(`${'RPC'.padEnd(w)}  ${'status'.padEnd(10)}  ${'time'.padEnd(9)}  tx / reason`);
  for (const r of results) {
    const time = r.ms === null ? '-' : `${r.ms} ms`;
    const what = (r.txHash ?? r.reason ?? '').replace(/\s+/g, ' ').trim();
    console.log(`${r.rpc.padEnd(w)}  ${r.status.padEnd(10)}  ${time.padEnd(9)}  ${what}`);
  }
  if (results.some((r) => r.dryRun)) console.log('\nDry-run: only simulated, nothing was sent. The time is the simulation time.');
  const notes = new Set<string>();
  for (const r of results) {
    if (r.dryRun && /fall under the .* reserve/.test(r.reason ?? '') && r.role.toUpperCase() === 'AGENT') {
      notes.add('The dry-run paper wallet is empty: run the agent once in dry-run (it records the paper start capital) or run this live.');
    }
    if (r.dryRun && /Invalid parameters|overrides is not served/i.test(r.reason ?? '')) {
      notes.add(
        'This RPC does not serve eth_call with state overrides, which the dry-run simulation uses. A live send uses no override; test this RPC live.',
      );
    }
  }
  for (const n of notes) console.log(n);
  const bad = results.filter((r) => r.status !== 'confirmed' && r.status !== 'simulated');
  process.exitCode = bad.length ? 1 : 0;
}

if (has('--child')) {
  child().catch((e: unknown) => {
    // URLs masked: an RPC URL in an error message can carry a key.
    const reason = String((e as Error)?.message ?? e).replace(/https?:\/\/[^\s"']+/g, (u) => maskRpc(u)).slice(0, 600);
    process.stdout.write(`${MARK}${JSON.stringify({ rpc: '?', role: '?', status: 'error', dryRun: null, ms: null, txHash: null, reason })}\n`);
  });
} else {
  parent();
}
