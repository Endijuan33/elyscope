/**
 * Phase 1 on-chain safety checks. Every check is a pure function of plain
 * inputs (no I/O) and returns { pass, value, reason }:
 *   pass true  = passed
 *   pass false = failed. With `pending` the failure is one that time can fix
 *                (few holders yet, thin liquidity yet, anti-snipe window,
 *                not sellable yet): the token is skipped and rescanned.
 *   pass null  = unknown. Unknown never counts as a pass.
 * `notRun` marks a check that was deliberately not run in this scan (light
 * scans before the token has enough holders); it never counts as a pass.
 * `quality` (0.5..1, passes only) feeds the score: a bare pass scores half,
 * a comfortable margin scores full.
 */
import { formatEther } from 'viem';
import type { ApiTrade } from '../montra/api.js';
import type { QuoteResult } from '../montra/pool.js';
import { CHECK_WEIGHTS, SCAN_RULES } from './rules.js';

export type CheckName = keyof typeof CHECK_WEIGHTS;

/** Display and evaluation order. */
export const CHECK_ORDER: readonly CheckName[] = [
  'hook',
  'quote',
  'feeTier',
  'holders',
  'top10',
  'creator',
  'bundles',
  'sellTest',
  'tax',
  'liquidity',
  'antiSnipe',
  'entry',
];

export interface CheckResult<V = unknown> {
  pass: boolean | null;
  pending?: boolean;
  notRun?: boolean;
  quality?: number;
  value: V;
  reason: string;
}

export type Checks = Record<CheckName, CheckResult>;

// ---------------------------------------------------------------------------
// Formatting helpers (shared with the CLI and the builder)

const trim = (n: number, digits: number): string => String(Number(n.toFixed(digits)));

/** 31.2 -> "31%", 4.36 -> "4.4%", 0.023 -> "0.02%". */
export function fmtPct(p: number): string {
  const a = Math.abs(p);
  const s = a === 0 ? '0' : a >= 10 ? trim(a, 0) : a >= 1 ? trim(a, 1) : a >= 0.01 ? trim(a, 2) : '<0.01';
  return `${p < 0 ? '-' : ''}${s}%`;
}

/** 159740000000000000n -> "0.16". */
export function fmtHype(wei: bigint): string {
  const n = Number(formatEther(wei));
  if (n === 0) return '0';
  return n >= 1 ? trim(n, 2) : String(Number(n.toPrecision(2)));
}

export const shortAddr = (a: string): string => (a.length > 12 ? `${a.slice(0, 6)}..${a.slice(-4)}` : a);

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Percent of `part` in `whole` with 4 decimals, bigint safe. */
export function pctOf(part: bigint, whole: bigint): number {
  if (whole <= 0n) return 0;
  return Number((part * 1_000_000n) / whole) / 10_000;
}

const unknown = (reason: string): CheckResult<null> => ({ pass: null, value: null, reason });

export const notRun = (reason: string): CheckResult<null> => ({ pass: null, notRun: true, value: null, reason });

// ---------------------------------------------------------------------------
// Pool gates

export function checkHook(hookKnown: boolean | null): CheckResult<boolean | null> {
  if (hookKnown === null) return unknown('pool hook not read');
  return hookKnown
    ? { pass: true, quality: 1, value: true, reason: 'known Montra hook' }
    : { pass: false, value: false, reason: 'pool hook is not a known Montra hook' };
}

export function checkQuote(native: boolean | null, symbol: string | null): CheckResult<{ native: boolean; symbol: string | null } | null> {
  if (native === null) return unknown('quote asset unknown');
  return native
    ? { pass: true, quality: 1, value: { native, symbol }, reason: 'paired with HYPE' }
    : { pass: false, value: { native, symbol }, reason: `quote ${symbol ?? 'asset'}, not HYPE` };
}

export function checkFeeTier(totalFeePips: number | null, maxPips: number = SCAN_RULES.maxFeePips): CheckResult<number | null> {
  if (totalFeePips === null) return unknown('fee tier unknown');
  const pct = fmtPct(totalFeePips / 1e4);
  if (totalFeePips >= maxPips) {
    return { pass: false, value: totalFeePips, reason: `fee tier ${pct} (${fmtPct(maxPips / 1e4)} and above refused)` };
  }
  return { pass: true, quality: clamp(1 - (totalFeePips / maxPips) * 0.5, 0.5, 1), value: totalFeePips, reason: `fee ${pct}` };
}

// ---------------------------------------------------------------------------
// Holders (/api/tokens/{t}/holders)

