/**
 * Opt-in live smoke test of the montra layer against the real Montra API and
 * Elysium RPC. Read-only: quotes are eth_calls, nothing is signed or sent.
 * Skipped unless LIVE=1:  LIVE=1 pnpm exec vitest run test/montra/live.smoke.test.ts
 */
import { describe, expect, it } from 'vitest';
import { getHolders, getLiquidity, getToken, getTrades, getWalletTrades, listTokens } from '../../src/montra/api.js';
import { fetchLaunchEvents, latestBlock, startBlock } from '../../src/montra/events.js';
import { launchStatus, listRows } from '../../src/montra/launch.js';
import { getPoolInfo, quoteBuy, quoteSell, verifyLaunchClone } from '../../src/montra/pool.js';
import { readSplitter } from '../../src/montra/splitter.js';

const LIVE = process.env.LIVE === '1';
/** HERMES's FeeSplitter, launched 2026-12-06 (permanent on chain). */
const HERMES_SPLITTER = '0x3ebd5cfb130cbf604847f530197c9ffd5d505062';

describe.skipIf(!LIVE)('montra layer, live and read-only (LIVE=1)', () => {
  it('API: the newest tokens, one in full, its holders, trades and liquidity', async () => {
    const list = await listTokens({ sort: 'new', limit: 10 });
    expect(list?.length).toBeGreaterThan(0);
    const card = list![0]!;
    expect(card.launchedAt).toBeLessThan(Date.now() / 1000 + 60);
    const t = await getToken(card.address);
    expect(t?.address).toBe(card.address);
    expect(Array.isArray(t?.links.github)).toBe(true);
    const h = await getHolders(card.address);
    expect(h).not.toBeNull();
    const trades = await getTrades(card.address, { limit: 20 });
    expect(Array.isArray(trades)).toBe(true);
    const liq = await getLiquidity(card.address);
    expect(liq).not.toBeNull();
    if (card.creator) expect(Array.isArray(await getWalletTrades(card.creator))).toBe(true);
  }, 90_000);

  it('chain: recent launch events, pool info, quotes and the clone check', async () => {
    const head = await latestBlock();
    expect(await startBlock()).toBeLessThan(head);
    const events = await fetchLaunchEvents(head - 3_000n, head);
    expect(events.length).toBeGreaterThan(0);
    const e = events[events.length - 1]!;
    const info = await getPoolInfo(e.token);
    expect(info).not.toBeNull();
    expect(info!.hookKnown).toBe(true);
    expect(info!.poolId).toBe(e.poolId);
    const buy = await quoteBuy(info!, 10n ** 15n);
    expect(buy.ok).toBe(true);
    const sell = await quoteSell(info!, 10n ** 18n);
    if (!sell.ok) expect(sell.reason).toMatch(/^refused: /);
    expect(await verifyLaunchClone(e.token, e.configId)).toMatchObject({ ok: true });
    expect(await getPoolInfo('0x0000000000000000000000000000000000000001')).toBeNull();
  }, 120_000);

  it('factory rows, launch status and a real splitter', async () => {
    const rows = await listRows();
    expect(rows.some((r) => r.enabled && r.quoteIsNative)).toBe(true);
    expect(typeof (await launchStatus()).enabled).toBe('boolean');
    const s = await readSplitter(HERMES_SPLITTER);
    expect(s.shares.reduce((a, b) => a + b, 0)).toBe(10_000);
    expect(Object.keys(s.owed)).toHaveLength(s.recipients.length);
  }, 120_000);
});
