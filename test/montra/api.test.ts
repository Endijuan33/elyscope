import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getHolders,
  getLiquidity,
  getToken,
  getTrades,
  getWalletTrades,
  listTokens,
  mapHolders,
  mapLiquidity,
  mapToken,
  mapTrade,
  uploadImage,
  uploadMetadata,
} from '../../src/montra/api.js';
import { MONTRA } from '../../src/montra/addresses.js';
import { fixture } from './helpers/fake-rpc.js';

type Json = Record<string, unknown>;
const tokensNew = fixture<{ tokens: Json[] }>('api/tokens_new.json');
const hermes = fixture<Json>('api/token_hermes.json');
const afmathWindow = fixture<Json>('api/token_afmath_window.json');
const holders = fixture<Json>('api/holders_hermes.json');
const trades = fixture<{ trades: Json[] }>('api/trades_hermes.json');
const liquidity = fixture<Json>('api/liquidity_hermes.json');
const directory = fixture<Json>('api/directory_hermes.json');
const walletTrades = fixture<{ trades: Json[] }>('api/wallet_trades.json');

const HERMES = '0x1de6dc5e51967671bbc85244a5ce29aef141b7d9';
const WALLET = '0xc39f7e7ea5f6b65a384e76cc6225f9b5a872fbc5';
const API = 'https://api.montramarkets.xyz';