export function checkHolders(count: number | null, min: number = SCAN_RULES.minHolders): CheckResult<number | null> {
  if (count === null) return unknown('holders unknown');
  const n = `${count} holder${count === 1 ? '' : 's'}`;
  if (count >= min) {
    return { pass: true, quality: 0.5 + 0.5 * clamp((count - min) / 80, 0, 1), value: count, reason: n };
  }
  return { pass: false, pending: true, value: count, reason: `${n} (< ${min})` };
}

export function checkTop10(top10Pct: number | null, max: number = SCAN_RULES.maxTop10Pct): CheckResult<number | null> {
  if (top10Pct === null) return unknown('top10 share unknown');
  if (top10Pct < max) {
    return { pass: true, quality: 0.5 + 0.5 * clamp((max - top10Pct) / max, 0, 1), value: top10Pct, reason: `top10 ${fmtPct(top10Pct)}` };
  }
  return { pass: false, value: top10Pct, reason: `top10 ${fmtPct(top10Pct)} (>= ${max}%)` };
}

export function checkCreator(creatorPct: number | null, max: number = SCAN_RULES.maxCreatorPct): CheckResult<number | null> {
  if (creatorPct === null) return unknown('creator share unknown');
  if (creatorPct < max) {
    return { pass: true, quality: 0.5 + 0.5 * clamp((max - creatorPct) / max, 0, 1), value: creatorPct, reason: `creator ${fmtPct(creatorPct)}` };
  }
  return { pass: false, value: creatorPct, reason: `creator ${fmtPct(creatorPct)} (>= ${max}%)` };
}

// ---------------------------------------------------------------------------
// Bundles: share of supply bought in the launch block and the next 3 blocks

export interface BundleWallet {
  address: string;
  pct: number;
  tokens: string;
}

/** A decided launch-window result. The window is in the past, so it never changes. */
export interface BundleValue {
  decided: true;
  sharePct: number;
  wallets: BundleWallet[];
  buys: number;
  launchBlock: number | null;
  windowEndBlock: number | null;
  basis: 'trades' | 'first_buy';
}

export interface BundleInput {
  /** Newest first, as /trades answers. */
  trades: ApiTrade[] | null;
  /** The page size asked for: a full page may not reach back to the launch. */
  pageLimit: number;
  /** The token's total trade count (API card), when known. */
  totalSwaps: number | null;
  launchBlock: number | null;
  launchTx: string | null;
  supply: bigint | null;
  /** TokenLaunched.firstBuyOut: the creator's first buy inside the launch transaction. */
  firstBuyOut: bigint | null;
  creator: string | null;
  /** Unix seconds. */
  launchedAt: number | null;
  nowSec: number;
  /** A result decided by an earlier scan, reused as is. */
  prior: BundleValue | null;
  maxPct?: number;
  windowBlocks?: number;
  settleSec?: number;
}

function bundleVerdict(v: BundleValue, max: number, note = ''): CheckResult<BundleValue> {
  const n = v.wallets.length;
  const who = v.basis === 'first_buy' ? 'creator first buy' : `${n} wallet${n === 1 ? '' : 's'}`;
  if (v.sharePct >= max) return { pass: false, value: v, reason: `bundles ${fmtPct(v.sharePct)} (${who})${note}` };
  return {
    pass: true,
    quality: 0.5 + 0.5 * clamp((max - v.sharePct) / max, 0, 1),
    value: v,
    reason: v.buys === 0 ? `bundles 0%${note}` : `bundles ${fmtPct(v.sharePct)} (${who})${note}`,
  };
}

/**
 * True when the list provably holds every trade back to the launch: the
 * oldest row is the launch transaction itself (the creator's first buy), or
 * the page came back short of what was asked (nothing older exists) and, when
 * the token's trade count is known, holds at least that many. The count alone
 * proves nothing: the card can lag the trade list, so a full page that merely
 * matches a stale count may stop short of the launch block.
 */
export function tradesReachLaunch(i: {
  trades: readonly ApiTrade[];
  pageLimit: number;
  totalSwaps: number | null;
  launchBlock: number;
  launchTx: string | null;
}): boolean {
  const oldest = i.trades[i.trades.length - 1];
  const reachesLaunch =
    oldest !== undefined &&
    oldest.blockNumber !== null &&
    (oldest.blockNumber < i.launchBlock ||
      (oldest.blockNumber === i.launchBlock && !!i.launchTx && oldest.txHash.toLowerCase() === i.launchTx.toLowerCase()));
  const countComplete = i.trades.length < i.pageLimit && (i.totalSwaps === null || i.trades.length >= i.totalSwaps);
  return reachesLaunch || countComplete;
}

