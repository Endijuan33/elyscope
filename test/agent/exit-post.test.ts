/**
 * The exit post context: built from the position row after the sale and the
 * stored rows, post only. Moonbag kept, a partial take profit, unknown proceeds.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { parseEther } from 'viem';
import { exitContext } from '../../src/agent/exit-post.js';
import type { PositionRow } from '../../src/agent/journal.js';
import { db, now, useTestDb } from '../../src/db.js';
import { formatExit } from '../../src/posting/format.js';
import { insertAll, POOL, T } from '../posting/fixtures.js';

const position = (over: Partial<PositionRow> = {}): PositionRow => ({
  id: 7,
  token: T.good,
  opened_at: now() - 3600,
  closed_at: null,
  status: 'open',
  dry_run: 1,
  cost_wei: parseEther('0.08').toString(),
  tokens_bought: parseEther('4000000').toString(),
  tokens_left: parseEther('4000000').toString(),
  proceeds_wei: '0',
  peak_value_wei: null,
  tp_done: '[]',
  exit_reason: null,
  builder_verdict: 'ok',
  call_post_id: null,
  ...over,
});

describe('exit post context', () => {
  beforeEach(() => {
    useTestDb();
    insertAll();
    db()
      .prepare(`insert into launches (token, source, api_json, first_seen_at) values (?, 'api', ?, ?)`)
      .run(T.good, JSON.stringify({ links: { twitter: 'https://x.com/Zelysium' } }), now());
  });

  it('take profit with a moonbag kept', () => {
    // Sold 2.9M of 4M tokens for 0.088 HYPE (1.52x the entry price per token); 1.1M kept.
    const after = position({ status: 'closed', tokens_left: parseEther('1100000').toString(), proceeds_wei: parseEther('0.088').toString() });
    const c = exitContext({
      token: T.good,
      position: after,
      closed: true,
      tokensSold: parseEther('2900000'),
      amountOut: parseEther('0.088'),
      exitKind: 'take_profit',
      usdPerHype: 60,
    });
    expect(c).toMatchObject({
      name: 'Zelysium',
      exitKind: 'take_profit',
      poolId: POOL.good,
      githubUrl: 'https://github.com/zelysium-labs/zelysium-protocol',
      xUrl: 'https://x.com/Zelysium',
      costHype: '0.08',
      proceedsTotalHype: '0.088',
      tokensLeft: '1100000',
      closed: true,
      moonbag: true,
      mcapUsd: null, // no pool price read: unknown, never guessed
      usdPerHype: 60,
    });
    expect(c.multiple).toBeCloseTo(1.517, 2);

    const f = formatExit(
      { positionId: 7, token: T.good, symbol: 'ZELYSIUM', reason: 'take profit 3x (the initial + 10%)', soldTokens: '2900000', proceedsHype: '0.088', pnlHype: '0.008', pnlPct: 10, txHash: null, dryRun: true, ...c },
      { siteUrl: 'https://elyscope.fun' },
    );
    expect(f.telegram).toContain('moonbag kept');
    expect(f.telegram).toContain('Moonbag kept: 1,100,000 tokens');
    expect(f.buttons!.inline_keyboard.map((r) => r.map((b) => b.text)).flat()).toContain('Project on X');
  });

  it('a sale whose proceeds are unknown: no multiple, no HYPE out, nothing guessed', () => {
    const c = exitContext({
      token: T.good,
      position: position(),
      closed: false,
      tokensSold: parseEther('100'),
      amountOut: null,
      exitKind: 'trailing_stop',
      usdPerHype: null,
      poolId: 'junk',
    });
    expect(c).toMatchObject({ multiple: null, proceedsTotalHype: null, moonbag: false, closed: false, usdPerHype: null });
    expect(c.poolId).toBe('junk'); // the formatter only links a well-formed pool id
  });
});