const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', fetchMock);
afterAll(() => {
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const urlOf = (call: Parameters<typeof fetch>): string => String(call[0]);

beforeEach(() => {
  fetchMock.mockReset();
});

describe('mapToken (pure)', () => {
  it('maps real list cards: lowercase addresses, seconds, real zeros kept, nothing made up', () => {
    const t = mapToken(tokensNew.tokens[0])!;
    const raw = tokensNew.tokens[0]!;
    expect(t.address).toBe(String(raw.address).toLowerCase());
    expect(t.name).toBe(raw.name);
    expect(t.launchedAt).toBe(Math.floor(Number(raw.launchedAt) / 1000));
    expect(t.quote).toEqual({ address: '0x0000000000000000000000000000000000000000', symbol: 'HYPE', decimals: 18, native: true, usd: (raw.quote as Json).usd });
    expect(t.holders).toBe(raw.holders);
    expect(t.swaps).toBe(raw.swaps);
    expect(t.supply).toBe('1000000000000000000000000000');
    expect(t.totalFeePips).toBe(raw.totalFeePips);
    expect(t.stage).toBe('new');
    expect(t.liquidityUsd).toBeNull();
    expect(t.links).toEqual({ description: null, website: null, twitter: null, telegram: null, discord: null, extra: null, github: [] });
    expect(t.raw).toBe(raw);
    expect(tokensNew.tokens.map((x) => mapToken(x))).not.toContain(null);
  });

  it('maps a real detail (HERMES): splitter, links from metadata, no GitHub', () => {
    const t = mapToken(hermes)!;
    expect(t.address).toBe(HERMES);
    expect(t.recipientKind).toBe('splitter');
    expect(t.splitter).toBe('0x3ebd5cfb130cbf604847f530197c9ffd5d505062');
    expect(t.recipient).toBe(t.splitter);
    expect(t.poolId).toBe('0x3fe54b898fbf73073b994e23112fee747657b97f5fdcca27424a1c00b4d641a8');
    expect(t.creator).toBe('0x5de2e99dc37431b8aa15419d50345a38e030cd18');
    expect(t.launchedAt).toBe(1_796_585_008);
    expect(t.stage).toBe('graduated');
    expect(t.burned).toBe('21979765599457067780743470');
    expect(t.links.website).toBe('https://hermesliquid.xyz/');
    expect(t.links.twitter).toBe('https://x.com/hermesliquid');
    expect(t.links.description).toMatch(/^The house token of HERMES/);
    expect(t.links.github).toEqual([]);
  });

  it('a card of kind "splitter" names its recipient as the splitter; other kinds have none', () => {
    const card = { ...tokensNew.tokens[0]!, recipientKind: 'splitter', recipient: '0x3EBD5CFB130CBF604847F530197C9FFD5D505062' };
    expect(mapToken(card)!.splitter).toBe('0x3ebd5cfb130cbf604847f530197c9ffd5d505062');
    expect(mapToken(afmathWindow)!.splitter).toBeNull();
  });

  it('collects every github.com repo link from description, metadata, socials and extra', () => {
    const t = mapToken({
      ...hermes,
      description: 'Built in the open: https://github.com/Acme/montra-bot.',
      metadata: {
        ...(hermes.metadata as Json),
        website: 'https://github.com/acme/montra-bot',
        extra: 'mirror github.com/acme-labs/core and gist.github.com/x/y',
        attributes: [{ trait_type: 'repo', value: 'https://github.com/acme-labs/sdk.git' }],
      },
      socials: { extra: 'https://www.github.com/acme-labs/docs/tree/main' },
    })!;
    expect(t.links.github).toEqual([
      'https://github.com/Acme/montra-bot',
      'https://github.com/acme-labs/core',
      'https://github.com/acme-labs/sdk',
      'https://github.com/acme-labs/docs',
    ]);
    expect(t.links.website).toBe('https://github.com/acme/montra-bot');
    expect(t.links.extra).toBe('mirror github.com/acme-labs/core and gist.github.com/x/y');
  });

  it('missing or malformed values are null, never 0; malformed tokens are null', () => {
    const t = mapToken({ address: HERMES, name: 'X', symbol: 'X', holders: null, priceUsd: 'n/a', supply: '1e27', launchedAt: 0, quote: { address: 'nope' } })!;
    expect(t).toMatchObject({ holders: null, priceUsd: null, supply: null, launchedAt: null, quote: null, swaps: null, totalFeePips: null, creator: null, poolId: null });
    expect(mapToken(null)).toBeNull();
    expect(mapToken({ address: 'not-an-address', name: 'X', symbol: 'X' })).toBeNull();
    expect(mapToken({ address: HERMES, symbol: 'X' })).toBeNull();
  });
});

describe('mapHolders / mapTrade / mapLiquidity (pure)', () => {
  it('maps the real holders answer', () => {
    const h = mapHolders(holders, HERMES)!;
    expect(h).toMatchObject({ count: 782, top10Pct: 21.4892, creatorPct: 0.0001, inPoolPct: 8.866 });
    expect(h.top).toHaveLength(20);
    expect(h.top[0]).toEqual({
      address: '0xf496fc179a57e2b9c15280502620e089a85f1c17',
      pct: 2.5014,
      balance: '24464438509807561730209746',
      isPool: false,
      isCreator: false,
    });
  });

  it('isPool only for the pool manager, the hook or the token itself', () => {
    const h = mapHolders({ holders: [{ address: MONTRA.PoolManager, pct: 9 }, { address: HERMES, pct: 1 }, { address: WALLET, pct: 1 }] }, HERMES)!;
    expect(h.top.map((x) => x.isPool)).toEqual([true, true, false]);
    expect(h.count).toBeNull();
    expect(mapHolders({ nope: 1 })).toBeNull();
  });

  it('maps real trades: block, seconds, trader, side, amounts as strings', () => {
    const raw = trades.trades[0]!;
    expect(mapTrade(raw)).toEqual({
      txHash: raw.txHash,
      token: (raw as { token?: string }).token?.toLowerCase() ?? null,
      blockNumber: 18_767_727,
      timestamp: 1_796_591_493,
      trader: '0xc39f7e7ea5f6b65a384e76cc6225f9b5a872fbc5',
      side: 'sell',
      quoteAmount: '12184258995214773064',
      tokenAmount: '2026387889563421854550159',
      raw,
    });
    expect(mapTrade(trades.trades[1])!.side).toBe('buy');
    expect(mapTrade({ ...raw, token: undefined }, null, HERMES)!.token).toBe(HERMES.toLowerCase());
    expect(mapTrade({ txHash: '0x12', isBuy: true })).toBeNull();
    expect(mapTrade({ txHash: raw.txHash })).toBeNull();
  });

  it('quoteReserve is the HYPE held by the Montra pool (directory hypeWei); the rest is unknown', () => {
    const l = mapLiquidity(HERMES, liquidity, directory);
    expect(l.quoteReserve).toBe('502232393668066367295');
    expect(l.tokenReserve).toBeNull();
    expect(l.liquidityUsd).toBeNull();
    expect(l.raw).toEqual({ liquidity, directory });
    expect(mapLiquidity(HERMES, liquidity, null).quoteReserve).toBeNull();
    const otherPoolsOnly = { ...directory, pools: (directory.pools as Json[]).slice(1) };
    expect(mapLiquidity(HERMES, liquidity, otherPoolsOnly).quoteReserve).toBeNull();
  });
});

describe('readers over HTTP (fetch stubbed)', () => {
  it('listTokens asks for the newest 100 by default and maps every card', async () => {
    fetchMock.mockResolvedValueOnce(json(tokensNew));
    const list = await listTokens();
    expect(list).toHaveLength(5);
    expect(urlOf(fetchMock.mock.calls[0]!)).toBe(`${API}/api/tokens?sort=new&limit=100`);
    const init = fetchMock.mock.calls[0]![1]!;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('getToken lowercases the address and returns null for an unknown token without retrying', async () => {
    fetchMock.mockResolvedValueOnce(json(hermes));
    expect((await getToken('0x1DE6DC5E51967671BBC85244A5CE29AEF141B7D9'))!.address).toBe(HERMES);
    expect(urlOf(fetchMock.mock.calls[0]!)).toBe(`${API}/api/tokens/${HERMES}`);
    fetchMock.mockResolvedValueOnce(json({ error: 'not found' }, 404));
    expect(await getToken(HERMES)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await getToken('0xnope' as `0x${string}`)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries once after a network error or a 503, then succeeds', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(json(holders));
    expect((await getHolders(HERMES))!.count).toBe(782);
    expect(urlOf(fetchMock.mock.calls[1]!)).toBe(`${API}/api/tokens/${HERMES}/holders?limit=100`);
    fetchMock.mockResolvedValueOnce(json({}, 503, { 'retry-after': '0' })).mockResolvedValueOnce(json(holders));
    expect(await getHolders(HERMES)).not.toBeNull();
  });

  it('returns null after two failures and never throws', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(getHolders(HERMES)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 200 }));
    await expect(getToken(HERMES)).resolves.toBeNull();
  });

  it('getTrades pages back with `before` past 200 and stops at a short page', async () => {
    const page = (n: number, firstId: number) => ({
      trades: Array.from({ length: n }, (_, i) => ({ ...trades.trades[0]!, id: firstId - i })),
    });
    fetchMock.mockResolvedValueOnce(json(page(200, 5000))).mockResolvedValueOnce(json(page(40, 4800)));
    const list = await getTrades(HERMES, { limit: 300 });
    expect(list).toHaveLength(240);
    expect(urlOf(fetchMock.mock.calls[0]!)).toBe(`${API}/api/tokens/${HERMES}/trades?limit=200`);
    expect(urlOf(fetchMock.mock.calls[1]!)).toBe(`${API}/api/tokens/${HERMES}/trades?limit=100&before=4801`);
  });

  it('getTrades is null if any page fails: a partial list would hide launch-block trades', async () => {
    const full = { trades: Array.from({ length: 200 }, (_, i) => ({ ...trades.trades[0]!, id: 9000 - i })) };
    fetchMock.mockResolvedValueOnce(json(full)).mockRejectedValue(new Error('reset'));
    expect(await getTrades(HERMES, { limit: 400 })).toBeNull();
  });

  it('getTrades maps the real page (default 50)', async () => {
    fetchMock.mockResolvedValueOnce(json(trades));
    const list = await getTrades(HERMES);
    expect(list).toHaveLength(trades.trades.length);
    expect(urlOf(fetchMock.mock.calls[0]!)).toBe(`${API}/api/tokens/${HERMES}/trades?limit=50`);
  });

  it('getLiquidity reads /liquidity and the directory; a failed directory leaves quoteReserve unknown', async () => {
    fetchMock.mockImplementation(async (input) =>
      String(input).includes('/directory/') ? json(directory) : json(liquidity),
    );
    expect((await getLiquidity(HERMES))!.quoteReserve).toBe('502232393668066367295');
    fetchMock.mockImplementation(async (input) =>
      String(input).includes('/directory/') ? json({ error: 'rate limited' }, 429, { 'retry-after': '0' }) : json(liquidity),
    );
    const l = await getLiquidity(HERMES);
    expect(l).not.toBeNull();
    expect(l!.quoteReserve).toBeNull();
    fetchMock.mockImplementation(async () => json({ error: 'not found' }, 404));
    expect(await getLiquidity(HERMES)).toBeNull();
  });

  it("getWalletTrades: the wallet is each row's trader; the API gives no block there", async () => {
    fetchMock.mockResolvedValueOnce(json(walletTrades));
    const list = (await getWalletTrades(WALLET))!;
    expect(list).toHaveLength(walletTrades.trades.length);
    expect(list.every((t) => t.trader === WALLET && t.blockNumber === null)).toBe(true);
    expect(list[0]!.timestamp).toBe(Math.floor(Number(walletTrades.trades[0]!.t) / 1000));
    expect(urlOf(fetchMock.mock.calls[0]!)).toBe(`${API}/api/wallets/${WALLET}/trades`);
  });
});

describe('uploads (throw on error)', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  it('uploadImage posts the raw bytes with their content type and returns the uri', async () => {
    fetchMock.mockResolvedValueOnce(json({ uri: 'ipfs://bafkreiimage' }));
    expect(await uploadImage(png, 'image/png')).toEqual({ uri: 'ipfs://bafkreiimage' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`${API}/api/metadata/image`);
    expect(init!.method).toBe('POST');
    expect((init!.headers as Record<string, string>)['content-type']).toBe('image/png');
    expect(Array.from(init!.body as Uint8Array)).toEqual(Array.from(png));
  });

  it('uploadImage throws on an API error, a bad type or a size over 2 MB, before or after posting', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'image too large' }, 413));
    await expect(uploadImage(png, 'image/png')).rejects.toThrow('uploadImage failed: HTTP 413 image too large');
    await expect(uploadImage(png, 'image/svg+xml')).rejects.toThrow(/not one of/);
    await expect(uploadImage(new Uint8Array(2 * 1024 * 1024 + 1), 'image/png')).rejects.toThrow(/2 MB/);
    fetchMock.mockResolvedValueOnce(json({ ok: true }));
    await expect(uploadImage(png, 'image/png')).rejects.toThrow(/no https:\/\/ or ipfs:\/\/ uri/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('uploadMetadata posts the document, leaving out empty optional links', async () => {
    fetchMock.mockResolvedValueOnce(json({ uri: 'https://api.montramarkets.xyz/metadata/abc.json' }));
    const r = await uploadMetadata({ name: 'Elyscope', symbol: 'ESCOPE', description: 'd', image: 'ipfs://img', website: 'https://elyscope.fun', twitter: ' ' });
    expect(r.uri).toBe('https://api.montramarkets.xyz/metadata/abc.json');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`${API}/api/metadata`);
    expect(JSON.parse(String(init!.body))).toEqual({ name: 'Elyscope', symbol: 'ESCOPE', description: 'd', image: 'ipfs://img', website: 'https://elyscope.fun' });
  });

  it('uploadMetadata throws on a missing field or an API error', async () => {
    await expect(uploadMetadata({ name: '', symbol: 'X', description: '', image: 'ipfs://i' })).rejects.toThrow(/name is required/);
    fetchMock.mockResolvedValueOnce(json({ error: 'rate limited' }, 429));
    await expect(uploadMetadata({ name: 'X', symbol: 'X', description: '', image: 'ipfs://i' })).rejects.toThrow(/HTTP 429 rate limited/);
  });
});
