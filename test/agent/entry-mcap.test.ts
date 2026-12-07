/**
 * Entry market cap on the call: computed from the pool's spot price and the
 * stored Montra supply, checked against a real Montra pool ($HERMES at its
 * opening price: Montra reported a market cap of 2638.27 USD at 62.4125 USD/HYPE).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { spotMarketCapUsd } from '../../src/agent/buy.js';
import { db, now } from '../../src/db.js';
import { formatCall } from '../../src/posting/format.js';

const HERMES = '0xa23e36607582f1b0a522b2ae593410ae1ab01d58';
const SQRT = 385350023123796245667272766987274n;

function insert(raw: unknown): void {
  const t = now();
  db()
    .prepare(
      `insert or replace into signals (token, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json, updated_at)
       values (?, ?, 'pass', 80, '[]', '{}', ?, ?)`,
    )
    .run(HERMES, t, JSON.stringify(raw), t);
}

describe('entry market cap', () => {
  beforeEach(() => {
    db().prepare('delete from signals').run();
  });

  it('matches Montra for a real pool', () => {
    insert({ card: { supply: '1000000000000000000000000000', burned: '3826' } });
    const mcap = spotMarketCapUsd(HERMES, SQRT, 62.4125);
    expect(mcap).not.toBeNull();
    expect(Math.abs((mcap as number) - 2638.27)).toBeLessThan(1);
  });

  it('is null when the supply, the price or the pool price is unknown', () => {
    insert({ card: {} });
    expect(spotMarketCapUsd(HERMES, SQRT, 62.4)).toBeNull();
    insert({ card: { supply: '1000000000000000000000000000', burned: '0' } });
    expect(spotMarketCapUsd(HERMES, SQRT, null)).toBeNull();
    expect(spotMarketCapUsd(HERMES, 0n, 62.4)).toBeNull();
    expect(spotMarketCapUsd('0x0000000000000000000000000000000000000001', SQRT, 62.4)).toBeNull();
  });

  it('shows on the Telegram call and the X post, and is left out when unknown', () => {
    const base = {
      token: HERMES as `0x${string}`,
      symbol: 'HERMES',
      name: 'Hermes',
      sizeHype: '0.0816',
      sizeUsd: 4.95,
      onchainScore: 81,
      builderScore: null,
      builderVerdict: 'none' as const,
      githubUrl: null,
      dryRun: false,
    };
    const withCap = formatCall({ ...base, entryMcapUsd: 2638.27 }, { siteUrl: 'https://elyscope.fun' });
    expect(withCap.telegram).toContain('Entry market cap: $2,638');
    expect(withCap.x).toContain('Entry market cap: $2,638');
    const without = formatCall({ ...base, entryMcapUsd: null }, { siteUrl: 'https://elyscope.fun' });
    expect(without.telegram).not.toContain('Entry market cap');
  });
});
