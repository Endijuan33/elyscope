/**
 * Scans one token: gathers the inputs (Montra API, pool reads, quotes),
 * runs the pure checks, stores the signals row and a scan_runs row, and runs
 * the builder check only after an on-chain PASS. Read-only: no transaction,
 * no post. Every input that cannot be read stays null (unknown), which can
 * never produce a pass.
 *
 * Light vs full: a token below the holder minimum gets a light scan (API card,
 * fee tier, quote, holder count and the launch-window bundles, all cheap); the
 * pool reads, quotes and the clone check run once it has the holders. A
 * hard failure found by a light scan (bundles, fee tier, quote) still refuses.
 */
import { parseEther } from 'viem';
import { publicClient } from '../chain.js';
import type { Address } from '../config.js';
import { now } from '../db.js';
import { errMsg, logger } from '../log.js';
import * as api from '../montra/api.js';
import * as events from '../montra/events.js';
import * as pool from '../montra/pool.js';
import { hypeUsd, type UsdPrice } from '../price.js';
import { loadRisk, type Risk } from '../risk.js';
import { runBuilderCheck, type BuilderOutcome } from '../builder/index.js';
import { marketCapFromPool } from '../posting/signal-view.js';
import { CHECK_ORDER, evaluate, launchWave, notRun, type CheckResult, type Checks, type WaveValue } from './checks.js';
import { SCAN_RULES } from './rules.js';
import { aggregate, summaryLine, type ScanStatus } from './score.js';
import {
  getLaunch,
  getSignal,
  priorBundles,
  saveScan,
  setLaunchedAt,
  setLaunchHook,
  upsertApiLaunch,
  upsertChainLaunch,
  type LaunchRow,
  type SignalRow,
} from './store.js';

const log = logger('scan');

export interface ScanContext {
  /** API cards from this loop's /api/tokens?sort=new, keyed by lowercase address. */
  cards?: ReadonlyMap<string, api.ApiToken>;
  nowSec?: number;
  /** Run the builder check after a pass (default true). */
  builder?: boolean;
  /**
   * A fresh on-chain re-check of a stored pass (the late confirmation,
   * src/builder/confirm.ts): the stored status is not final for it, it is always
   * a full scan (pool facts, entry line, liquidity, sell test read again), and it
   * stores nothing and runs no builder check: the caller decides what to keep.
   */
  fresh?: boolean;
}

export interface ScanOutcome {
  token: string;
  name: string | null;
  symbol: string | null;
  status: ScanStatus;
  score: number;
  reasons: string[];
  summary: string;
  mode: 'full' | 'light' | 'final' | 'too_old';
  checks: Checks | null;
  /** True when the status or the reasons differ from the previous scan (or it is the first). */
  changed: boolean;
  /** The stored status before this scan, null on the first scan. */
  previousStatus: ScanStatus | null;
  builder: BuilderOutcome | null;
  /** What the scan read (stored as raw_json); null for a final or too-old outcome. */
  raw?: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// helpers

const recentWarnings = new Map<string, number>();

/** Calls fn; on error logs once a minute per (what, message) and returns null: unknown, never a guess. */
async function safe<T>(what: string, token: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    const msg = errMsg(e);
    const key = `${what}:${msg}`;
    const t = Date.now();
    if ((recentWarnings.get(key) ?? 0) < t - 60_000) {
      recentWarnings.set(key, t);
      log.warn(`${what} failed`, { token, error: msg });
    }
    return null;
  }
}

function rawPath(raw: unknown, path: readonly string[]): unknown {
  let cur: unknown = raw;
  for (const k of path) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** Fields only the token detail's raw JSON carries (launch block and tx, first buy, config row). */
export function rawLaunchFacts(card: api.ApiToken | null): {
  launchBlock: number | null;
  launchTx: string | null;
  firstBuyOut: bigint | null;
  configId: number | null;
} {
  const raw = card?.raw;
  const int = (p: string[]): number | null => {
    const v = rawPath(raw, p);
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
  };
  const tx = rawPath(raw, ['launchTx']);
  const fb = rawPath(raw, ['firstBuy', 'out']);
  return {
    launchBlock: int(['launchBlock']),
    launchTx: typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx) ? tx.toLowerCase() : null,
    firstBuyOut: typeof fb === 'string' && /^\d+$/.test(fb) ? BigInt(fb) : null,
    configId: int(['config', 'id']),
  };
}

