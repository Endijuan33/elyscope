/**
 * SQD (Subsquid) Network portal: which chains it serves.
 *
 * Checked 2026-12-07 against https://portal.sqd.dev/datasets (106 datasets):
 * Elysium (chain 99901) is NOT one of them, so copy trading reads the Montra
 * API instead (src/copy/montra.ts). HyperEVM (chain 999) is served as
 * `hyperliquid-mainnet`, HyperCore fills as `hyperliquid-fills`.
 *
 * The key (SQD_API_KEY, optional) is a secret: it is appended as ?api_key=
 * only inside the request and redacted from every log line (src/log.ts).
 */
import { secrets } from '../config.js';
import { errMsg, logger } from '../log.js';

const log = logger('copy');

export const SQD_PORTAL = 'https://portal.sqd.dev';

/** Known SQD dataset names by EVM chain id. Elysium (99901) has none. */
export const SQD_DATASETS: Readonly<Record<number, string>> = {
  1: 'ethereum-mainnet',
  8453: 'base-mainnet',
  999: 'hyperliquid-mainnet',
};

export function sqdDatasetFor(chainId: number): string | null {
  return SQD_DATASETS[chainId] ?? null;
}

/** The portal URL of a path, with the key when one is configured. Never log the result. */
export function sqdUrl(path: string, key: string | undefined = secrets.sqdApiKey): string {
  const url = `${SQD_PORTAL}${path}`;
  if (!key) return url;
  return `${url}${url.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(key)}`;
}

export interface SqdProbe {
  chainId: number;
  dataset: string | null;
  /** True when the portal lists the dataset now; null when the portal could not be read. */
  listed: boolean | null;
  note: string;
}

/** Asks the portal whether it serves this chain. Never throws. */
export async function probeSqd(chainId: number, fetchFn: typeof fetch = fetch): Promise<SqdProbe> {
  const dataset = sqdDatasetFor(chainId);
  try {
    const res = await fetchFn(sqdUrl('/datasets'), { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
    if (!res.ok) return { chainId, dataset, listed: null, note: `SQD portal answered HTTP ${res.status}` };
    const body = (await res.json()) as unknown;
    const names = Array.isArray(body)
      ? body.map((x) => (typeof x === 'object' && x !== null ? String((x as { dataset?: unknown }).dataset ?? '') : '')).filter(Boolean)
      : [];
    const listed = dataset !== null && names.includes(dataset);
    return {
      chainId,
      dataset,
      listed,
      note: listed
        ? `SQD serves chain ${chainId} as ${dataset}`
        : `chain ${chainId} is not among the ${names.length} SQD datasets: using the Montra API`,
    };
  } catch (e) {
    log.warn('SQD portal not readable', { error: errMsg(e) });
    return { chainId, dataset, listed: null, note: 'SQD portal not readable: using the Montra API' };
  }
}
