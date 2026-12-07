/** The exit rules (pure): stop loss, trailing stop, take-profit ladder, liquidity break, time stop. */
import { describe, expect, it } from 'vitest';
import { decideExit, priceMultiple, type ExitInput, type ExitRules } from '../../src/agent/exits.js';

const RULES: ExitRules = {
  stopLossPct: -35,
  trailingStopPct: 25,
  takeProfit: [{ atMultiple: 2, sellPct: 50 }],
  liquidityBreakPct: 30,
  timeStopHours: 48,
  moonbagPct: 0,
  neverSellAtLoss: false,
  parkAfterHours: null,
};

const E18 = 10n ** 18n;
const COST = E18; // 1 HYPE
const BOUGHT = 1_000_000n * E18; // 1M tokens, entry 1e-6 HYPE per token
const T0 = 1_800_000_000;

/** A quote for `tokens` at `m` times the entry price per token. */
const at = (m: number, tokens: bigint = BOUGHT): { tokensIn: bigint; hypeOut: bigint } => ({
  tokensIn: tokens,
  hypeOut: (tokens * COST * BigInt(Math.round(m * 1e6))) / (BOUGHT * 1_000_000n),
});

function input(over: Partial<ExitInput> = {}): ExitInput {
  return {
    now: T0 + 3600,
    openedAt: T0,
    costWei: COST,
    tokensBought: BOUGHT,
    tokensLeft: BOUGHT,
    peakValueWei: null,
    tpDone: [],
    quote: at(1),
    lastGoodQuote: null,
    ...over,
  };
}

describe('priceMultiple', () => {
  it('compares the sell price per token with the cost per token', () => {
    expect(priceMultiple(at(2).hypeOut, BOUGHT, COST, BOUGHT)).toBe(2);
    expect(priceMultiple(at(0.5, BOUGHT / 2n).hypeOut, BOUGHT / 2n, COST, BOUGHT)).toBe(0.5);
    expect(priceMultiple(1n, 0n, COST, BOUGHT)).toBeNull();
  });
});

describe('stop loss -35%', () => {
  it('sells everything at 0.65x and below', () => {
    const d = decideExit(input({ quote: at(0.65) }), RULES);
    expect(d).toMatchObject({ action: 'sell', kind: 'stop_loss', full: true, sellTokens: BOUGHT, label: 'stop loss -35%' });
    expect(decideExit(input({ quote: at(0.2) }), RULES).kind).toBe('stop_loss');
  });

  it('holds at 0.66x', () => {
    expect(decideExit(input({ quote: at(0.66) }), RULES).action).toBe('hold');
  });

  it('never sells on a loss when the stop loss is off (null)', () => {
    const off = { ...RULES, stopLossPct: null };
    expect(decideExit(input({ quote: at(0.65) }), off).kind).not.toBe('stop_loss');
    expect(decideExit(input({ quote: at(0.2) }), off).kind).not.toBe('stop_loss');
  });
});

describe('take-profit ladder', () => {
  it('sells 50% of the tokens bought at 2x, once', () => {
    const d = decideExit(input({ quote: at(2) }), RULES);
    expect(d).toMatchObject({ action: 'sell', kind: 'take_profit', sellTokens: BOUGHT / 2n, full: false, tpHit: [2], label: 'take profit 2x (50%)' });
    const after = decideExit(input({ tokensLeft: BOUGHT / 2n, tpDone: [2], quote: at(2.1, BOUGHT / 2n), peakValueWei: at(2.1, BOUGHT / 2n).hypeOut }), RULES);
    expect(after.action).toBe('hold');
  });

  it('holds just under 2x', () => {
    expect(decideExit(input({ quote: at(1.99) }), RULES).action).toBe('hold');
  });

  it('takes several rungs hit at once in one sale, capped at what is left', () => {
    const rules = { ...RULES, takeProfit: [{ atMultiple: 2, sellPct: 50 }, { atMultiple: 3, sellPct: 30 }] };
    const d = decideExit(input({ quote: at(3.2) }), rules);
    expect(d).toMatchObject({ kind: 'take_profit', tpHit: [2, 3], sellTokens: (BOUGHT * 80n) / 100n, label: 'take profit 3x (80%)' });
  });
});

