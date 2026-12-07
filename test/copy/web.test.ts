/** /wallets.json and the copy label of a position (src/web/copy-data.ts). */
import { beforeEach, describe, expect, it } from 'vitest';
import { recordCopyBuy, saveRanking } from '../../src/copy/store.js';
import type { WalletStats } from '../../src/copy/discover.js';
import { db, useTestDb } from '../../src/db.js';
import { copyWalletsByPosition, topWalletsJson } from '../../src/web/copy-data.js';

const W = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
const stats = (n: number, score: number): WalletStats => ({
  wallet: W(n),
  trades: 40,
  buys: 20,
  sells: 20,
  tokens: 9,
  pnlHype: 4.56789,
  closedTrips: 10,
  wins: 7,
  winRate: 0.7,
  x3Entries: 2,
  firstBuys: 9,
  launchBuyTokens: 0,
  unmatchedSells: 1,
  boughtHype: 12,
  excluded: null,
  ineligible: null,
  score,
});
const meta = { at: 1_796_700_000, method: 'v1', source: 'Montra API', sqd: 'not on SQD', lookbackSec: 7 * 86_400, universe: 2000, trades: 800_000, wallets: 9000, eligible: 120, ranked: 2, excluded: {} };

beforeEach(() => {
  useTestDb();
});

describe('topWalletsJson', () => {
  it('lists the ranking with its numbers and says whether copy buys are on', () => {
    saveRanking([stats(1, 80.04), stats(2, 61)], meta, meta.at);
    const j = topWalletsJson(20);
    expect(j.copyTrade).toMatchObject({ enabled: false, sizeUsd: 5, topN: 20 });
    expect(j.method).toMatchObject({ lookbackDays: 7, updatedAt: meta.at, universe: 2000 });
    expect(j.wallets).toHaveLength(2);
    expect(j.wallets[0]).toMatchObject({ rank: 1, wallet: W(1), score: 80, pnlHype: 4.568, winRatePct: 70, closedTrips: 10, tokens: 9, x3Entries: 2 });
    expect(j.copyBuys).toEqual({ live: 0, test: 0 });
  });

  it('a new ranking replaces the old one', () => {
    saveRanking([stats(1, 80), stats(2, 61)], meta, meta.at);
    saveRanking([stats(3, 70)], meta, meta.at + 3600);
    expect(topWalletsJson(20).wallets.map((w) => w.wallet)).toEqual([W(3)]);
  });
});

describe('copyWalletsByPosition', () => {
  it('marks copy buys with the number of wallets followed', () => {
    recordCopyBuy(7, '0xaaaa00000000000000000000000000000000000a', [W(1), W(2)], true, 100);
    expect(copyWalletsByPosition([7, 8])).toEqual(new Map([[7, 2]]));
    expect(copyWalletsByPosition([])).toEqual(new Map());
    expect(db().prepare('select n_wallets, dry_run from copy_buys').get()).toEqual({ n_wallets: 2, dry_run: 1 });
  });
});
