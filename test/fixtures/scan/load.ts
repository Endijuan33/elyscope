/**
 * Real Montra fixtures for the scanner tests, captured read-only on 2026-12-06:
 *   <NAME>/token.json    GET /api/tokens/{token}
 *   <NAME>/holders.json  GET /api/tokens/{token}/holders?limit=20
 *   <NAME>/trades.json   GET /api/tokens/{token}/trades?limit=200 (newest first)
 *   <NAME>/pool.json     LaunchLens.tokenView + LaunchRouter.quoteExactIn at the
 *                        same moment (buy of $10 of HYPE, sell of what it bought);
 *                        sell refusals as src/montra/pool.ts quoteSell reports them
 *   tokens_new.json      GET /api/tokens?sort=new&limit=100 (first 12 cards kept)
 *
 * NEWBORN  BULLISH  0 holders, 51 s old, untouched opening price (not sellable yet)
 * FRESH    HERMES   0 holders, 36 s old, 10% fee tier
 * NIO      NIO      39 holders, 60 trades, 1% tier, clean (name and description redacted: a slur)
 * PHNX     PHNX     46 holders, 173 trades, 3% tier, has a website
 * FALLY    FALLY    31 holders, 39 trades, 2% tier, fees to a splitter
 * CAT      CAT      creator first buy of 53.9% of supply in the launch tx
 * SOCIETY  SOCIETY  49.9% of supply bought by 4 wallets in the launch window
 * LENS     LENS     5% fee tier
 * OBELISK  OBELISK  paired with MONTRA, 5% tier, 900 trades
 * HYPERS   HYPERS   96 holders, 793 trades (one page does not reach the launch)
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import type { Address } from '../../../src/config.js';
import { mapToken, type ApiHolders, type ApiToken, type ApiTrade } from '../../../src/montra/api.js';
import type { LaunchEvent } from '../../../src/montra/events.js';
import type { PoolInfo, QuoteResult } from '../../../src/montra/pool.js';

const DIR = dirname(fileURLToPath(import.meta.url));

export const SCAN_FIXTURES = ['NEWBORN', 'FRESH', 'NIO', 'PHNX', 'FALLY', 'CAT', 'SOCIETY', 'LENS', 'OBELISK', 'HYPERS'] as const;
export type FixtureName = (typeof SCAN_FIXTURES)[number];

type J = Record<string, unknown>;
const read = (p: string): unknown => JSON.parse(readFileSync(join(DIR, p), 'utf8'));
const obj = (v: unknown): J => (v && typeof v === 'object' ? (v as J) : {});

export interface TokenFixture {
  name: FixtureName;
  token: Address;
  raw: J;
  card: ApiToken;
  holders: ApiHolders;
  trades: ApiTrade[];
  pool: PoolInfo;
  buy: QuoteResult;
  sell: QuoteResult | null;
  hypeUsd: number;
  /** Unix seconds of the pool capture (the chain's clock). */
  capturedAt: number;
  launchedAt: number;
  launchEvent: LaunchEvent;
}

export function mapHoldersFixture(raw: unknown): ApiHolders {
  const r = obj(raw);
  const list = Array.isArray(r.holders) ? r.holders : [];
  return {
    count: typeof r.count === 'number' ? r.count : null,
    top10Pct: typeof r.top10Pct === 'number' ? r.top10Pct : null,
    creatorPct: typeof r.creatorPct === 'number' ? r.creatorPct : null,
    inPoolPct: typeof r.inPoolPct === 'number' ? r.inPoolPct : null,
    top: list.map((h) => {
      const x = obj(h);
      return {
        address: String(x.address).toLowerCase() as Address,
        pct: typeof x.pct === 'number' ? x.pct : null,
        balance: typeof x.balance === 'string' ? x.balance : null,
        isPool: false,
        isCreator: x.isCreator === true,
      };
    }),
    raw,
  };
}

export function mapTradesFixture(raw: unknown, token: Address): ApiTrade[] {
  const list = Array.isArray(obj(raw).trades) ? (obj(raw).trades as unknown[]) : [];
  return list.map((t) => {
    const x = obj(t);
    return {
      txHash: String(x.txHash).toLowerCase() as Hex,
      token,
      blockNumber: typeof x.block === 'number' ? x.block : null,
      timestamp: typeof x.t === 'number' ? Math.floor(x.t / 1000) : null,
      trader: typeof x.sender === 'string' ? (x.sender.toLowerCase() as Address) : null,
      side: x.isBuy ? 'buy' : 'sell',
      quoteAmount: typeof x.quoteAmount === 'string' ? x.quoteAmount : null,
      tokenAmount: typeof x.tokenAmount === 'string' ? x.tokenAmount : null,
      raw: t,
    };
  });
}