export function checkBundles(i: BundleInput): CheckResult<BundleValue | null> {
  const max = i.maxPct ?? SCAN_RULES.maxBundlePct;
  const windowBlocks = i.windowBlocks ?? SCAN_RULES.bundleWindowBlocks;
  const settleSec = i.settleSec ?? SCAN_RULES.bundleSettleSec;
  if (i.prior) return bundleVerdict(i.prior, max);
  if (i.supply === null || i.supply <= 0n) return unknown('bundles unknown: supply unknown');

  // The creator's first buy alone can decide it, whatever the trade history shows.
  if (i.firstBuyOut !== null && i.firstBuyOut > 0n) {
    const pct = pctOf(i.firstBuyOut, i.supply);
    if (pct >= max) {
      return bundleVerdict(
        {
          decided: true,
          sharePct: pct,
          wallets: [{ address: (i.creator ?? 'creator').toLowerCase(), pct, tokens: i.firstBuyOut.toString() }],
          buys: 1,
          launchBlock: i.launchBlock,
          windowEndBlock: i.launchBlock === null ? null : i.launchBlock + windowBlocks,
          basis: 'first_buy',
        },
        max,
      );
    }
  }

  if (i.launchBlock === null) return unknown('bundles unknown: launch block unknown');
  if (i.trades === null) return unknown('bundles unknown: trades unavailable');
  const end = i.launchBlock + windowBlocks;

  const newest = i.trades[0];
  const settled =
    (newest?.blockNumber != null && newest.blockNumber > end) ||
    (i.launchedAt !== null && i.nowSec - i.launchedAt >= settleSec);
  if (!settled) return unknown('bundles pending: launch window not indexed yet');

  const complete = tradesReachLaunch({ ...i, trades: i.trades, launchBlock: i.launchBlock });
  if (!complete) {
    return unknown(`bundles unknown: the last ${i.trades.length} trades do not reach the launch block`);
  }

  const byTrader = new Map<string, bigint>();
  let buys = 0;
  for (const t of i.trades) {
    if (t.side !== 'buy' || t.blockNumber === null || t.blockNumber < i.launchBlock || t.blockNumber > end) continue;
    let amount: bigint;
    try {
      amount = BigInt(t.tokenAmount ?? '');
    } catch {
      return unknown('bundles unknown: a launch-window trade has no token amount');
    }
    const who = (t.trader ?? 'unknown').toLowerCase();
    byTrader.set(who, (byTrader.get(who) ?? 0n) + amount);
    buys += 1;
  }
  const supply = i.supply;
  const total = [...byTrader.values()].reduce((a, b) => a + b, 0n);
  const wallets = [...byTrader.entries()]
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .map(([address, tokens]) => ({ address, pct: pctOf(tokens, supply), tokens: tokens.toString() }));
  return bundleVerdict(
    { decided: true, sharePct: pctOf(total, supply), wallets, buys, launchBlock: i.launchBlock, windowEndBlock: end, basis: 'trades' },
    max,
  );
}

// ---------------------------------------------------------------------------
// Launch wave: what the bundle window cannot see
//
// The bundle window is the launch block and the 3 after it, 0.4 seconds on
// this chain. Most pools open with an anti-snipe fee of 10 or 30 seconds, so
// coordinated buyers wait for it to end and buy together right after: outside
// the window. The wave is measured over the first minute and recorded with the
// scan. It is a fact, not a check: over 563 replayed passes the size of the
// wave did not separate tokens that held from tokens that fell, so it decides
// nothing until the recorded numbers say otherwise.

export interface WaveValue {
  /** Share of supply bought in the first windowSec seconds, the launch transaction included. */
  boughtPct: number;
  /** Share of supply those same wallets still hold of what they bought then (their later sales taken off). */
  heldPct: number;
  wallets: number;
  /** The most distinct wallets buying in one block of the window. */
  maxWalletsInBlock: number;
  windowSec: number;
}

export interface WaveInput {
  /** Newest first, as /trades answers. */
  trades: readonly ApiTrade[] | null;
  pageLimit: number;
  totalSwaps: number | null;
  launchBlock: number | null;
  launchTx: string | null;
  supply: bigint | null;
  /** Unix seconds. */
  launchedAt: number | null;
  nowSec: number;
  windowSec?: number;
}