/**
 * Entry facts from the token detail's raw JSON: the pool's opening range
 * (pool.seed), which side the quote is on, and the API price (quote per whole
 * token), the fallback when the pool was not read. Null when missing.
 */
export function rawEntryFacts(card: api.ApiToken | null): {
  seedTickLower: number | null;
  seedTickUpper: number | null;
  quoteIsCurrency0: boolean | null;
  apiPrice: number | null;
} {
  const raw = card?.raw;
  const tick = (p: string[]): number | null => {
    const v = rawPath(raw, p);
    return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
  };
  const q0 = rawPath(raw, ['pool', 'quoteIsCurrency0']);
  const price = rawPath(raw, ['price']);
  const n = typeof price === 'string' && /^\d+(\.\d+)?$/.test(price) ? Number(price) : typeof price === 'number' ? price : null;
  return {
    seedTickLower: tick(['pool', 'seed', 'tickLower']),
    seedTickUpper: tick(['pool', 'seed', 'tickUpper']),
    quoteIsCurrency0: typeof q0 === 'boolean' ? q0 : null,
    apiPrice: n !== null && Number.isFinite(n) && n > 0 ? n : null,
  };
}

const big = (v: string | null | undefined): bigint | null => {
  if (v === null || v === undefined || !/^\d+$/.test(v)) return null;
  return BigInt(v);
};

const blockTimes = new Map<number, number>();
async function blockTime(block: number): Promise<number | null> {
  const hit = blockTimes.get(block);
  if (hit !== undefined) return hit;
  try {
    const b = await publicClient.getBlock({ blockNumber: BigInt(block) });
    const t = Number(b.timestamp);
    if (blockTimes.size > 5000) blockTimes.clear();
    blockTimes.set(block, t);
    return t;
  } catch {
    return null;
  }
}

/** The launch wave an earlier scan recorded (the first minute never changes), and whether one was already tried. */
function priorWaveOf(prev: SignalRow | undefined): { wave: WaveValue | null; tried: boolean } {
  if (!prev) return { wave: null, tried: false };
  try {
    const raw = JSON.parse(prev.raw_json) as { wave?: WaveValue | null; waveTried?: boolean };
    const w = raw.wave;
    const ok = !!w && typeof w.boughtPct === 'number' && typeof w.heldPct === 'number' && typeof w.wallets === 'number';
    return { wave: ok ? (w as WaveValue) : null, tried: ok || raw.waveTried === true };
  } catch {
    return { wave: null, tried: false };
  }
}

function previousSummary(prev: SignalRow | undefined): string | null {
  if (!prev) return null;
  try {
    return summaryLine(prev.onchain_status, JSON.parse(prev.onchain_reasons) as string[]);
  } catch {
    return null;
  }
}

function finalOutcome(prev: SignalRow): ScanOutcome {
  let reasons: string[] = [];
  try {
    reasons = JSON.parse(prev.onchain_reasons) as string[];
  } catch {
    reasons = [];
  }
  return {
    token: prev.token,
    name: prev.name,
    symbol: prev.symbol,
    status: prev.onchain_status,
    score: prev.onchain_score,
    reasons,
    summary: summaryLine(prev.onchain_status, reasons),
    mode: 'final',
    checks: null,
    changed: false,
    previousStatus: prev.onchain_status,
    builder: null,
  };
}

/** For an API-only token: read its TokenLaunched event from the launch block the API names. */
async function confirmOnChain(token: string, launchBlock: number): Promise<LaunchRow | undefined> {
  const evs = await safe('launch event lookup', token, () => events.fetchLaunchEvents(BigInt(launchBlock), BigInt(launchBlock)));
  const ev = evs?.find((e) => e.token.toLowerCase() === token);
  if (!ev) return undefined;
  upsertChainLaunch(ev);
  return getLaunch(token);
}

// ---------------------------------------------------------------------------
// the scan