function quote(v: unknown): QuoteResult | null {
  if (!v) return null;
  const q = obj(v);
  if (q.ok === true) return { ok: true, amountOut: BigInt(String(q.amountOut)) };
  return { ok: false, reason: String(q.reason ?? 'refused'), notSellableYet: q.notSellableYet === true };
}

export function loadTokenFixture(name: FixtureName): TokenFixture {
  const raw = obj(read(`${name}/token.json`));
  const card = mapToken(raw);
  if (!card) throw new Error(`fixture ${name}: token.json does not map`);
  const token = card.address;
  const p = obj(read(`${name}/pool.json`));
  const info = obj(p.info);
  const key = obj(info.key);
  const pool: PoolInfo = {
    token,
    poolId: String(info.poolId) as Hex,
    key: {
      currency0: key.currency0 as Address,
      currency1: key.currency1 as Address,
      fee: Number(key.fee),
      tickSpacing: Number(key.tickSpacing),
      hooks: key.hooks as Address,
    },
    hook: info.hook as Address,
    hookKnown: info.hookKnown === true,
    quote: info.quote as Address,
    quoteIsNative: info.quoteIsNative === true,
    quoteIsCurrency0: info.quoteIsCurrency0 === true,
    totalFeePips: Number(info.totalFeePips),
    effectiveTotalFeePips: Number(info.effectiveTotalFeePips),
    buyFeePips: Number(info.buyFeePips),
    buyEffectiveTotalFeePips: Number(info.buyEffectiveTotalFeePips),
    antiSnipeActive: info.antiSnipeActive === true,
    earlyBuyFeeUntil: typeof info.earlyBuyFeeUntil === 'number' ? info.earlyBuyFeeUntil : null,
    feeLocked: info.feeLocked === true,
    stage: Number(info.stage),
    recipient: info.recipient as Address,
    sqrtPriceX96: BigInt(String(info.sqrtPriceX96)),
    activeLiquidity: BigInt(String(info.activeLiquidity)),
    graduationProgressBps: Number(info.graduationProgressBps),
  };
  const trades = mapTradesFixture(read(`${name}/trades.json`), token);
  const rawPool = obj(raw.pool);
  const firstBuy = obj(raw.firstBuy);
  const launchTx = String(raw.launchTx).toLowerCase() as Hex;
  const launchTrade = trades.find((t) => t.txHash === launchTx);
  const launchEvent: LaunchEvent = {
    token,
    creator: card.creator!,
    poolId: card.poolId!,
    configId: BigInt(Number(obj(raw.config).id)),
    quote: card.quote!.address,
    quoteIsCurrency0: rawPool.quoteIsCurrency0 === true,
    supply: BigInt(card.supply!),
    startTick: Number(obj(rawPool.seed).tickUpper),
    feeRecipient: card.recipient!,
    feeLocked: rawPool.feeLocked === true,
    firstBuyIn: BigInt(String(firstBuy.in ?? '0')),
    firstBuyOut: BigInt(String(firstBuy.out ?? '0')),
    blockNumber: BigInt(Number(raw.launchBlock)),
    txHash: launchTx,
    logIndex: obj(launchTrade?.raw).logIndex !== undefined ? Number(obj(launchTrade?.raw).logIndex) : 0,
  };
  return {
    name,
    token,
    raw,
    card,
    holders: mapHoldersFixture(read(`${name}/holders.json`)),
    trades,
    pool,
    buy: quote(p.buy)!,
    sell: quote(p.sell),
    hypeUsd: Number(obj(p.hypeUsd).usd),
    capturedAt: Number(p.capturedAt),
    launchedAt: card.launchedAt!,
    launchEvent,
  };
}

/** The newest-tokens list response (real, first 12 cards), mapped like listTokens. */
export function loadNewList(): ApiToken[] {
  const raw = obj(read('tokens_new.json'));
  return (Array.isArray(raw.tokens) ? raw.tokens : []).map((t) => mapToken(t)).filter((t): t is ApiToken => t !== null);
}
