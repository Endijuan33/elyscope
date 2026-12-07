/**
 * scripts/liquidate-old.ts with the chain and Montra mocked (test/sender/support.ts):
 * the dry-run table sends nothing; --confirm needs --to typed as the new
 * AGENT_ADDRESS; then every held token is approved and sold by AGENT_OLD
 * ('liquidate', even at a loss), refused tokens are skipped and reported, and
 * the HYPE minus gas (and a reserve when a token stays unsold) is swept to AGENT.
 * Tests run in DRY_RUN: every send ends as 'simulated', nothing leaves the machine.
 */
import { writeFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config, type Address } from '../../src/config.js';
import { db } from '../../src/db.js';
import { main, parseArgs, sweepAmount, UsageError } from '../../scripts/liquidate-old.js';
import * as S from '../sender/support.js';

vi.hoisted(() => {
  process.env.AGENT_OLD_ADDRESS = '0x5555555555555555555555555555555555555555';
});
vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const { fakePublicClient } = await import('../sender/support.js');
  return { ...actual, publicClient: fakePublicClient };
});
vi.mock('../../src/montra/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/core.js')>();
  const { fakeCore } = await import('../sender/support.js');
  return { ...actual, ...fakeCore };
});
vi.mock('../../src/montra/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/pool.js')>();
  const { fakePool } = await import('../sender/support.js');
  return { ...actual, ...fakePool };
});
const api = vi.hoisted(() => ({ getWalletTrades: vi.fn() }));
vi.mock('../../src/montra/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/api.js')>();
  return { ...actual, getWalletTrades: api.getWalletTrades };
});

const OLD = '0x5555555555555555555555555555555555555555' as Address;
const AGENT = S.AGENT;
const { TOKEN_A: A, TOKEN_B: B, TOKEN_C: C, TOKEN_D: D } = S;

const balances = new Map<string, bigint>();
let lines: string[];
const run = async (...argv: string[]): Promise<number> => main(argv, (l) => lines.push(l));
const sends = () =>
  db().prepare('select role, purpose, status, to_addr, value_wei, ref, reason from sends order by id').all() as Array<{
    role: string;
    purpose: string;
    status: string;
    to_addr: string;
    value_wei: string;
    ref: string | null;
    reason: string | null;
  }>;

beforeAll(() => S.quietLogs());
beforeEach(() => {
  vi.clearAllMocks();
  S.useFixedClock();
  S.resetWorld({ risk: { exits: { neverSellAtLoss: true } } });
  lines = [];
  balances.clear();
  // A: an old live position, bought far above today's price (a loss); B: traded, sold out;
  // C: only the Montra API knows it; D: the pool refuses every sale.
  for (const t of [A, B, C, D]) S.market.add(t);
  S.market.setPriceMultiple(A, 0.25);
  S.market.get(D).failSell = 'PartialFillRejected';
  S.insertSignal(A, { symbol: 'AAA' });
  S.insertPosition({ token: A, costWei: S.hype(5), tokens: S.hype(1000), dryRun: 0 });
  S.insertPosition({ token: D, costWei: S.hype(0.1), tokens: S.hype(300), dryRun: 0 });
  S.insertTradeRow({ token: B, side: 'buy', amountIn: S.hype(0.1), amountOut: S.hype(100), dryRun: 0 });
  api.getWalletTrades.mockResolvedValue([{ token: C, side: 'buy' }]);
  balances.set(A.toLowerCase(), S.hype(1000));
  balances.set(C.toLowerCase(), S.hype(500));
  balances.set(D.toLowerCase(), S.hype(300));
  (S.fakePool.tokenBalance as unknown as ReturnType<typeof vi.fn<(token: Address) => Promise<bigint>>>).mockImplementation(
    async (token: Address) => balances.get(token.toLowerCase()) ?? 0n,
  );
  S.fakePool.tokenAllowance.mockResolvedValue(0n);
  S.chainState.balances.set(OLD.toLowerCase(), S.hype(1));
});
afterEach(() => S.cleanupWorld());

describe('arguments', () => {
  it('parses --confirm, --to and --no-api; --to needs --confirm; unknown flags are refused', () => {
    expect(parseArgs([])).toEqual({ confirm: false, to: null, api: true });
    expect(parseArgs(['--confirm', '--to', AGENT, '--no-api'])).toEqual({ confirm: true, to: AGENT, api: false });
    expect(() => parseArgs(['--to', AGENT])).toThrow(UsageError);
    expect(() => parseArgs(['--confirm', '--to'])).toThrow(/needs an address/);
    expect(() => parseArgs(['--yes'])).toThrow(/unknown argument/);
  });
});