export async function scanToken(tokenIn: Address | string, ctx: ScanContext = {}): Promise<ScanOutcome> {
  const token = tokenIn.toLowerCase();
  const t = ctx.nowSec ?? now();
  const prev = getSignal(token);
  if (prev && prev.onchain_status !== 'skip' && !ctx.fresh) return finalOutcome(prev);

  let launch = getLaunch(token);

  // API card: the list card when it is enough, the detail otherwise (links, launch block, config row).
  const listCard = ctx.cards?.get(token) ?? null;
  const wantsFull = (listCard?.holders ?? 0) >= SCAN_RULES.minHolders;
  const needDetail = !listCard || wantsFull || !launch || launch.block_number === null;
  const detail = needDetail ? await safe('getToken', token, () => api.getToken(token as Address)) : null;
  const card = detail ?? listCard;
  if (card) {
    const r = upsertApiLaunch(card, t);
    if (r.mismatches.length) log.warn('chain and API disagree', { token, fields: r.mismatches });
    launch = getLaunch(token);
  }

  const rawFacts = rawLaunchFacts(card);
  const entryFacts = rawEntryFacts(card);
  if (launch && launch.block_number === null && rawFacts.launchBlock !== null) {
    launch = (await confirmOnChain(token, rawFacts.launchBlock)) ?? launch;
  }
  if (launch && launch.launched_at === null && launch.block_number !== null) {
    const bt = await blockTime(launch.block_number);
    if (bt !== null) {
      setLaunchedAt(token, bt);
      launch = getLaunch(token);
    }
  }

  const launchedAt = launch?.launched_at ?? card?.launchedAt ?? null;
  const refTime = launchedAt ?? launch?.first_seen_at ?? t;
  const ageSec = t - refTime;
  const windowOpen = ageSec < SCAN_RULES.rescanWindowSec;
  const name = card?.name ?? prev?.name ?? null;
  const symbol = card?.symbol ?? prev?.symbol ?? null;

  if (!prev && !ctx.fresh && launchedAt !== null && ageSec > SCAN_RULES.maxScanAgeSec) {
    const reasons = [`not scanned: launched ${Math.round(ageSec / 3600)}h before it was seen`];
    const none = notRun(reasons[0]!);
    const checks = Object.fromEntries(CHECK_ORDER.map((n) => [n, none])) as Checks;
    saveScan({ token, name, symbol, at: t, status: 'skip', score: 0, reasons, checks, raw: { mode: 'too_old', launchedAt, ageSec } });
    return { token, name, symbol, status: 'skip', score: 0, reasons, summary: summaryLine('skip', reasons), mode: 'too_old', checks, changed: true, previousStatus: null, builder: null };
  }

  const holdersFromCard = card?.holders ?? null;
  const mode: 'full' | 'light' = ctx.fresh || (holdersFromCard !== null && holdersFromCard >= SCAN_RULES.minHolders) ? 'full' : 'light';

  // Launch-window bundles: decided once, then reused (the window never changes).
  // Ask for every trade back to the launch: the count plus a margin, capped.
  const prior = priorBundles(prev);
  const tradesLimit = Math.min(
    mode === 'full' ? SCAN_RULES.tradesMaxLimitFull : SCAN_RULES.tradesMaxLimitLight,
    Math.max(SCAN_RULES.tradesMinLimit, (card?.swaps ?? 0) + SCAN_RULES.tradesMargin),
  );
  // The launch wave is read once, by a full scan after the first minute. It costs one more trades
  // read only when the bundles were decided before that minute was over; it is never tried twice.
  const { wave: priorWave, tried: waveTried } = priorWaveOf(prev);
  const waveReady = launchedAt !== null && t - launchedAt >= SCAN_RULES.waveWindowSec + SCAN_RULES.waveSettleSec;
  const wantTrades = !prior || (mode === 'full' && waveReady && !waveTried);
  const trades = wantTrades ? await safe('getTrades', token, () => api.getTrades(token as Address, { limit: tradesLimit })) : null;

  let risk: Risk | null = null;
  try {
    risk = loadRisk();
  } catch (e) {
    log.warn('risk config unreadable: round trip not tested', { error: errMsg(e) });
  }

  let holders: api.ApiHolders | null = null;
  let info: pool.PoolInfo | null = null;
  let liquidity: api.ApiLiquidity | null = null;
  let price: UsdPrice | null = null;
  let hypeIn: bigint | null = null;
  let buy: pool.QuoteResult | null = null;
  let sell: pool.QuoteResult | null = null;
  let clone: { ok: boolean; reason: string; tokenMaster: Address | null } | null = null;
  const configId = launch?.config_id ?? rawFacts.configId;

  if (mode === 'full') {
    [holders, info, liquidity] = await Promise.all([
      safe('getHolders', token, () => api.getHolders(token as Address)),
      safe('getPoolInfo', token, () => pool.getPoolInfo(token as Address)),
      safe('getLiquidity', token, () => api.getLiquidity(token as Address)),
    ]);
    if (info) setLaunchHook(token, info.hook, info.hookKnown);
    price = await safe('hypeUsd', token, () => hypeUsd());
    if (price && risk) hypeIn = parseEther((risk.maxTradeUsd / price.usd).toFixed(18));
    if (info && hypeIn !== null && !info.antiSnipeActive) {
      const pinfo = info;
      const size = hypeIn;
      buy = await safe('quoteBuy', token, () => pool.quoteBuy(pinfo, size));
      if (buy?.ok) {
        const tokens = buy.amountOut;
        sell = await safe('quoteSell', token, () => pool.quoteSell(pinfo, tokens));
      }
    }
    if (configId !== null && configId !== undefined) {
      clone = await safe('verifyLaunchClone', token, () => pool.verifyLaunchClone(token as Address, BigInt(configId)));
    }
  }

  const checks = evaluate({
    mode,
    nowSec: t,
    hookKnown: info ? info.hookKnown : null,
    quoteNative: info ? info.quoteIsNative : (card?.quote?.native ?? null),
    quoteSymbol: card?.quote?.symbol ?? null,
    totalFeePips: info ? info.totalFeePips : (card?.totalFeePips ?? null),
    holdersCount: mode === 'full' ? (holders?.count ?? null) : holdersFromCard,
    top10Pct: holders?.top10Pct ?? null,
    creatorPct: holders?.creatorPct ?? null,
    bundles: {
      trades,
      pageLimit: tradesLimit,
      totalSwaps: card?.swaps ?? null,
      launchBlock: launch?.block_number ?? rawFacts.launchBlock,
      launchTx: launch?.tx_hash ?? rawFacts.launchTx,
      supply: big(card?.supply),
      firstBuyOut: big(launch?.first_buy_out) ?? rawFacts.firstBuyOut,
      creator: launch?.creator ?? card?.creator ?? null,
      launchedAt,
      nowSec: t,
      prior,
    },
    roundTrip: {
      hypeIn,
      buy,
      sell,
      buyFeePips: info ? info.buyEffectiveTotalFeePips : null,
      sellFeePips: info ? info.effectiveTotalFeePips : null,
      antiSnipeActive: info ? info.antiSnipeActive : null,
    },
    maxSellImpactPct: risk?.maxSellImpactPct ?? 0,
    clone,
    antiSnipe: { active: info ? info.antiSnipeActive : null, earlyBuyFeeUntil: info?.earlyBuyFeeUntil ?? null },
    entry: {
      sqrtPriceX96: info ? info.sqrtPriceX96 : null,
      quoteIsCurrency0: info ? info.quoteIsCurrency0 : entryFacts.quoteIsCurrency0,
      seedTickLower: entryFacts.seedTickLower,
      seedTickUpper: entryFacts.seedTickUpper,
      apiPrice: entryFacts.apiPrice,
    },
  });
  const readWave = mode === 'full' && waveReady && !waveTried;
  const wave: WaveValue | null =
    priorWave ??
    (readWave
      ? launchWave({
          trades,
          pageLimit: tradesLimit,
          totalSwaps: card?.swaps ?? null,
          launchBlock: launch?.block_number ?? rawFacts.launchBlock,
          launchTx: launch?.tx_hash ?? rawFacts.launchTx,
          supply: big(card?.supply),
          launchedAt,
          nowSec: t,
        })
      : null);
  let verdict = aggregate(checks, { windowOpen });
  // A launch the API has not indexed yet: one plain reason instead of four unknowns.
  if (!card && verdict.status === 'skip') verdict = { ...verdict, reasons: ['not in the Montra API yet'] };

  // No API card yet (scanned seconds after the launch): the market cap at scan comes from
  // the pool on chain, so the feed does not show "unknown" for every fresh launch.
  // Informational only: it does not change the verdict.
  let poolCapUsd: number | null = null;
  if (!card) {
    const pinfo = info ?? (await safe('getPoolInfo', token, () => pool.getPoolInfo(token as Address)));
    if (pinfo && pinfo.quoteIsNative) {
      const [supply, usd] = await Promise.all([
        safe('totalSupply', token, () => pool.tokenTotalSupply(token as Address)),
        price ? Promise.resolve(price) : safe('hypeUsd', token, () => hypeUsd()),
      ]);
      if (supply !== null && usd) poolCapUsd = marketCapFromPool(pinfo.sqrtPriceX96, pinfo.quoteIsCurrency0, supply, usd.usd);
    }
  }

  const val = <V>(c: CheckResult): V | null => (c.value ?? null) as V | null;
  const raw: Record<string, unknown> = {
    mode,
    ageSec,
    windowOpen,
    // Only set without a card (the card's market cap is used otherwise).
    ...(poolCapUsd !== null ? { marketCapUsd: poolCapUsd, marketCapSource: 'pool' } : {}),
    launch: launch
      ? {
          source: launch.source,
          block: launch.block_number,
          tx: launch.tx_hash,
          configId: launch.config_id,
          creator: launch.creator,
          firstBuyIn: launch.first_buy_in,
          firstBuyOut: launch.first_buy_out,
          launchedAt: launch.launched_at,
        }
      : null,
    card: card
      ? {
          holders: card.holders,
          swaps: card.swaps,
          totalFeePips: card.totalFeePips,
          quote: card.quote,
          supply: card.supply,
          burned: card.burned,
          priceUsd: card.priceUsd,
          marketCapUsd: card.marketCapUsd,
          liquidityUsd: card.liquidityUsd,
          recipientKind: card.recipientKind,
          stage: card.stage,
        }
      : null,
    holders: holders
      ? { count: holders.count, top10Pct: holders.top10Pct, creatorPct: holders.creatorPct, inPoolPct: holders.inPoolPct }
      : null,
    bundles: val(checks.bundles),
    bundlesTradesSeen: trades?.length ?? null,
    // null = unknown (not a full scan yet, the first minute not over, or the trades do not reach the launch)
    wave,
    waveTried: waveTried || readWave,
    pool: info
      ? {
          poolId: info.poolId,
          hook: info.hook,
          hookKnown: info.hookKnown,
          quote: info.quote,
          quoteIsNative: info.quoteIsNative,
          totalFeePips: info.totalFeePips,
          effectiveTotalFeePips: info.effectiveTotalFeePips,
          buyFeePips: info.buyFeePips,
          buyEffectiveTotalFeePips: info.buyEffectiveTotalFeePips,
          antiSnipeActive: info.antiSnipeActive,
          earlyBuyFeeUntil: info.earlyBuyFeeUntil,
          feeLocked: info.feeLocked,
          stage: info.stage,
          graduationProgressBps: info.graduationProgressBps,
        }
      : null,
    price: price ? { usd: price.usd, source: price.source } : null,
    entry: { multiple: val(checks.entry), ...entryFacts, sqrtPriceX96: info ? info.sqrtPriceX96.toString() : null },
    roundTrip: val(checks.liquidity) ?? val(checks.sellTest),
    quotes: { hypeIn, buy, sell },
    clone,
    liquidity: liquidity ? { quoteReserve: liquidity.quoteReserve, tokenReserve: liquidity.tokenReserve, liquidityUsd: liquidity.liquidityUsd } : null,
  };

  const summary = summaryLine(verdict.status, verdict.reasons);
  const changed = !prev || prev.onchain_status !== verdict.status || previousSummary(prev) !== summary;
  // A light rescan that found nothing new refreshes the signals row only: most
  // launches never get a holder, and one audit row per repeat was most of the table.
  const audit = changed || mode === 'full' || verdict.status !== 'skip';
  if (!ctx.fresh) saveScan({ token, name, symbol, at: t, status: verdict.status, score: verdict.score, reasons: verdict.reasons, checks, raw }, { audit });

  let builder: BuilderOutcome | null = null;
  if (verdict.status === 'pass' && ctx.builder !== false && !ctx.fresh) {
    builder = await runBuilderCheck(token as Address, { card: detail }).catch((e: unknown) => {
      log.error('builder check crashed', { token, error: errMsg(e) });
      return null;
    });
  }

  return {
    token,
    name,
    symbol,
    status: verdict.status,
    score: verdict.score,
    reasons: verdict.reasons,
    summary,
    mode,
    checks,
    changed,
    previousStatus: prev?.onchain_status ?? null,
    builder,
    raw,
  };
}
