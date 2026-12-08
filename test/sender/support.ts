/**
 * Test support shared by test/sender and test/agent: a fake chain (publicClient
 * methods), a fake Montra layer (core + pool) backed by a tiny constant-price
 * market, a fake poster, and journal fixtures. No network, no keys.
 *
 * Do NOT import src/chain.js, src/montra/core.js, src/ledger.js or
 * src/sender.js from here: tests mock those modules and load this file from
 * inside their mock factories.
 */
import { rmSync } from 'node:fs';
import { encodeFunctionData, erc20Abi, parseEther, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, type Hex } from 'viem';
import { vi } from 'vitest';
import { config, type Address } from '../../src/config.js';
import { db, now, useTestDb } from '../../src/db.js';
import { launchRouterAbi } from '../../src/montra/abis/index.js';
import { MONTRA } from '../../src/montra/addresses.js';
import type { PoolKey } from '../../src/montra/core.js';
import type { PoolInfo, QuoteResult } from '../../src/montra/pool.js';
import type { PayloadByKind, PostKind, PublishResult } from '../../src/posting/types.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { riskSchema, setRiskOverrideForTest, type Risk } from '../../src/risk.js';
import type { TxRequest } from '../../src/sender.js';

// ---------------------------------------------------------------------------
// Addresses and clock

export const AGENT = config.wallets.AGENT!;
export const BUYBACK = config.wallets.BUYBACK!;
export const ROUTER = MONTRA.LaunchRouter as Address;
export const HOOK = MONTRA.LaunchHook as Address;
export const TOKEN_A = '0xaaaa00000000000000000000000000000000000a' as Address;
export const TOKEN_B = '0xbbbb00000000000000000000000000000000000b' as Address;
export const TOKEN_C = '0xcccc00000000000000000000000000000000000c' as Address;
export const TOKEN_D = '0xdddd00000000000000000000000000000000000d' as Address;
export const TOKEN_E = '0xeeee00000000000000000000000000000000000e' as Address;
export const ERC20_QUOTE = '0x9999000000000000000000000000000000000099' as Address;

/** Noon UTC (13:00 Tunis): far from the day boundary the daily limits use. */
export const BASE_MS = Date.UTC(2026, 11, 6, 12, 0, 0);

export function useFixedClock(ms: number = BASE_MS): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(ms));
}

export function advanceClock(seconds: number): void {
  vi.setSystemTime(new Date(Date.now() + seconds * 1000));
}

export const HYPE = 10n ** 18n;
export const hype = (n: number): bigint => BigInt(Math.round(n * 1e6)) * 10n ** 12n;

// ---------------------------------------------------------------------------
// Risk: the spec's phase 3a values, independent of config/risk.json

export const SPEC_RISK: Risk = {
  maxTradeUsd: 10,
  maxTradeHype: 1,
  maxOpenPositions: 3,
  maxTradesPerDay: 10,
  dailyLossStopUsd: -10,
  totalDrawdownStopPct: -50,
  gasReserveHype: 0.1,
  slippageBps: 150,
  minOnchainScore: 70,
  buyWithoutGithub: false,
  noGithubSizePct: 50,
  weakBuilderSizePct: 75,
  maxSellImpactPct: 5,
  callMaxAgeSec: 600, buyMaxSignalAgeSec: 300,
  exits: {
    stopLossPct: -35,
    trailingStopPct: 25,
    takeProfit: [{ atMultiple: 2, sellPct: 50 }],
    liquidityBreakPct: 30,
    timeStopHours: 48,
    moonbagPct: 0,
    neverSellAtLoss: false,
    parkAfterHours: null,
  },
  posting: { maxPostsPerHour: 6, minScore: 60 },
  capital: { startingUsd: 100 },
  fees: { schedule: 'every 6h' },
  buyback: { schedule: 'daily 21:00', minBalanceHype: 0.25, maxClipHype: 0.5, maxClipImpactPct: 2 },
  settlement: {
    schedule: 'weekly sun 20:00',
    minProfitUsd: 20,
    buybackPct: 60,
    costsPct: 10,
    staysPct: 30,
    liveApprovalsRequired: 2,
  },
  launch: { maxFirstBuyHype: 0 },
  testTrade: { maxHype: 0.05 },
  timezone: 'Africa/Tunis',
};

