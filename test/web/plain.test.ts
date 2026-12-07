/**
 * Plain words for visitors and the one-line-per-attempt journal. The reasons
 * below are the ones the agent, the exit loop and the send function really
 * store (copied from the live journal of 7 Dec 2026).
 */
import { describe, expect, it } from 'vitest';
import { collapseJournal, EXIT_RULES_SINCE, plainNote, plainReason, txHashOf, type JournalRow } from '../../src/web/plain.js';

const TOKEN = '0x1f1def99eea7f93c31667fbba549fdc99bbf1697';
const OTHER = '0x010de1aaaabbbbccccddddeeeeffff0000111122';
const TX = '0x16465e8dff54942311b5fd6acd8b0583aadf869ac9b57db8f95fa088e922ac05';

/** Nothing internal may survive: switch names, codes, sources, post ids, hashes. */
const INTERNAL = /buyWithoutGithub|noGithubSizePct|minAmountOut|montra api|hypercore|\(post \d+\)|pool facts|s old|0x[0-9a-f]{64}|simulation reverted|unknown reason|size cap|_/i;

describe('plainReason: every stored reason in plain words', () => {
  const cases: Array<[string, string]> = [
    ['builder none: size cut to 50% (buyWithoutGithub is on, noGithubSizePct)', 'half size, no GitHub link'],
    ['builder ok: full size', 'full size'],
    ['builder none stored: no GitHub link found', 'no GitHub'],
    ['builder ok 72 stored: 4 contributors', 'builder ok, score 72'],
    ['on-chain pass, score 83; scan 6 s old (fresh), pool facts re-read', 'passed the on-chain checks, score 83'],
    ['on-chain pass, score 78; scan 11542 s old, re-checked: sell quote ok at the intended size: 1,087,651.6354 tokens for 0.1521 HYPE, impact 0.20%', 'passed the on-chain checks, score 78'],
    ['0.083893328361876835 HYPE (4.95 USD): 50% of the 10 USD max per trade; price 59.0035 USD/HYPE from montra api (hypercore)', 'size $4.95, 50% of the $10 max'],
    ['max open positions (3) reached', 'already 3 open positions, the most allowed'],
    ['max trades per day (10) reached', 'already 10 buys today, the most allowed'],
    ['call posted before the buy (post 14)', 'call posted'],
    [`buy confirmed: 0.08389 HYPE for 1,031,819.9247 tokens, tx ${TX}`, 'bought 0.08389 HYPE for 1,031,819.9247 tokens'],
    ['buy simulated (dry-run, nothing sent): 0.16 HYPE for 3,785,000 tokens, min 3,700,000', 'test buy, nothing sent: 0.16 HYPE for 3,785,000 tokens'],
    ['minAmountOut is looser than the 1.5% slippage cap', 'the price moved before sending, so it was not sent'],
    ['simulation reverted: Execution reverted for an unknown reason.', 'the transaction would have failed on chain, so it was not sent'],
    ['stop loss -35%: sell refused: minAmountOut is looser than the 1.5% slippage cap', 'stop loss -35%: the sale was not sent, the price moved before sending, so it was not sent'],
    ['stop loss -35%: sell refused: simulation reverted: Execution reverted for an unknown reason.', 'stop loss -35%: the sale was not sent, the transaction would have failed on chain, so it was not sent'],
    ['stop loss -35%: sell refused: reverted on chain', 'stop loss -35%: the sale was not sent, the transaction failed on chain'],
    [
      `liquidity break: sell quote per token fell 61.2% since the last good quote (limit 30%); sold 619,193.9981 tokens for 0.03079 HYPE (tx ${TX}); closed, realized -0.04975 HYPE`,
      'liquidity break: sold 619,193.9981 tokens for 0.03079 HYPE, closed with a loss of 0.04975 HYPE',
    ],
    [
      `trailing stop: price 1.436x is 25% or more under the peak 1.920x; sold 393,294.0425 tokens for 0.1155 HYPE (tx ${TX}); closed, realized 0.03367 HYPE`,
      'trailing stop: sold 393,294.0425 tokens for 0.1155 HYPE, closed with a profit of 0.03367 HYPE',
    ],
    [
      'take profit 3x (the initial + 10%): price 3.1x reached 3x: sell the initial + 10%, keep the rest as a moonbag; sold 100 tokens for 0.09 HYPE (simulated, nothing sent)',
      'take profit 3x (the initial + 10%): sold 100 tokens for 0.09 HYPE',
    ],
    [`pending sale confirmed (take profit 3x (the initial + 10%)): sold 5 tokens for 0.2 HYPE, tx ${TX}`, 'take profit 3x (the initial + 10%): sold 5 tokens for 0.2 HYPE'],
    ['never sell at a loss: stop loss -35% would sell at 0.489x of entry, holding', 'holding: it never sells at a loss (now 0.49x of entry)'],
    [`pending buy reverted on chain: ${TX}; the position is void`, 'the buy failed on chain'],
    ['the call for this token went out earlier and has expired: one call per token, no buy', 'the call expired before the buy, one call per token'],
    ['0 holders (< 20)', 'no holders yet'],
    ['not in the Montra API yet', 'not listed on Montra yet'],
  ];
  it.each(cases)('%s', (raw, plain) => {
    expect(plainReason(raw)).toBe(plain);
    expect(plainReason(raw)).not.toMatch(INTERNAL);
  });

  it('a reason no rule knows is still scrubbed of hashes, post ids and switch names', () => {
    const out = plainReason(`something new (post 3) with buyWithoutGithub and minAmountOut, tx ${TX}`);
    expect(out).not.toMatch(INTERNAL);
    expect(out).toContain('buying without GitHub');
  });

  it('trade notes: the size cap and its price source become a size in words', () => {
    expect(plainNote('size cap 50% (none), price 60.53 from montra api (hypercore)')).toBe('half size, no GitHub link');
    expect(plainNote('size cap 100% (ok), price 60.53 from montra api (hypercore); gas fee unknown')).toBe('full size, gas fee unknown');
    expect(plainNote('reverted on chain')).toBe('the transaction failed on chain');
    expect(plainNote(null)).toBeNull();
  });

  it('tx hashes come from the journal data first, else from the text, never invented', () => {
    expect(txHashOf(JSON.stringify({ txHash: TX }), 'x')).toBe(TX);
    expect(txHashOf(null, `buy confirmed, tx ${TX}`)).toBe(TX);
    expect(txHashOf('{"txHash":"0x12"}', 'nothing')).toBeNull();
  });
});

