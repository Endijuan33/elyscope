/**
 * "No code path can send a transaction when DRY_RUN=true":
 *   1. a static scan of src/ and scripts/: the signing APIs appear only in
 *      src/sender.ts (and scripts/gen-wallets.ts, which only derives addresses);
 *   2. sendTx in dry-run never reaches the wallet client: createWalletClient
 *      and privateKeyToAccount are booby-trapped and must never be called while
 *      every purpose the agent uses goes through to 'simulated'.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { heldRoles } from '../../src/env.js';
import { liveAllowedNow, sendTx } from '../../src/sender.js';
import * as S from './support.js';

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>();
  return {
    ...actual,
    createWalletClient: vi.fn(() => {
      throw new Error('createWalletClient reached in dry-run');
    }),
  };
});
vi.mock('viem/accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem/accounts')>();
  return {
    ...actual,
    privateKeyToAccount: vi.fn(() => {
      throw new Error('privateKeyToAccount reached in dry-run');
    }),
  };
});
vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const { fakePublicClient } = await import('./support.js');
  return { ...actual, publicClient: fakePublicClient };
});
vi.mock('../../src/montra/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/core.js')>();
  const { fakeCore } = await import('./support.js');
  return { ...actual, ...fakeCore };
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

function codeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...codeFiles(p));
    else if (CODE.test(name)) out.push(p);
  }
  return out;
}

function offenders(pattern: RegExp, allowed: readonly string[]): string[] {
  const hits: string[] = [];
  for (const file of [...codeFiles(join(ROOT, 'src')), ...codeFiles(join(ROOT, 'scripts'))]) {
    const rel = relative(ROOT, file).split('\\').join('/');
    if (allowed.includes(rel)) continue;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (pattern.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
  }
  return hits;
}

describe('static: only the send function can sign', () => {
  const SIGNING = /\b(createWalletClient|privateKeyToAccount|sendTransaction|writeContract|signTransaction)\b/;

  it('the signing APIs appear nowhere in src/ or scripts/ outside src/sender.ts, the perps signer and the key scripts', () => {
    // gen-wallets, gen-perps-wallet and rotate-agent only derive public addresses from the keys they write to .env.
    // src/perps/sign.ts signs Hyperliquid actions for src/perps/exchange.ts only (test/perps/static.test.ts).
    expect(offenders(SIGNING, ['src/sender.ts', 'scripts/gen-wallets.ts', 'scripts/rotate-agent.ts', 'scripts/gen-perps-wallet.ts', 'src/perps/sign.ts'])).toEqual([]);
    expect(readFileSync(join(ROOT, 'scripts/rotate-agent.ts'), 'utf8')).not.toMatch(/\b(createWalletClient|sendTransaction|writeContract|signTransaction|sendTx)\b/);
  });

  it("the rotation purposes 'liquidate' and 'sweep' are used only by the owner's scripts/liquidate-old.ts", () => {
    expect(offenders(/purpose:\s*'(liquidate|sweep)'/, ['scripts/liquidate-old.ts'])).toEqual([]);
    expect(offenders(/'(liquidate|sweep)'/, ['src/sender.ts', 'scripts/liquidate-old.ts'])).toEqual([]);
    expect(readFileSync(join(ROOT, 'scripts/liquidate-old.ts'), 'utf8')).toMatch(/purpose: 'liquidate'/);
    expect(readFileSync(join(ROOT, 'scripts/liquidate-old.ts'), 'utf8')).toMatch(/purpose: 'sweep'/);
  });

  it('the AGENT_OLD role appears only in env/config/sender and the rotation scripts; no service imports them', () => {
    expect(
      offenders(/\bAGENT_OLD\b/, ['src/env.ts', 'src/config.ts', 'src/sender.ts', 'scripts/rotate-agent.ts', 'scripts/liquidate-old.ts']),
    ).toEqual([]);
    expect(offenders(/(from\s+|import\()['"][^'"]*(liquidate-old|rotate-agent|reset-ledger)/, [])).toEqual([]);
  });

  it('only the liquidate-old package script holds the AGENT_OLD key; no systemd unit does', () => {
    const scripts = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    const withOld = Object.entries(scripts).filter(([, cmd]) => /ELYSCOPE_KEY_ROLES=[^\s]*AGENT_OLD/.test(cmd));
    expect(withOld).toEqual([['liquidate-old', 'ELYSCOPE_KEY_ROLES=AGENT_OLD tsx scripts/liquidate-old.ts']]);
    expect(scripts['rotate-agent']).not.toMatch(/ELYSCOPE_KEY_ROLES/);
    expect(scripts['reset-ledger']).not.toMatch(/ELYSCOPE_KEY_ROLES/);
    const units = join(ROOT, 'deploy', 'systemd');
    for (const f of readdirSync(units)) expect(readFileSync(join(units, f), 'utf8'), f).not.toMatch(/AGENT_OLD|liquidate-old/);
  });

  it('the scan really sees them where they are (it is not a no-op)', () => {
    const sender = readFileSync(join(ROOT, 'src/sender.ts'), 'utf8');
    expect(SIGNING.test(sender)).toBe(true);
    expect(sender).toMatch(/\bcreateWalletClient\b/);
    expect(sender).toMatch(/\bprivateKeyToAccount\b/);
  });

  it('other ways to sign or send appear nowhere at all', () => {
    const OTHER = /\b(signMessage|signTypedData|mnemonicToAccount|hdKeyToAccount|walletActions)\b/;
    // The one exception: the Hyperliquid EIP-712 signature (src/perps/sign.ts, called only by src/perps/exchange.ts).
    expect(offenders(OTHER, ['src/perps/sign.ts'])).toEqual([]);
  });

  it('a raw broadcast (sendRawTransaction) appears only in src/sender.ts, after the signed hash is recorded', () => {
    expect(offenders(/\bsendRawTransaction\b/, ['src/sender.ts'])).toEqual([]);
    expect(readFileSync(join(ROOT, 'src/sender.ts'), 'utf8')).toMatch(/\bsendRawTransaction\b/);
  });

  it('only src/sender.ts (and the perps order function, PERPS key only) reads a held key (heldPrivateKey is defined in src/env.ts)', () => {
    expect(offenders(/\bheldPrivateKey\b/, ['src/sender.ts', 'src/env.ts', 'src/perps/exchange.ts'])).toEqual([]);
  });
});

describe('runtime: sendTx in dry-run never reaches the wallet client', () => {
  beforeAll(() => S.quietLogs());
  beforeEach(() => {
    vi.clearAllMocks();
    S.useFixedClock();
    S.resetWorld();
    S.market.add(S.TOKEN_A);
    S.insertCapital(S.hype(4));
    S.insertSignal(S.TOKEN_A);
    S.insertCallPost(S.TOKEN_A);
  });
  afterEach(() => S.cleanupWorld());

  it('the test process is in dry-run and holds no key', () => {
    expect(config.dryRun).toBe(true);
    expect(liveAllowedNow()).toBe(false);
    expect(heldRoles()).toEqual([]);
  });

  it('buy, approve, sell and self test all end as simulated; no wallet client, no key, no receipt wait', async () => {
    const outs = [
      await sendTx(S.buyReq(S.TOKEN_A, S.hype(0.2))),
      await sendTx(S.approveReq(S.TOKEN_A)),
      await sendTx(S.sellReq(S.TOKEN_A, S.hype(1000))),
      await sendTx(S.selfTestReq()),
    ];
    for (const o of outs) {
      expect(o).toMatchObject({ ok: true, status: 'simulated', dryRun: true });
      expect(o.txHash).toBeUndefined();
    }
    expect(vi.mocked(createWalletClient)).not.toHaveBeenCalled();
    expect(vi.mocked(privateKeyToAccount)).not.toHaveBeenCalled();
    expect(S.fakePublicClient.waitForTransactionReceipt).not.toHaveBeenCalled();
    const rows = S.sendsRows();
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.dry_run === 1 && r.status === 'simulated')).toBe(true);
  });

  it('a dry-run simulation that reverts is still only a note, never a send', async () => {
    S.chainState.callError = 'execution reverted';
    const out = await sendTx(S.sellReq(S.TOKEN_A, S.hype(1000)));
    expect(out.status).toBe('simulated');
    expect(out.note).toMatch(/dry-run eth_call failed \(paper wallet\): .*execution reverted/);
    expect(vi.mocked(createWalletClient)).not.toHaveBeenCalled();
  });
});
