/**
 * HYPE/USD price for converting the USD limits in config/risk.json to HYPE.
 * Source 1: Montra's API (its quote price for native HYPE, sourced from
 * HyperCore). Source 2: Hyperliquid's own API (allMids). Cached for 60 s.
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
    tokens?: Array<{ quote?: { native?: boolean; usd?: number; usdSource?: string } }>;
  };
  const q = j.tokens?.find((t) => t.quote?.native && typeof t.quote.usd === 'number' && t.quote.usd > 0)?.quote;
  return q?.usd ? { usd: q.usd, source: `montra api (${q.usdSource ?? 'unknown'})`, at: Date.now() } : null;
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

/** Tests only: pin the price (null = unknown, undefined = back to live). */
export function setHypeUsdForTest(p: UsdPrice | null | undefined): void {
  override = p;
}