export function riskWith(over: Partial<Omit<Risk, 'exits'>> & { exits?: Partial<Risk['exits']> } = {}): Risk {
  return riskSchema.parse({ ...SPEC_RISK, ...over, exits: { ...SPEC_RISK.exits, ...(over.exits ?? {}) } });
}

export function setRisk(over: Parameters<typeof riskWith>[0] = {}): Risk {
  const r = riskWith(over);
  setRiskOverrideForTest(r);
  return r;
}

export const PRICE_USD = 25;

export function setPrice(usd: number | null): void {
  setHypeUsdForTest(usd === null ? null : { usd, source: 'test fixed price', at: Date.now() });
}

/** What the send function allows for a USD cap at a price (its exact formula). */
export const capWei = (usd: number, price: number = PRICE_USD): bigint => parseEther((usd / price).toFixed(18));

// ---------------------------------------------------------------------------
// Market: constant price per token plus the pool fee, no price impact

interface FakePool {
  /** Tokens (base units) per 1 HYPE, times 1e6. */
  rateE6: bigint;
  feePips: bigint;
  /** The quote reverts (a pool or hook refusal): quoteBuy / quoteSell return ok: false. */
  failBuy: string | null;
  failSell: string | null;
  /** Sells above this many tokens revert (the pool cannot absorb them); smaller ones quote. */
  maxSellTokens: bigint | null;
  /** The quote cannot be read at all (RPC failure): quoteBuy / quoteSell THROW. */
  rpcDown: string | null;
  notSellableYet: boolean;
  antiSnipe: boolean;
  hookKnown: boolean;
  totalFeePips: number;
}

/** 1,000,000 tokens per HYPE. */
export const BASE_RATE_E6 = 1_000_000n * 1_000_000n;

export const market = {
  pools: new Map<string, FakePool>(),
  reset(): void {
    this.pools.clear();
  },
  add(token: string, over: Partial<FakePool> = {}): void {
    this.pools.set(token.toLowerCase(), {
      rateE6: BASE_RATE_E6,
      feePips: 20_000n,
      failBuy: null,
      failSell: null,
      maxSellTokens: null,
      rpcDown: null,
      notSellableYet: false,
      antiSnipe: false,
      hookKnown: true,
      totalFeePips: 20_000,
      ...over,
    });
  },
  get(token: string): FakePool {
    const p = this.pools.get(token.toLowerCase());
    if (!p) throw new Error(`no fake pool for ${token}`);
    return p;
  },
  has(token: string): boolean {
    return this.pools.has(token.toLowerCase());
  },
  /** Moves the token price to `m` times the base price. */
  setPriceMultiple(token: string, m: number): void {
    const p = this.get(token);
    p.rateE6 = (BASE_RATE_E6 * 1_000_000n) / BigInt(Math.round(m * 1_000_000));
  },
  quote(token: string, zeroForOne: boolean, amountIn: bigint): bigint {
    const p = this.get(token);
    const keep = 1_000_000n - p.feePips;
    if (zeroForOne) {
      if (p.failBuy) throw new Error(p.failBuy);
      return (((amountIn * p.rateE6) / 1_000_000n) * keep) / 1_000_000n;
    }
    if (p.failSell) throw new Error(p.failSell);
    if (p.maxSellTokens !== null && amountIn > p.maxSellTokens) throw new Error('PartialFillRejected');
    return (((amountIn * 1_000_000n) / p.rateE6) * keep) / 1_000_000n;
  },
};

export function poolKey(token: string, over: Partial<PoolKey> = {}): PoolKey {
  return { currency0: zeroAddress, currency1: token.toLowerCase() as Address, fee: 0x800000, tickSpacing: 200, hooks: HOOK, ...over };
}

export function poolInfo(token: string): PoolInfo {
  const p = market.get(token);
  return {
    token: token.toLowerCase() as Address,
    poolId: `0x${'00'.repeat(32)}` as Hex,
    key: poolKey(token),
    hook: HOOK,
    hookKnown: p.hookKnown,
    quote: zeroAddress,
    quoteIsNative: true,
    quoteIsCurrency0: true,
    totalFeePips: p.totalFeePips,
    effectiveTotalFeePips: p.totalFeePips,
    buyFeePips: p.antiSnipe ? 500_000 : p.totalFeePips,
    buyEffectiveTotalFeePips: p.antiSnipe ? 500_000 : p.totalFeePips,
    antiSnipeActive: p.antiSnipe,
    earlyBuyFeeUntil: p.antiSnipe ? Math.floor(Date.now() / 1000) + 120 : null,
    feeLocked: false,
    stage: 0,
    recipient: zeroAddress,
    sqrtPriceX96: 0n,
    activeLiquidity: 0n,
    graduationProgressBps: 0,
  };
}