describe('trailing stop 25%', () => {
  it('the rest rides the trail after a take-profit: sells at 25% under the peak', () => {
    const left = BOUGHT / 2n;
    const peak = at(2.4, left).hypeOut;
    const base = { tokensLeft: left, tpDone: [2], peakValueWei: peak, lastGoodQuote: at(1.9, left) };
    expect(decideExit(input({ ...base, quote: at(1.81, left) }), RULES).action).toBe('hold');
    const d = decideExit(input({ ...base, quote: at(1.79, left) }), RULES);
    expect(d).toMatchObject({ action: 'sell', kind: 'trailing_stop', full: true, sellTokens: left });
  });

  it('is not armed before the peak reaches 1 / (1 - 25%) = 1.333x: the stop loss rules below that', () => {
    const peak = at(1.3).hypeOut;
    expect(decideExit(input({ peakValueWei: peak, quote: at(0.9) }), RULES).action).toBe('hold');
  });

  it('arms once the peak passes 1.333x, so the trail locks at least the entry price', () => {
    const peak = at(1.5).hypeOut;
    const d = decideExit(input({ peakValueWei: peak, quote: at(1.12), lastGoodQuote: at(1.4) }), RULES);
    expect(d).toMatchObject({ action: 'sell', kind: 'trailing_stop' });
  });

  it('tracks a new peak from the quote', () => {
    const d = decideExit(input({ peakValueWei: at(1.2).hypeOut, quote: at(1.6) }), RULES);
    expect(d.action).toBe('hold');
    expect(d.peakValueWei).toBe(at(1.6).hypeOut);
  });
});

describe('liquidity break', () => {
  it('sells everything when the quote per token falls more than 30% since the last good quote', () => {
    const d = decideExit(input({ lastGoodQuote: at(1.5), quote: at(1.0) }), RULES);
    expect(d).toMatchObject({ action: 'sell', kind: 'liquidity_break', full: true });
    expect(d.lastGoodQuote).toEqual(at(1.5));
  });

  it('holds at a 29% fall, and compares per token when the amounts differ', () => {
    expect(decideExit(input({ lastGoodQuote: at(1.0), quote: at(0.71) }), RULES).action).toBe('hold');
    const d = decideExit(input({ tokensLeft: BOUGHT / 2n, tpDone: [2], peakValueWei: at(1.0, BOUGHT / 2n).hypeOut, lastGoodQuote: at(1.0), quote: at(0.95, BOUGHT / 2n) }), RULES);
    expect(d.action).toBe('hold');
    expect(d.lastGoodQuote).toEqual(at(0.95, BOUGHT / 2n));
  });

  it('is checked first: a crash that is also a stop loss is reported as the liquidity break', () => {
    expect(decideExit(input({ lastGoodQuote: at(1.0), quote: at(0.4) }), RULES).kind).toBe('liquidity_break');
  });
});

describe('time stop 48h', () => {
  it('sells everything after 48 hours, before a take-profit', () => {
    expect(decideExit(input({ now: T0 + 48 * 3600 - 1 }), RULES).action).toBe('hold');
    expect(decideExit(input({ now: T0 + 48 * 3600 }), RULES)).toMatchObject({ action: 'sell', kind: 'time_stop', full: true, label: 'time stop 48h' });
    expect(decideExit(input({ now: T0 + 50 * 3600, quote: at(2.5) }), RULES).kind).toBe('time_stop');
  });
});