/** The launch wave, or null when it cannot be known (window still open, trades missing or not back to the launch). */
export function launchWave(i: WaveInput): WaveValue | null {
  const windowSec = i.windowSec ?? SCAN_RULES.waveWindowSec;
  if (i.trades === null || i.supply === null || i.supply <= 0n || i.launchBlock === null || i.launchedAt === null) return null;
  // The window must be over and indexed before its buys are counted.
  if (i.nowSec - i.launchedAt < windowSec + SCAN_RULES.waveSettleSec) return null;
  if (!tradesReachLaunch({ trades: i.trades, pageLimit: i.pageLimit, totalSwaps: i.totalSwaps, launchBlock: i.launchBlock, launchTx: i.launchTx })) {
    return null;
  }
  const end = i.launchedAt + windowSec;
  const bought = new Map<string, bigint>();
  const soldLater = new Map<string, bigint>();
  const perBlock = new Map<number, Set<string>>();
  // oldest first, so a wallet's sales count only once it is in the wave
  for (let k = i.trades.length - 1; k >= 0; k--) {
    const t = i.trades[k]!;
    if (t.timestamp === null || t.trader === null) return null;
    let amount: bigint;
    try {
      amount = BigInt(t.tokenAmount ?? '');
    } catch {
      return null;
    }
    const who = t.trader.toLowerCase();
    if (t.side === 'buy') {
      if (t.timestamp > end) continue;
      bought.set(who, (bought.get(who) ?? 0n) + amount);
      if (t.blockNumber !== null) {
        const set = perBlock.get(t.blockNumber) ?? new Set<string>();
        set.add(who);
        perBlock.set(t.blockNumber, set);
      }
    } else if (bought.has(who)) {
      soldLater.set(who, (soldLater.get(who) ?? 0n) + amount);
    }
  }
  let total = 0n;
  let held = 0n;
  for (const [who, b] of bought) {
    total += b;
    const s = soldLater.get(who) ?? 0n;
    if (b > s) held += b - s;
  }
  let maxWalletsInBlock = 0;
  for (const set of perBlock.values()) maxWalletsInBlock = Math.max(maxWalletsInBlock, set.size);
  return { boughtPct: pctOf(total, i.supply), heldPct: pctOf(held, i.supply), wallets: bought.size, maxWalletsInBlock, windowSec };
}

// ---------------------------------------------------------------------------
// Sell test and liquidity: a round trip at the intended trade size

export interface RoundTripInput {
  /** risk.maxTradeUsd converted to HYPE, null when no price is known. */
  hypeIn: bigint | null;
  buy: QuoteResult | null;
  sell: QuoteResult | null;
  /** All-in buy fee in pips (buyEffectiveTotalFee). */
  buyFeePips: number | null;
  /** All-in sale fee in pips (effectiveTotalFee). */
  sellFeePips: number | null;
  antiSnipeActive: boolean | null;
}

export interface RoundTripValue {
  hypeIn: string;
  tokens: string;
  hypeBack: string;
  lossPct: number;
  feePct: number;
  extraPct: number;
}

type RoundTrip =
  | { kind: 'ok'; v: RoundTripValue }
  | { kind: 'unknown'; reason: string }
  | { kind: 'not_sellable_yet'; reason: string }
  | { kind: 'reverted'; reason: string };

export function roundTrip(i: RoundTripInput): RoundTrip {
  if (i.antiSnipeActive) return { kind: 'unknown', reason: 'not tested while the anti-snipe window is open' };
  if (i.antiSnipeActive === null) return { kind: 'unknown', reason: 'not tested: pool state unknown' };
  if (i.hypeIn === null || i.hypeIn <= 0n) return { kind: 'unknown', reason: 'trade size unknown (no HYPE/USD price)' };
  if (!i.buy) return { kind: 'unknown', reason: 'buy quote unavailable' };
  if (!i.buy.ok) return { kind: 'unknown', reason: `buy quote failed: ${i.buy.reason}` };
  if (i.buy.amountOut <= 0n) return { kind: 'unknown', reason: 'buy quote returned no tokens' };
  if (!i.sell) return { kind: 'unknown', reason: 'sell quote unavailable' };
  if (!i.sell.ok) {
    return i.sell.notSellableYet
      ? { kind: 'not_sellable_yet', reason: 'not sellable yet (no liquidity below the opening price)' }
      : { kind: 'reverted', reason: `sell of a ${fmtHype(i.hypeIn)} HYPE buy reverts` };
  }
  if (i.buyFeePips === null || i.sellFeePips === null) return { kind: 'unknown', reason: 'pool fees unknown' };
  const hypeBack = i.sell.amountOut;
  const lossPct = Number(((i.hypeIn - hypeBack) * 1_000_000n) / i.hypeIn) / 10_000;
  const feePct = (1 - (1 - i.buyFeePips / 1e6) * (1 - i.sellFeePips / 1e6)) * 100;
  return {
    kind: 'ok',
    v: {
      hypeIn: i.hypeIn.toString(),
      tokens: i.buy.amountOut.toString(),
      hypeBack: hypeBack.toString(),
      lossPct,
      feePct: Number(feePct.toFixed(4)),
      extraPct: Number((lossPct - feePct).toFixed(4)),
    },
  };
}