// ---------------------------------------------------------------------------
// Fake chain (publicClient) and fake Montra core / pool

export const chainState = {
  gasPrice: 1_000_000_000n,
  gas: 200_000n,
  callError: null as string | null,
  /** Like rpc.montramarkets.xyz: eth_call with a state override is refused with -32602. */
  noStateOverride: false,
  balances: new Map<string, bigint>(),
  /** Account nonces (eth_getTransactionCount): mined ('latest') and with the mempool ('pending'). */
  nonceLatest: 0,
  noncePending: 0,
  reset(): void {
    this.gasPrice = 1_000_000_000n;
    this.gas = 200_000n;
    this.callError = null;
    this.noStateOverride = false;
    this.balances.clear();
    this.nonceLatest = 0;
    this.noncePending = 0;
  },
};

export const fakePublicClient = {
  getGasPrice: vi.fn(async () => chainState.gasPrice),
  estimateGas: vi.fn(async () => chainState.gas),
  call: vi.fn(async (args?: { stateOverride?: unknown }) => {
    if (chainState.noStateOverride && args?.stateOverride) {
      throw new Error('Invalid parameters were provided to the RPC method. (eth_call with state or block overrides is not served)');
    }
    if (chainState.callError) throw new Error(chainState.callError);
    return { data: '0x' as Hex };
  }),
  getBalance: vi.fn(async ({ address }: { address: string }) => chainState.balances.get(address.toLowerCase()) ?? 0n),
  getChainId: vi.fn(async () => 99901),
  readContract: vi.fn(async (): Promise<never> => {
    throw new Error('readContract is not faked in tests');
  }),
  simulateContract: vi.fn(async (): Promise<never> => {
    throw new Error('simulateContract is not faked in tests');
  }),
  waitForTransactionReceipt: vi.fn(async (): Promise<never> => {
    throw new Error('tests never wait for a receipt');
  }),
  getTransactionReceipt: vi.fn(async (_args: { hash: Hex }): Promise<never> => {
    throw new Error('tests never read a receipt');
  }),
  /** Default: the node does not know the transaction (an explicit "not found", not an RPC error). */
  getTransaction: vi.fn(async ({ hash }: { hash: Hex }): Promise<never> => {
    throw new TransactionNotFoundError({ hash });
  }),
  getTransactionCount: vi.fn(async ({ blockTag }: { address: string; blockTag?: string }) =>
    blockTag === 'pending' ? chainState.noncePending : chainState.nonceLatest,
  ),
};

/** The node answers "no receipt for this hash" (not mined), as viem reports it. */
export const receiptNotFound = (hash: Hex): Error => new TransactionReceiptNotFoundError({ hash });

export const fakeCore = {
  montraAddresses: vi.fn(async () => ({
    factory: MONTRA.LaunchFactory as Address,
    router: MONTRA.LaunchRouter as Address,
    lens: MONTRA.LaunchLens as Address,
    poolManager: MONTRA.PoolManager as Address,
    quoteRegistry: zeroAddress,
    universalRouter: zeroAddress,
    permit2: zeroAddress,
    quoter: zeroAddress,
    montra: zeroAddress,
  })),
  isKnownHook: vi.fn(async (h: string) => h.toLowerCase() === HOOK.toLowerCase()),
  knownHooks: vi.fn(async () => new Set([HOOK.toLowerCase()])),
  tokenView: vi.fn(async (token: string) => {
    if (!market.has(token)) throw new Error('tokenView reverted');
    return { key: poolKey(token), config: { quoteIsCurrency0: true } };
  }),
  quoteExactIn: vi.fn(async (key: PoolKey, zeroForOne: boolean, amountIn: bigint) => {
    const down = market.has(key.currency1) ? market.get(key.currency1).rpcDown : null;
    if (down) throw new Error(down);
    return market.quote(key.currency1, zeroForOne, amountIn);
  }),
};

