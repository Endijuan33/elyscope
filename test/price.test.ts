/**
 * HYPE/USD price sources (src/price.ts) with fetch mocked: no network. The USD
 * limits of a buy are converted with this price, so a price the Montra API
 * stopped updating must never be used as the price now.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOW = Date.parse('2026-12-07T12:00:00Z');

function montra(usd: number, usdAt: number | undefined): Response {
  return new Response(JSON.stringify({ tokens: [{ quote: { native: true, usd, usdSource: 'hypercore', usdAt } }] }), { status: 200 });
}
const hyperliquid = (mid: string): Response => new Response(JSON.stringify({ HYPE: mid }), { status: 200 });

async function priceWith(answers: { montra: Response | Error; hyperliquid: Response | Error }) {
  vi.resetModules();
  const fetchMock = vi.fn(async (url: string | URL) => {
    const a = String(url).includes('hyperliquid') ? answers.hyperliquid : answers.montra;
    if (a instanceof Error) throw a;
    return a;
  });
  vi.stubGlobal('fetch', fetchMock);
  const { hypeUsd } = await import('../src/price.js');
  return { price: await hypeUsd(), fetchMock };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('hypeUsd', () => {
  it('uses the Montra quote price while it is fresh', async () => {
    const { price } = await priceWith({ montra: montra(58.1, NOW - 5_000), hyperliquid: hyperliquid('57') });
    expect(price).toMatchObject({ usd: 58.1, source: 'montra api (hypercore)' });
  });

  it('never uses a Montra price the API stopped updating: the next source answers', async () => {
    const { price } = await priceWith({ montra: montra(31.5, NOW - 3 * 3600_000), hyperliquid: hyperliquid('58.2') });
    expect(price).toMatchObject({ usd: 58.2, source: 'hyperliquid allMids' });
  });

  it('a stale Montra price with no other source is unknown, never the stale number', async () => {
    const { price } = await priceWith({ montra: montra(31.5, NOW - 3 * 3600_000), hyperliquid: new Error('down') });
    expect(price).toBeNull();
  });

  it('a quote without a usable usdAt is used as before (the API shape may change)', async () => {
    const { price } = await priceWith({ montra: montra(58.1, undefined), hyperliquid: hyperliquid('57') });
    expect(price).toMatchObject({ usd: 58.1 });
  });

  it('reads usdAt in seconds too', async () => {
    const { price } = await priceWith({ montra: montra(31.5, Math.floor((NOW - 3 * 3600_000) / 1000)), hyperliquid: hyperliquid('58.2') });
    expect(price).toMatchObject({ usd: 58.2 });
  });
});