export function checkSellTest(i: RoundTripInput, farLossPct: number = SCAN_RULES.sellTestFarLossPct): CheckResult<RoundTripValue | null> {
  const rt = roundTrip(i);
  if (rt.kind === 'unknown') return unknown(rt.reason);
  if (rt.kind === 'not_sellable_yet') return { pass: false, pending: true, value: null, reason: rt.reason };
  if (rt.kind === 'reverted') return { pass: false, value: null, reason: rt.reason };
  const v = rt.v;
  if (v.extraPct >= farLossPct) {
    return { pass: false, value: v, reason: `sell test: round trip ${fmtPct(-v.lossPct)} (fees ${fmtPct(v.feePct)})` };
  }
  return { pass: true, quality: 1, value: v, reason: 'sellable' };
}

export function checkLiquidity(i: RoundTripInput, maxImpactPct: number): CheckResult<RoundTripValue | null> {
  const rt = roundTrip(i);
  if (rt.kind === 'unknown') return unknown(rt.reason);
  if (rt.kind !== 'ok') return notRun(`not measured: ${rt.reason}`);
  const v = rt.v;
  const size = i.hypeIn === null ? '?' : fmtHype(i.hypeIn);
  const what = `round trip ${fmtPct(-v.lossPct)} at ${size} HYPE (fees ${fmtPct(v.feePct)})`;
  if (v.extraPct <= maxImpactPct) {
    return { pass: true, quality: 0.5 + 0.5 * clamp((maxImpactPct - v.extraPct) / maxImpactPct, 0, 1), value: v, reason: what };
  }
  return { pass: false, pending: true, value: v, reason: `thin liquidity: ${what}, ${fmtPct(v.extraPct)} beyond fees (> ${maxImpactPct}%)` };
}

// ---------------------------------------------------------------------------
// Tax: Montra tokens have none by design; confirm the token code is the factory's clone

export interface CloneResult {
  ok: boolean;
  reason: string;
  tokenMaster: string | null;
}

export function checkTax(clone: CloneResult | null): CheckResult<CloneResult | null> {
  if (clone === null) return unknown('token code not verified');
  return clone.ok
    ? { pass: true, quality: 1, value: clone, reason: 'no tax (standard Montra token clone)' }
    : { pass: false, value: clone, reason: `token code is not the Montra clone: ${clone.reason}` };
}

// ---------------------------------------------------------------------------
// Anti-snipe window

export function checkAntiSnipe(i: { active: boolean | null; earlyBuyFeeUntil: number | null; nowSec: number }): CheckResult<{
  active: boolean;
  earlyBuyFeeUntil: number | null;
} | null> {
  if (i.active === null) return unknown('anti-snipe state unknown');
  const value = { active: i.active, earlyBuyFeeUntil: i.earlyBuyFeeUntil };
  if (!i.active) return { pass: true, quality: 1, value, reason: 'no anti-snipe premium' };
  const left = i.earlyBuyFeeUntil !== null ? i.earlyBuyFeeUntil - i.nowSec : null;
  const tail = left !== null && left > 0 ? (left >= 120 ? `, ${Math.ceil(left / 60)}m left` : `, ${left}s left`) : '';
  return { pass: false, pending: true, value, reason: `anti-snipe window open${tail}` };
}

// ---------------------------------------------------------------------------
// Entry: how far above its launch price the token already trades
//
// A Montra pool opens with the whole supply in one range that starts at the
// opening price, so the price can never go below it: the opening market cap is
// the floor. A pass already far above that floor has that much room to fall.