/** Like src/montra/pool.ts: ok: false for a revert (refusal), a throw when the quote cannot be read. */
const quoteResult = (token: string, zeroForOne: boolean, amountIn: bigint): QuoteResult => {
  const p = market.get(token);
  if (p.rpcDown) throw new Error(p.rpcDown);
  try {
    if (!zeroForOne && p.notSellableYet) return { ok: false, reason: 'refused: PartialFillRejected: nothing is sellable yet', notSellableYet: true };
    return { ok: true, amountOut: market.quote(token, zeroForOne, amountIn) };
  } catch (e) {
    return { ok: false, reason: `refused: ${(e as Error).message}`, notSellableYet: false };
  }
};

export function swapCalldata(a: { key: PoolKey; zeroForOne: boolean; amountIn: bigint; minAmountOut: bigint; recipient: Address; deadline: bigint }): Hex {
  return encodeFunctionData({ abi: launchRouterAbi, functionName: 'swapExactIn', args: [a] });
}

export function approveCalldata(spender: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
}

export const fakePool = {
  getPoolInfo: vi.fn(async (token: Address): Promise<PoolInfo | null> => (market.has(token) ? poolInfo(token) : null)),
  quoteBuy: vi.fn(async (info: PoolInfo, hypeIn: bigint): Promise<QuoteResult> => quoteResult(info.token, true, hypeIn)),
  quoteSell: vi.fn(async (info: PoolInfo, tokensIn: bigint): Promise<QuoteResult> => quoteResult(info.token, false, tokensIn)),
  buildBuy: vi.fn((info: PoolInfo, hypeIn: bigint, min: bigint, recipient: Address, deadline: bigint) => ({
    to: ROUTER,
    data: swapCalldata({ key: info.key, zeroForOne: true, amountIn: hypeIn, minAmountOut: min, recipient, deadline }),
    value: hypeIn,
  })),
  buildSell: vi.fn((info: PoolInfo, tokensIn: bigint, min: bigint, recipient: Address, deadline: bigint) => ({
    to: ROUTER,
    data: swapCalldata({ key: info.key, zeroForOne: false, amountIn: tokensIn, minAmountOut: min, recipient, deadline }),
    value: 0n,
  })),
  buildApprove: vi.fn((token: Address, spender: Address, amount: bigint) => ({ to: token, data: approveCalldata(spender, amount), value: 0n })),
  tokenBalance: vi.fn(async (): Promise<bigint> => 0n),
  tokenAllowance: vi.fn(async (): Promise<bigint> => 0n),
  deadlineIn: (seconds: number): bigint => BigInt(Math.floor(Date.now() / 1000) + seconds),
};

// ---------------------------------------------------------------------------
// Fake poster: records a posts row like the real one (one per kind/ref/channel/mode)

export const events: Array<{ type: 'publish' | 'send'; kind?: string; purpose?: string; ref?: string }> = [];

export const posting = {
  refuse: new Map<string, string>(),
  reset(): void {
    this.refuse.clear();
    events.length = 0;
  },
};

export const fakePublish = vi.fn(async <K extends PostKind>(kind: K, ref: string, payload: PayloadByKind[K]): Promise<PublishResult> => {
  events.push({ type: 'publish', kind, ref });
  const why = posting.refuse.get(kind);
  if (why) return { posted: false, postIds: [], reason: why };
  const r = db()
    .prepare(`insert or ignore into posts (kind, ref, channel, dry_run, message_id, body, created_at) values (?, ?, 'console', 1, null, ?, ?)`)
    .run(kind, ref, JSON.stringify(payload), now());
  return r.changes ? { posted: true, postIds: [Number(r.lastInsertRowid)] } : { posted: false, postIds: [], reason: 'duplicate' };
});

// ---------------------------------------------------------------------------
// Journal fixtures

export interface SignalFixture {
  name: string | null;
  symbol: string | null;
  scannedAt: number;
  status: string;
  score: number;
  verdict: string | null;
  builderScore: number | null;
  githubUrl: string | null;
  /** builder_facts JSON; by default a verified real builder (strong repo match, a 3-year-old account) for verdict ok. */
  facts: string | null;
}

/** The real-builder buy gate switched off, to test the older verdict sizes on their own. */
export const RELAXED_BUILDERS = {
  recheckHours: 6,
  quietDays: 14,
  devSellFlagPct: 50,
  devSellRemovePct: 90,
  mcapDropFlagPct: 80,
  mcapDropRemovePct: 95,
  buyMinScore: 0,
  buyRequireStrongMatch: false,
  buyMinAccountAgeDays: 0,
  confirmWindowHours: 6,
  confirmEveryMin: 10,
};

