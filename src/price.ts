/**
 * HYPE/USD price for converting the USD limits in config/risk.json to HYPE.
 * Source 1: Montra's API (its quote price for native HYPE, sourced from
 * HyperCore; skipped when the API's own usdAt says that price is more than 10
 * minutes old). Source 2: Hyperliquid's own API (allMids). Cached for 60 s.
 * Returns null when no source answers: callers must treat that as unknown
 * and refuse anything that needs a USD conversion.
 */
import { config } from './config.js';
import { errMsg, logger } from './log.js';

export interface UsdPrice {
  usd: number;
  source: string;
  at: number;
}

const log = logger('price');
const TTL_MS = 60_000;
let cache: UsdPrice | null = null;
let override: UsdPrice | null | undefined;

async function fromMontra(): Promise<UsdPrice | null> {
  const r = await fetch(`${config.montraApi}/api/tokens?sort=new&limit=5`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return null;
  const j = (await r.json()) as {
    tokens?: Array<{ quote?: { native?: boolean; usd?: number; usdSource?: string; usdAt?: number } }>;
  };
  const q = j.tokens?.find((t) => t.quote?.native && typeof t.quote.usd === 'number' && t.quote.usd > 0)?.quote;
  if (!q?.usd) return null;
  // The API says when it read this price (usdAt, unix ms). A price it stopped updating is
  // not a price for now: skip it, so the next source answers (or the price stays unknown).
  const ageMs = quoteAgeMs(q.usdAt);
  if (ageMs !== null && ageMs > MAX_QUOTE_AGE_MS) {
    log.warn('montra HYPE/USD price is stale: not used', { usd: q.usd, ageSec: Math.round(ageMs / 1000) });
    return null;
  }
  return { usd: q.usd, source: `montra api (${q.usdSource ?? 'unknown'})`, at: Date.now() };
}

/** A Montra quote price older than this (by its own usdAt) is not used. */
export const MAX_QUOTE_AGE_MS = 10 * 60_000;

/** Age of a quote from its usdAt (unix ms; seconds are read too). Null when the API gave no usable time. */
function quoteAgeMs(usdAt: unknown): number | null {
  if (typeof usdAt !== 'number' || !Number.isFinite(usdAt) || usdAt <= 0) return null;
  return Date.now() - (usdAt < 1e12 ? usdAt * 1000 : usdAt);
}

async function fromHyperliquid(): Promise<UsdPrice | null> {
  const r = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'allMids' }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return null;
  const j = (await r.json()) as Record<string, string>;
  const v = Number(j.HYPE);
  return Number.isFinite(v) && v > 0 ? { usd: v, source: 'hyperliquid allMids', at: Date.now() } : null;
}

export async function hypeUsd(): Promise<UsdPrice | null> {
  if (override !== undefined) return override;
  if (cache && Date.now() - cache.at < TTL_MS) return cache;
  for (const [name, src] of [
    ['montra', fromMontra],
    ['hyperliquid', fromHyperliquid],
  ] as const) {
    try {
      const p = await src();
      if (p) {
        cache = p;
        return p;
      }
    } catch (e) {
      log.warn('price source failed', { source: name, error: errMsg(e) });
    }
  }
  return null;
}

/**
 * The HYPE/USD range a buy accepts. A price outside it is treated as wrong (a
 * bad API answer would otherwise turn the USD cap into a huge HYPE amount): no
 * buy on it. The absolute risk.maxTradeHype cap holds whatever the price says.
 */
export const HYPE_USD_SANE = { min: 5, max: 1000 } as const;

/** Null when the price is usable for a buy, else why not. */
export function insaneHypeUsd(p: UsdPrice | null | undefined): string | null {
  if (!p) return 'HYPE/USD price unknown: USD limits cannot be applied';
  if (!Number.isFinite(p.usd) || p.usd < HYPE_USD_SANE.min || p.usd > HYPE_USD_SANE.max) {
    return `HYPE/USD price ${p.usd} from ${p.source} is outside the sane range ${HYPE_USD_SANE.min}..${HYPE_USD_SANE.max}: no buy on it`;
  }
  return null;
}

/** Tests only: pin the price (null = unknown, undefined = back to live). */
export function setHypeUsdForTest(p: UsdPrice | null | undefined): void {
  override = p;
}
