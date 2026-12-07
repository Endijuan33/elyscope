/**
 * The site right after the wallet rotation and scripts/reset-ledger.ts --apply:
 * no positions, no trades, no capital yet, the wallet is the (new) AGENT_ADDRESS,
 * and the scanned signals are still there. Every list is empty (the pages show
 * their empty-state text), nothing is a made-up zero where it is unknown.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

const chain = vi.hoisted(() => ({
  getBalance: vi.fn(async () => 0n),
  readContract: vi.fn(async () => {
    throw new Error('no chain in tests');
  }),
}));
vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  return { ...actual, publicClient: chain };
});
vi.stubGlobal(
  'fetch',
  vi.fn(async () => {
    throw new Error('network is off in tests');
  }),
);

import { config } from '../../src/config.js';
import { db, now, useTestDb } from '../../src/db.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { stateJson, tradesJson } from '../../src/web/data.js';
import { clearLedger } from '../../scripts/reset-ledger.js';

beforeAll(() => {
  useTestDb();
  setHypeUsdForTest({ usd: 40, source: 'test source', at: Date.now() });
  const t = now();
  const d = db();
  // History of the old wallet, then the reset.
  for (const dry of [0, 1]) {
    d.prepare(`insert into positions (token, opened_at, status, dry_run, cost_wei, tokens_bought, tokens_left) values ('0xaaaa00000000000000000000000000000000000a', ?, 'open', ?, '100', '1000', '1000')`).run(t, dry);
    d.prepare(`insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, status) values (1, '0xaaaa00000000000000000000000000000000000a', 'buy', ?, ?, '100', '1000', 'confirmed')`).run(t, dry);
    d.prepare(`insert into capital_events (at, type, amount_wei, dry_run) values (?, 'start', '1000', ?)`).run(t, dry);
  }
  d.prepare(
    `insert into signals (token, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json, builder_verdict, builder_score, updated_at)
     values ('0xbbbb00000000000000000000000000000000000b', 'KEEP', ?, 'pass', 80, '[]', '{}', '{}', 'ok', 70, ?)`,
  ).run(t, t);
  clearLedger(d);
});

describe('the site after a fresh start', () => {
  it('/state.json: the new wallet, no positions, no trades, no capital, nothing closed', async () => {
    const s = await stateJson();
    expect(s.agent.address).toBe(config.wallets.AGENT);
    expect(s.addresses.agent).toBe(config.wallets.AGENT);
    expect(s.positions).toMatchObject({ count: 0, openCount: 0, parkedCount: 0, moonbagCount: 0, open: [], held: [], closed: [] });
    expect(s.profit).toMatchObject({ realizedHype: '0', closed: 0, wins: 0, series: [] });
    expect(s.capital).toMatchObject({ inHype: '0', events: 0, feeDeposits: 0 });
    expect(s.hwm).toEqual({ hype: null, week: null, at: null });
    expect(s.burned).toEqual({ tokens: '0', count: 0 });
  });

  it('/trades.json: an empty list in every mode', async () => {
    for (const mode of ['live', 'dry_run', 'all'] as const) {
      const j = await tradesJson({ mode, limit: 50, before: null });
      expect(j, mode).toMatchObject({ count: 0, trades: [] });
    }
  });

  it('the scanned signals survive the reset', () => {
    expect(db().prepare('select symbol from signals').all()).toEqual([{ symbol: 'KEEP' }]);
  });
});