describe('collapseJournal: one line per buy attempt', () => {
  let id = 200;
  const row = (at: number, token: string | null, stage: string, action: string, reason: string, extra: Partial<JournalRow> = {}): JournalRow => ({
    id: id--,
    at,
    token,
    stage,
    action,
    reason,
    dry_run: 0,
    size_wei: null,
    size_usd: null,
    data_json: null,
    ...extra,
  });
  const T0 = EXIT_RULES_SINCE + 600;
  // Newest first, as the journal query returns them.
  const rows: JournalRow[] = [
    row(T0 + 20, TOKEN, 'send', 'buy', `buy confirmed: 0.08389 HYPE for 1,031,819.9247 tokens, tx ${TX}`, { size_wei: '83893328361876835', size_usd: 4.95, data_json: JSON.stringify({ txHash: TX }) }),
    row(T0 + 20, TOKEN, 'post', 'buy', 'call posted before the buy (post 14)', { size_wei: '83893328361876835', size_usd: 4.95 }),
    row(T0 + 20, TOKEN, 'sizing', 'buy', '0.0838 HYPE (4.95 USD): 50% of the 10 USD max per trade; price 59.0035 USD/HYPE from montra api (hypercore)', { size_wei: '83893328361876835', size_usd: 4.95 }),
    row(T0 + 20, TOKEN, 'gate', 'buy', 'builder none: size cut to 50% (buyWithoutGithub is on, noGithubSizePct)'),
    row(T0 + 20, TOKEN, 'builder', 'hold', 'builder none stored: no GitHub link found'),
    row(T0 + 20, TOKEN, 'onchain', 'hold', 'on-chain pass, score 83; scan 6 s old (fresh), pool facts re-read'),
    row(T0 + 10, OTHER, 'risk', 'refused', 'max open positions (3) reached', { size_wei: '81437913873236545', size_usd: 4.95 }),
    row(T0 + 10, OTHER, 'sizing', 'buy', '0.0814 HYPE (4.95 USD): 50% of the 10 USD max per trade; price 60.78 USD/HYPE from montra api (hypercore)', { size_wei: '81437913873236545' }),
    row(T0 + 10, OTHER, 'gate', 'buy', 'builder none: size cut to 50% (buyWithoutGithub is on, noGithubSizePct)'),
    row(T0 + 10, OTHER, 'onchain', 'hold', 'on-chain pass, score 87; scan 1 s old (fresh), pool facts re-read'),
    row(T0 + 5, OTHER, 'gate', 'skip', 'builder red_flag: never buy'),
    row(T0 + 5, OTHER, 'onchain', 'hold', 'on-chain pass, score 87; scan 1 s old (fresh), pool facts re-read'),
    row(EXIT_RULES_SINCE - 60, TOKEN, 'exit', 'sell', `stop loss -35%: price 0.489x of entry, at or under the -35% stop; sold 217,653.5008 tokens for 0.03937 HYPE (tx ${TX}); closed, realized -0.04113 HYPE`),
    row(EXIT_RULES_SINCE - 70, TOKEN, 'exit', 'refused', 'stop loss -35%: sell refused: minAmountOut is looser than the 1.5% slippage cap'),
    row(EXIT_RULES_SINCE - 80, null, 'risk', 'refused', 'drawdown stop: -51.0%, KILL tripped'),
  ];
  const lines = collapseJournal(rows);

  it('collapses each evaluation into one line, exits stay one line each', () => {
    expect(lines.map((l) => [l.token, l.kind, l.label])).toEqual([
      [TOKEN, 'bought', 'Bought'],
      [OTHER, 'planned', 'Planned, not bought'],
      [OTHER, 'not_bought', 'Not bought'],
      [TOKEN, 'sold', 'Sold'],
      [TOKEN, 'sale_not_sent', 'Sale not sent'],
      [null, 'stopped', 'Agent'],
    ]);
  });

  it('only a confirmed send is Bought; planning steps never are', () => {
    const [bought, planned, notBought] = lines;
    expect(bought!.text).toBe('0.08389 HYPE for 1,031,819.9247 tokens, half size, no GitHub link');
    expect(bought!.txHash).toBe(TX);
    expect(bought!.sizeWei).toBe('83893328361876835');
    expect(planned!.text).toBe('already 3 open positions, the most allowed');
    expect(planned!.txHash).toBeNull();
    expect(notBought!.text).toBe('builder red flag');
    for (const l of lines) expect(l.text, l.label).not.toMatch(INTERNAL);
  });

  it('exits before the rule change are flagged as old rules, later ones are not', () => {
    expect(lines[3]).toMatchObject({ oldRules: true, txHash: TX, text: 'stop loss -35%: sold 217,653.5008 tokens for 0.03937 HYPE, closed with a loss of 0.04113 HYPE' });
    expect(lines[4]!.oldRules).toBe(true);
    expect(collapseJournal([row(EXIT_RULES_SINCE + 1, TOKEN, 'exit', 'hold', 'never sell at a loss: x would sell at 0.5x of entry, holding')])[0]).toMatchObject({
      kind: 'holding',
      oldRules: false,
      text: 'it never sells at a loss (now 0.50x of entry)',
    });
  });

  it('the newest and oldest ids of a line are kept for paging', () => {
    expect(lines[0]!.id).toBeGreaterThan(lines[0]!.minId);
    expect(lines[1]!.id).toBeLessThan(lines[0]!.minId);
  });
});