describe('no quote', () => {
  const unknown = { kind: 'unknown' as const, reason: 'fetch failed' };

  it('an unknown quote (RPC failure) holds and keeps the last good quote and the peak: nothing becomes 0', () => {
    const d = decideExit(input({ quote: null, noQuote: unknown, lastGoodQuote: at(1.2), peakValueWei: 123n }), RULES);
    expect(d).toMatchObject({ action: 'hold', lastGoodQuote: at(1.2), peakValueWei: 123n, multiple: null });
    expect(d.reason).toBe('sell quote unknown (fetch failed): holding, no exit decision from an unknown value');
  });

  it('a missing reason is treated as unknown', () => {
    expect(decideExit(input({ quote: null }), RULES)).toMatchObject({ action: 'hold' });
  });

  it('only the time stop still decides on an unknown quote (the sale is quoted fresh before it is sent)', () => {
    const d = decideExit(input({ quote: null, noQuote: unknown, now: T0 + 48 * 3600, peakValueWei: 5n }), RULES);
    expect(d).toMatchObject({ action: 'sell', kind: 'time_stop', full: true, sellTokens: BOUGHT, peakValueWei: 5n });
  });

  it('a real pool refusal on a held position is a liquidity break: sell everything it can absorb', () => {
    const d = decideExit(input({ quote: null, noQuote: { kind: 'refused', reason: 'refused: PartialFillRejected' }, lastGoodQuote: at(1.1) }), RULES);
    expect(d).toMatchObject({ action: 'sell', kind: 'liquidity_break', label: 'liquidity break', full: true, sellTokens: BOUGHT });
    expect(d.lastGoodQuote).toEqual(at(1.1));
  });

  it('nothing sellable yet holds, even when the time stop is due', () => {
    const d = decideExit(input({ quote: null, noQuote: { kind: 'not_sellable', reason: 'refused' }, now: T0 + 60 * 3600 }), RULES);
    expect(d.action).toBe('hold');
    expect(d.reason).toMatch(/nothing is sellable yet .*the time stop is due/);
  });

  it('holds when nothing is left', () => {
    expect(decideExit(input({ tokensLeft: 0n }), RULES).action).toBe('hold');
  });
});

describe('owner rules 2026-12-07: never cut losses, at 3x take out the initial + 10%, keep a moonbag', () => {
  const OWNER: ExitRules = {
    stopLossPct: null,
    trailingStopPct: null,
    takeProfit: [{ atMultiple: 3, sellCostMultiple: 1.1 }],
    liquidityBreakPct: null,
    timeStopHours: null,
    moonbagPct: 10,
    neverSellAtLoss: true,
    parkAfterHours: 72,
  };

  it('never sells at a loss: deep drop, a liquidity break, a refused pool or a week open', () => {
    expect(decideExit(input({ quote: at(0.1) }), OWNER).action).toBe('hold');
    expect(decideExit(input({ quote: at(0.5), lastGoodQuote: at(1) }), OWNER).action).toBe('hold');
    expect(decideExit(input({ quote: null, noQuote: { kind: 'refused', reason: 'too big' } }), OWNER).action).toBe('hold');
    expect(decideExit(input({ now: T0 + 7 * 86_400, quote: at(0.8) }), OWNER).action).toBe('hold');
    expect(decideExit(input({ now: T0 + 7 * 86_400, quote: null }), OWNER).action).toBe('hold');
  });

  it('holds under 3x, even after a big run and a fall back (no trailing stop)', () => {
    expect(decideExit(input({ quote: at(2.9) }), OWNER).action).toBe('hold');
    expect(decideExit(input({ quote: at(1.5), peakValueWei: at(2.9).hypeOut }), OWNER).action).toBe('hold');
  });

  it('at 3x sells just enough to take out 1.1x the cost, then closes and keeps the rest as a moonbag', () => {
    const d = decideExit(input({ quote: at(3) }), OWNER);
    expect(d).toMatchObject({ action: 'sell', kind: 'take_profit', full: false, keepMoonbag: true, tpHit: [3] });
    // 1.1 HYPE at 3e-6 HYPE per token = 366,666.67 tokens (rounded up).
    const want = (11n * BOUGHT) / 30n;
    expect(d.sellTokens >= want && d.sellTokens <= want + 1n).toBe(true);
    expect(d.label).toBe('take profit 3x (the initial + 10%)');
  });

  it('at 10x sells fewer tokens for the same 1.1x and keeps more', () => {
    const d = decideExit(input({ quote: at(10) }), OWNER);
    const want = (11n * BOUGHT) / 100n;
    expect(d.sellTokens >= want && d.sellTokens <= want + 1n).toBe(true);
    expect(d.keepMoonbag).toBe(true);
  });

  it('never sells the moonbag share, whatever the rung asks for', () => {
    const greedy: ExitRules = { ...OWNER, takeProfit: [{ atMultiple: 1.05, sellCostMultiple: 1 }] };
    const d = decideExit(input({ quote: at(1.06) }), greedy);
    expect(d.sellTokens).toBe(BOUGHT - BOUGHT / 10n);
    expect(d.keepMoonbag).toBe(true);
  });

  it('after the rung is done it only holds', () => {
    expect(decideExit(input({ quote: at(20), tpDone: [3] }), OWNER).action).toBe('hold');
  });
});