export interface EntryInput {
  /** The pool's live price (PoolInfo.sqrtPriceX96), null when not read. */
  sqrtPriceX96: bigint | null;
  /** The quote (HYPE) is currency0 of the pool key. Null when unknown. */
  quoteIsCurrency0: boolean | null;
  /** The opening range of the pool (API detail pool.seed). */
  seedTickLower: number | null;
  seedTickUpper: number | null;
  /** Fallback when the pool was not read: the API price, quote per whole token. */
  apiPrice: number | null;
}

const LN_TICK = Math.log(1.0001);

/**
 * Token price now divided by the opening price, or null when unknown. Both
 * assets have 18 decimals, so the raw pool price is the human one. The
 * opening price is the seed range's edge the pool starts at: tickUpper when
 * the token is currency1 (its price in the quote is 1.0001^-tick), tickLower
 * when it is currency0 (1.0001^tick).
 */
export function launchMultiple(i: EntryInput): number | null {
  if (i.quoteIsCurrency0 === null) return null;
  const edge = i.quoteIsCurrency0 ? i.seedTickUpper : i.seedTickLower;
  if (edge === null || !Number.isInteger(edge)) return null;
  const lnOpen = i.quoteIsCurrency0 ? -edge * LN_TICK : edge * LN_TICK;
  let lnNow: number | null = null;
  if (i.sqrtPriceX96 !== null && i.sqrtPriceX96 > 0n) {
    // pool price = currency1 per currency0 = (sqrtPriceX96 / 2^96)^2
    const lnPool = 2 * (Math.log(Number(i.sqrtPriceX96)) - 96 * Math.LN2);
    lnNow = i.quoteIsCurrency0 ? -lnPool : lnPool;
  } else if (i.apiPrice !== null && Number.isFinite(i.apiPrice) && i.apiPrice > 0) {
    lnNow = Math.log(i.apiPrice);
  }
  if (lnNow === null) return null;
  const m = Math.exp(lnNow - lnOpen);
  return Number.isFinite(m) && m > 0 ? Number(m.toFixed(4)) : null;
}

/** 2.04 -> "2x", 2.46 -> "2.5x", 11.2 -> "11x". */
export function fmtX(m: number): string {
  return `${m >= 10 ? trim(m, 0) : trim(m, 1)}x`;
}

export function checkEntry(multiple: number | null, max: number = SCAN_RULES.maxEntryMultiple): CheckResult<number | null> {
  if (multiple === null) return unknown('market cap vs launch unknown');
  const what = `market cap ${fmtX(multiple)} the launch`;
  if (multiple <= max) {
    return { pass: true, quality: 0.5 + 0.5 * clamp((max - multiple) / Math.max(max - 1, 1e-9), 0, 1), value: multiple, reason: what };
  }
  return { pass: false, pending: true, value: multiple, reason: `${what} (above ${max}x)` };
}

// ---------------------------------------------------------------------------
// All checks for one scan

export interface EvaluateInput {
  /** light: holders below the minimum, only cheap checks run. full: everything. */
  mode: 'full' | 'light';
  nowSec: number;
  hookKnown: boolean | null;
  quoteNative: boolean | null;
  quoteSymbol: string | null;
  totalFeePips: number | null;
  holdersCount: number | null;
  top10Pct: number | null;
  creatorPct: number | null;
  bundles: BundleInput;
  roundTrip: RoundTripInput;
  maxSellImpactPct: number;
  clone: CloneResult | null;
  antiSnipe: { active: boolean | null; earlyBuyFeeUntil: number | null };
  entry: EntryInput;
}

export function evaluate(i: EvaluateInput): Checks {
  const holders = checkHolders(i.holdersCount);
  const base = {
    quote: checkQuote(i.quoteNative, i.quoteSymbol),
    feeTier: checkFeeTier(i.totalFeePips),
    holders,
    bundles: checkBundles(i.bundles),
  };
  if (i.mode === 'light') {
    const wait = notRun(`not checked until ${SCAN_RULES.minHolders} holders`);
    return { ...base, hook: wait, top10: wait, creator: wait, sellTest: wait, tax: wait, liquidity: wait, antiSnipe: wait, entry: wait };
  }
  return {
    ...base,
    hook: checkHook(i.hookKnown),
    top10: checkTop10(i.top10Pct),
    creator: checkCreator(i.creatorPct),
    sellTest: checkSellTest(i.roundTrip),
    tax: checkTax(i.clone),
    liquidity: checkLiquidity(i.roundTrip, i.maxSellImpactPct),
    antiSnipe: checkAntiSnipe({ ...i.antiSnipe, nowSec: i.nowSec }),
    entry: checkEntry(launchMultiple(i.entry)),
  };
}