/** builder_facts of a verified real builder: what the real-builder buy gate reads (evidence). */
export const REAL_BUILDER_FACTS = JSON.stringify({
  evidence: {
    strongMatch: true,
    strongWhy: ['the repo names the token address'],
    ownerLogin: 'example',
    ownerType: 'user',
    ownerCreatedAt: '2023-01-01T00:00:00Z',
    fork: false,
    forkOk: true,
  },
});

export function insertSignal(token: string, over: Partial<SignalFixture> = {}): void {
  const t = now();
  const s: SignalFixture = {
    name: 'Test Token',
    symbol: 'TST',
    scannedAt: t,
    status: 'pass',
    score: 82,
    verdict: 'ok',
    builderScore: 72,
    githubUrl: 'https://github.com/example/project',
    facts: over.verdict === undefined || over.verdict === 'ok' ? REAL_BUILDER_FACTS : null,
    ...over,
  };
  db()
    .prepare(
      `insert into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json,
         github_url, builder_score, builder_verdict, builder_reasons, builder_facts, builder_checked_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?, ?, ?, ?, ?, ?)
       on conflict(token) do update set scanned_at = excluded.scanned_at, onchain_status = excluded.onchain_status,
         onchain_score = excluded.onchain_score, builder_verdict = excluded.builder_verdict, builder_score = excluded.builder_score,
         builder_facts = excluded.builder_facts, builder_checked_at = excluded.builder_checked_at, updated_at = excluded.updated_at`,
    )
    .run(
      token.toLowerCase(),
      s.name,
      s.symbol,
      s.scannedAt,
      s.status,
      s.score,
      JSON.stringify(s.status === 'pass' ? ['34 holders', 'top10 31%'] : ['bundles 41%']),
      s.githubUrl,
      s.verdict === null ? null : s.builderScore,
      s.verdict,
      s.verdict === null ? null : JSON.stringify(['4 contributors', 'commits over 3 months']),
      s.verdict === null ? null : s.facts,
      s.verdict === null ? null : t,
      t,
    );
}

export function insertCallPost(token: string, createdAt: number = now(), dryRun = 1): number {
  const r = db()
    .prepare(`insert into posts (kind, ref, channel, dry_run, message_id, body, created_at) values ('call', ?, 'console', ?, null, '{}', ?)`)
    .run(token.toLowerCase(), dryRun, createdAt);
  return Number(r.lastInsertRowid);
}

export function insertCapital(wei: bigint, dryRun = 1, type = 'start'): void {
  db()
    .prepare(`insert into capital_events (at, type, amount_wei, usd_per_hype, tx_hash, note, dry_run) values (?, ?, ?, ?, null, 'test', ?)`)
    .run(now(), type, wei.toString(), PRICE_USD, dryRun);
}

export function insertTradeRow(t: {
  token: string;
  side: 'buy' | 'sell';
  amountIn: bigint;
  amountOut: bigint | null;
  positionId?: number | null;
  at?: number;
  status?: string;
  dryRun?: number;
  usd?: number | null;
}): number {
  const r = db()
    .prepare(
      `insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, quoted_out, min_out, usd_per_hype, usd_source, tx_hash, status, reason)
       values (?, ?, ?, ?, ?, ?, ?, null, null, ?, 'test fixed price', null, ?, null)`,
    )
    .run(
      t.positionId ?? null,
      t.token.toLowerCase(),
      t.side,
      t.at ?? now(),
      t.dryRun ?? 1,
      t.amountIn.toString(),
      t.amountOut === null ? null : t.amountOut.toString(),
      t.usd === undefined ? PRICE_USD : t.usd,
      t.status ?? 'simulated',
    );
  return Number(r.lastInsertRowid);
}

export function insertPosition(p: {
  token: string;
  costWei: bigint;
  tokens: bigint;
  status?: 'open' | 'parked' | 'closed';
  proceedsWei?: bigint;
  openedAt?: number;
  closedAt?: number | null;
  dryRun?: number;
  verdict?: string;
}): number {
  const t = now();
  const r = db()
    .prepare(
      `insert into positions (token, opened_at, closed_at, status, dry_run, cost_wei, tokens_bought, tokens_left, proceeds_wei, peak_value_wei, tp_done, exit_reason, builder_verdict, call_post_id)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, '[]', ?, ?, null)`,
    )
    .run(
      p.token.toLowerCase(),
      p.openedAt ?? t,
      p.status === 'closed' ? (p.closedAt ?? t) : null,
      p.status ?? 'open',
      p.dryRun ?? 1,
      p.costWei.toString(),
      p.tokens.toString(),
      p.status === 'closed' ? '0' : p.tokens.toString(),
      (p.proceedsWei ?? 0n).toString(),
      p.status === 'closed' ? 'test' : null,
      p.verdict ?? 'ok',
    );
  return Number(r.lastInsertRowid);
}