describe('dry run (default): a table, nothing sent', () => {
  it('lists every held token from the database and the Montra API with balance and sell quote, and sends nothing', async () => {
    expect(await run()).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain(`AGENT_OLD ${OLD} -> new AGENT ${AGENT}`);
    expect(text).toContain('4 tokens checked, 3 held:');
    expect(text).toMatch(/token\s+symbol\s+balance\s+sell quote HYPE\s+min out HYPE\s+note/);
    expect(text).toMatch(new RegExp(`${A.toLowerCase()}\\s+AAA\\s+1,000\\s+0\\.000245\\s+0\\.000241325\\s+sells in full`));
    expect(text).toContain(C.toLowerCase());
    expect(text).toMatch(new RegExp(`${D.toLowerCase()}.*the pool refuses even 1/16 of the balance`));
    expect(text).not.toContain(B.toLowerCase()); // balance 0: not held
    expect(text).toContain('HYPE balance: 1 HYPE');
    expect(text).toMatch(/total sell quote: .* HYPE for 2 of 3 tokens/);
    expect(text).toContain('and a 0.1 HYPE reserve (a token stays unsold)');
    expect(text).toContain(`DRY RUN: nothing was sent. To liquidate: pnpm liquidate-old --confirm --to ${AGENT}`);
    expect(sends()).toEqual([]);
  });

  it('works without the Montra API (--no-api, or when it fails) from the database alone', async () => {
    expect(await run('--no-api')).toBe(0);
    expect(api.getWalletTrades).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toContain(C.toLowerCase());
    lines = [];
    api.getWalletTrades.mockRejectedValueOnce(new Error('HTTP 502'));
    expect(await run()).toBe(0);
    expect(lines.join('\n')).toContain('note: Montra API: wallet trades not readable (HTTP 502), database tokens only');
  });
});

describe('--confirm needs --to typed as the new AGENT_ADDRESS', () => {
  it('refuses without --to, with another address, and with a malformed one; nothing is sent', async () => {
    for (const argv of [['--confirm'], ['--confirm', '--to', S.BUYBACK], ['--confirm', '--to', OLD], ['--confirm', '--to', '0x1234']]) {
      lines = [];
      expect(await run(...argv), argv.join(' ')).toBe(2);
      expect(lines.join('\n')).toContain('--to must be the configured new AGENT_ADDRESS');
    }
    expect(sends()).toEqual([]);
  });

  it('refuses under KILL', async () => {
    writeFileSync(config.killFile, 'test');
    expect(await run('--confirm', '--to', AGENT)).toBe(2);
    expect(lines.join('\n')).toContain('KILL file present');
    expect(sends()).toEqual([]);
  });
});

describe('--confirm --to <AGENT>: sells everything, then sweeps', () => {
  it('approves and sells each sellable token from AGENT_OLD (at a loss too), skips the refused one, then sweeps minus gas and the reserve', async () => {
    expect(await run('--confirm', '--to', AGENT.toLowerCase())).toBe(1); // 1: a token stayed unsold
    const rows = sends();
    expect(rows.map((r) => [r.role, r.purpose, r.status, r.ref])).toEqual([
      ['AGENT_OLD', 'approve', 'simulated', A.toLowerCase()],
      ['AGENT_OLD', 'liquidate', 'simulated', A.toLowerCase()],
      ['AGENT_OLD', 'approve', 'simulated', C.toLowerCase()],
      ['AGENT_OLD', 'liquidate', 'simulated', C.toLowerCase()],
      ['AGENT_OLD', 'sweep', 'simulated', null],
    ]);
    const sweep = rows.at(-1)!;
    expect(sweep.to_addr).toBe(AGENT.toLowerCase());
    const gas = S.chainState.gas * S.chainState.gasPrice;
    expect(BigInt(sweep.value_wei)).toBe(S.hype(1) - 3n * gas - S.hype(0.1));
    const text = lines.join('\n');
    expect(text).toContain('DRY_RUN is on: every send below is only simulated');
    expect(text).toMatch(/AAA simulated: sold 1,000 tokens for 0.000245 HYPE/);
    expect(text).toMatch(new RegExp(`${D.toLowerCase()} skipped: the pool refuses`));
    expect(text).toContain('(kept 0.1 HYPE in AGENT_OLD for the unsold tokens)');
  });

  it('with every token sold, the sweep keeps only gas headroom and the run succeeds', async () => {
    balances.delete(D.toLowerCase());
    expect(await run('--confirm', '--to', AGENT)).toBe(0);
    const sweep = sends().at(-1)!;
    expect(sweep.purpose).toBe('sweep');
    expect(BigInt(sweep.value_wei)).toBe(S.hype(1) - 3n * S.chainState.gas * S.chainState.gasPrice);
  });

  it('no approval when the allowance already covers the sale', async () => {
    S.fakePool.tokenAllowance.mockResolvedValue(10n ** 30n);
    balances.delete(D.toLowerCase());
    await run('--confirm', '--to', AGENT);
    expect(sends().map((r) => r.purpose)).toEqual(['liquidate', 'liquidate', 'sweep']);
  });

  it('a pool that takes only part of the balance: that part is sold, the reserve stays', async () => {
    balances.delete(D.toLowerCase());
    S.market.get(C).maxSellTokens = S.hype(200);
    expect(await run('--confirm', '--to', AGENT)).toBe(1);
    expect(lines.join('\n')).toMatch(/the pool takes only 125 now: that part sells/);
    expect(BigInt(sends().at(-1)!.value_wei)).toBe(S.hype(1) - 3n * S.chainState.gas * S.chainState.gasPrice - S.hype(0.1));
  });

  it('nothing to sweep when the balance does not cover gas and the reserve', async () => {
    S.chainState.balances.set(OLD.toLowerCase(), S.hype(0.05));
    await run('--confirm', '--to', AGENT);
    expect(sends().some((r) => r.purpose === 'sweep')).toBe(false);
    expect(lines.join('\n')).toMatch(/sweep: nothing to move/);
  });
});

describe('sweepAmount', () => {
  it('balance minus 3x the gas and the reserve; null when nothing is left', () => {
    expect(sweepAmount(1000n, 10n, 2n, 100n)).toBe(840n);
    expect(sweepAmount(160n, 10n, 2n, 100n)).toBeNull();
  });
});
