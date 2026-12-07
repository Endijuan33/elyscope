/** The copy watcher (mocked Montra API) and the SQD portal probe (mocked fetch). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiTrade } from '../../src/montra/api.js';

vi.mock('../../src/montra/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/api.js')>();
  return { ...actual, getWalletTrades: vi.fn() };
});

const { getWalletTrades } = await import('../../src/montra/api.js');
const { db, now, useTestDb } = await import('../../src/db.js');
const { pollTopWallets } = await import('../../src/copy/watch.js');
const { setCopyRequestRate } = await import('../../src/copy/montra.js');
const { probeSqd, sqdDatasetFor, sqdUrl } = await import('../../src/copy/sqd.js');

const W1 = '0x00000000000000000000000000000000000000a1';
const TOKEN = '0xaaaa00000000000000000000000000000000000a';
const HYPE_QUOTE = { address: '0x0000000000000000000000000000000000000000', symbol: 'HYPE', decimals: 18, native: true };
const KNTQ_QUOTE = { address: '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0', symbol: 'KNTQ', decimals: 18, native: false };

const trade = (o: { side: 'buy' | 'sell'; ago: number; quote?: unknown; hash: string }): ApiTrade => ({
  txHash: `0x${o.hash.padStart(64, '0')}` as `0x${string}`,
  token: TOKEN,
  blockNumber: null,
  timestamp: now() - o.ago,
  trader: W1,
  side: o.side,
  quoteAmount: '1000000000000000000',
  tokenAmount: '1000000000000000000000',
  raw: { quote: o.quote ?? HYPE_QUOTE, price: '0.001' },
});

beforeEach(() => {
  useTestDb();
  setCopyRequestRate(0);
  vi.mocked(getWalletTrades).mockReset();
  db()
    .prepare(
      `insert into smart_wallets (wallet, rank, score, pnl_hype, win_rate, closed_trips, wins, tokens, x3_entries, trades, stats_json, updated_at)
       values (?, 1, 70, 10, 0.7, 10, 7, 12, 3, 80, '{}', ?)`,
    )
    .run(W1, now());
});

describe('pollTopWallets', () => {
  it('records fresh HYPE-quoted buys of the followed wallets once; never sells, old buys or other quotes', async () => {
    vi.mocked(getWalletTrades).mockResolvedValue([
      trade({ side: 'buy', ago: 10, hash: '1' }),
      trade({ side: 'sell', ago: 5, hash: '2' }),
      trade({ side: 'buy', ago: 600, hash: '3' }),
      trade({ side: 'buy', ago: 10, hash: '4', quote: KNTQ_QUOTE }),
    ]);
    const r = await pollTopWallets({ topN: 20, maxAgeSec: 120 });
    expect(r).toEqual({ wallets: 1, failed: 0, newBuys: 1 });
    const rows = db().prepare('select wallet, token, bought_at, quote_wei, token_amount, price from copy_signals').all();
    expect(rows).toEqual([{ wallet: W1, token: TOKEN, bought_at: now() - 10, quote_wei: '1000000000000000000', token_amount: '1000000000000000000000', price: 0.001 }]);
    expect((await pollTopWallets({ topN: 20, maxAgeSec: 120 })).newBuys).toBe(0);
  });

  it('counts a failed read and records nothing', async () => {
    vi.mocked(getWalletTrades).mockResolvedValue(null);
    expect(await pollTopWallets({ topN: 20, maxAgeSec: 120 })).toEqual({ wallets: 1, failed: 1, newBuys: 0 });
  });
});

describe('SQD', () => {
  it('Elysium has no SQD dataset; HyperEVM is hyperliquid-mainnet', () => {
    expect(sqdDatasetFor(99901)).toBeNull();
    expect(sqdDatasetFor(999)).toBe('hyperliquid-mainnet');
  });

  it('appends the key only inside the URL', () => {
    expect(sqdUrl('/datasets', undefined)).toBe('https://portal.sqd.dev/datasets');
    expect(sqdUrl('/datasets', 'k e y')).toBe('https://portal.sqd.dev/datasets?api_key=k%20e%20y');
  });

  it('probe: reads the dataset list and says Montra is used when the chain is missing; never throws', async () => {
    const ok = vi.fn(async () => new Response(JSON.stringify([{ dataset: 'base-mainnet' }, { dataset: 'hyperliquid-mainnet' }]), { status: 200 }));
    expect(await probeSqd(99901, ok as unknown as typeof fetch)).toMatchObject({ dataset: null, listed: false, note: 'chain 99901 is not among the 2 SQD datasets: using the Montra API' });
    expect(await probeSqd(999, ok as unknown as typeof fetch)).toMatchObject({ dataset: 'hyperliquid-mainnet', listed: true });
    const down = vi.fn(async () => {
      throw new Error('network down');
    });
    expect(await probeSqd(99901, down as unknown as typeof fetch)).toMatchObject({ listed: null, note: 'SQD portal not readable: using the Montra API' });
  });
});
