/**
 * Elysium chain + read client with failover: the Alchemy RPC first (when
 * ALCHEMY_KEY is set), then the public RPCs in RPC_URLS order. Every read
 * retries, then falls over to the next URL.
 */
import { createPublicClient, defineChain, fallback, http } from 'viem';
import { config } from './config.js';

export const elysium = defineChain({
  id: config.chainId,
  name: 'Elysium',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: config.rpcUrls } },
  blockExplorers: {
    default: { name: 'Elysium Explorer', url: 'https://elysium.kinetiq.xyz/explorer' },
  },
});

export const transport = fallback(
  config.rpcUrls.map((url) => http(url, { timeout: 15_000, retryCount: 2, retryDelay: 300 })),
  { retryCount: 1 },
);

export const publicClient = createPublicClient({ chain: elysium, transport });

export const EXPLORER = 'https://elysium.kinetiq.xyz/explorer';
export const txUrl = (hash: string): string => `${EXPLORER}/tx/${hash}`;
export const addressUrl = (address: string): string => `${EXPLORER}/address/${address}`;
export const montraTokenUrl = (token: string): string =>
  `https://montramarkets.xyz/token/${token.toLowerCase()}`;