export function insertSendRow(s: { purpose: string; status: string; at?: number; dryRun?: number; ref?: string }): void {
  db()
    .prepare(
      `insert into sends (at, role, purpose, to_addr, value_wei, value_usd, usd_source, dry_run, status, reason, tx_hash, gas_used, ref)
       values (?, 'AGENT', ?, ?, '0', null, null, ?, ?, null, null, null, ?)`,
    )
    .run(s.at ?? now(), s.purpose, ROUTER.toLowerCase(), s.dryRun ?? 1, s.status, s.ref ?? null);
}

// ---------------------------------------------------------------------------
// Requests for the send function

export function buyReq(
  token: string,
  hypeIn: bigint,
  opts: { min?: bigint; recipient?: Address; deadlineIn?: number; key?: Partial<PoolKey>; to?: Address; value?: bigint; zeroForOne?: boolean } = {},
): TxRequest {
  const key = poolKey(token, opts.key);
  const min = opts.min ?? (market.quote(token, true, hypeIn) * 9_850n) / 10_000n;
  return {
    role: 'AGENT',
    purpose: 'trade_buy',
    to: opts.to ?? ROUTER,
    data: swapCalldata({
      key,
      zeroForOne: opts.zeroForOne ?? true,
      amountIn: hypeIn,
      minAmountOut: min,
      recipient: opts.recipient ?? AGENT,
      deadline: BigInt(Math.floor(Date.now() / 1000) + (opts.deadlineIn ?? 300)),
    }),
    value: opts.value ?? hypeIn,
    ref: token.toLowerCase(),
  };
}

export function sellReq(token: string, tokensIn: bigint, opts: { min?: bigint; recipient?: Address } = {}): TxRequest {
  const quoted = market.quote(token, false, tokensIn);
  return {
    role: 'AGENT',
    purpose: 'trade_sell',
    to: ROUTER,
    data: swapCalldata({
      key: poolKey(token),
      zeroForOne: false,
      amountIn: tokensIn,
      minAmountOut: opts.min ?? (quoted * 9_850n) / 10_000n,
      recipient: opts.recipient ?? AGENT,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 300),
    }),
    value: 0n,
    ref: token.toLowerCase(),
  };
}

export function approveReq(token: string, spender: Address = ROUTER): TxRequest {
  return { role: 'AGENT', purpose: 'approve', to: token as Address, data: approveCalldata(spender, 10n ** 30n), value: 0n, ref: token.toLowerCase() };
}

export function selfTestReq(): TxRequest {
  return { role: 'AGENT', purpose: 'self_test', to: AGENT, data: '0x', value: 0n };
}

// ---------------------------------------------------------------------------
// One call to start every test from a clean world

export function resetWorld(opts: { risk?: Parameters<typeof riskWith>[0]; price?: number | null } = {}): Risk {
  useTestDb();
  market.reset();
  chainState.reset();
  posting.reset();
  rmSync(config.killFile, { force: true });
  setPrice(opts.price === undefined ? PRICE_USD : opts.price);
  return setRisk(opts.risk);
}

/** Drops the JSON log lines of src/log.ts from test output (set TEST_LOGS=1 to see them). */
export function quietLogs(): void {
  if (process.env.TEST_LOGS === '1') return;
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream) as (...a: unknown[]) => boolean;
    vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) =>
      typeof chunk === 'string' && chunk.startsWith('{"t":') ? true : original(chunk, ...rest)) as typeof stream.write);
  }
}

export function cleanupWorld(): void {
  rmSync(config.killFile, { force: true });
  setRiskOverrideForTest(null);
  setHypeUsdForTest(undefined);
  vi.useRealTimers();
}

export function sendsRows(): Array<{ purpose: string; status: string; reason: string | null; dry_run: number; value_wei: string; usd_source: string | null }> {
  return db().prepare('select purpose, status, reason, dry_run, value_wei, usd_source from sends order by id').all() as never;
}
