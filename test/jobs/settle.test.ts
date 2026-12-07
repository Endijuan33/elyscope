import { afterEach, describe, expect, it } from 'vitest';
import { settle } from '../../src/jobs/settle.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { H, riskFixture } from './helpers.js';

// 1 HYPE = 1 USD in these cases, so the numbers read as the spec's dollars.
const SPLIT = { buybackPct: 60, costsPct: 10, staysPct: 30 };
const MIN = H(20);

afterEach(() => setRiskOverrideForTest(null));

describe('settle(): the spec cases', () => {
  it('start $100, $100 of fees of which the agent got $50, wallet $210: profit $60 -> $36 / $6 / $18, wallet after $168', () => {
    const r = settle({ walletValue: H(210), capitalIn: H(150), takenOut: 0n, hwm: 0n, minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(r.action).toBe('settle');
    expect(r.profit).toBe(H(60));
    expect(r.buyback).toBe(H(36));
    expect(r.costs).toBe(H(6));
    expect(r.stays).toBe(H(18));
    expect(r.walletAfter).toBe(H(168));
    // HWM as cumulative net profit (docs/CONTEXT.md note 8): 168 + 42 taken out - 150 capital = 60
    expect(r.newHwm).toBe(H(60));
    expect(r.buyback + r.costs + r.stays).toBe(r.profit);
  });

  it('next week the wallet is $150: a losing week, no buyback, the HWM stays', () => {
    const r = settle({ walletValue: H(150), capitalIn: H(150), takenOut: H(42), hwm: H(60), minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(r.action).toBe('roll');
    expect(r.profit).toBe(H(-18));
    expect(r.buyback).toBe(0n);
    expect(r.costs).toBe(0n);
    expect(r.newHwm).toBe(H(60));
    expect(r.walletAfter).toBe(H(150));
    expect(r.reason).toMatch(/losing week/);
  });

  it('the wallet still at $168 after the settlement has no new profit', () => {
    const r = settle({ walletValue: H(168), capitalIn: H(150), takenOut: H(42), hwm: H(60), minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(r.action).toBe('roll');
    expect(r.profit).toBe(0n);
  });

  it('a profit under $20 rolls over and still counts next week', () => {
    const week1 = settle({ walletValue: H(165), capitalIn: H(150), takenOut: 0n, hwm: 0n, minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(week1.action).toBe('roll');
    expect(week1.profit).toBe(H(15));
    expect(week1.newHwm).toBe(0n);
    expect(week1.reason).toMatch(/rolls to next week/);

    const week2 = settle({ walletValue: H(175), capitalIn: H(150), takenOut: 0n, hwm: week1.newHwm, minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(week2.action).toBe('settle');
    expect(week2.profit).toBe(H(25)); // the 15 from week 1 + 10 more
    expect(week2.buyback).toBe(H(15));
    expect(week2.costs).toBe(H('2.5'));
    expect(week2.stays).toBe(H('7.5'));
    expect(week2.walletAfter).toBe(H('157.5'));
    expect(week2.newHwm).toBe(H(25));
  });

  it('open or parked positions no longer block the week: they count at 0 and it settles', () => {
    // the wallet balance already paid for the positions; their value is not counted
    const r = settle({ walletValue: H(210), capitalIn: H(150), takenOut: 0n, hwm: 0n, minProfit: MIN, openPositions: 2 }, SPLIT);
    expect(r.action).toBe('settle');
    expect(r.profit).toBe(H(60));
    expect(r.buyback).toBe(H(36));
    expect(r.newHwm).toBe(H(60));
    expect(r.reason).toMatch(/2 open or parked positions counted at 0/);
  });

  it('new capital arriving after a settlement is capital, not profit', () => {
    // After the $210 week: HWM 60, $42 taken out, wallet $168. $20 of fees arrive.
    const feesOnly = settle({ walletValue: H(188), capitalIn: H(170), takenOut: H(42), hwm: H(60), minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(feesOnly.action).toBe('roll');
    expect(feesOnly.profit).toBe(0n);

    // Then the agent trades up to $210.
    const traded = settle({ walletValue: H(210), capitalIn: H(170), takenOut: H(42), hwm: H(60), minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(traded.action).toBe('settle');
    expect(traded.profit).toBe(H(22));
    expect(traded.buyback).toBe(H('13.2'));
    expect(traded.costs).toBe(H('2.2'));
    expect(traded.stays).toBe(H('6.6'));
    expect(traded.walletAfter).toBe(H('194.6'));
    expect(traded.newHwm).toBe(H(82));
  });

  it('a loss has to be won back before new profit counts', () => {
    const base = { capitalIn: H(150), takenOut: H(42), hwm: H(60), minProfit: MIN, openPositions: 0 };
    expect(settle({ ...base, walletValue: H(150) }, SPLIT).action).toBe('roll'); // -18
    const back = settle({ ...base, walletValue: H(185) }, SPLIT); // +17 above the HWM: under the minimum
    expect(back.action).toBe('roll');
    expect(back.profit).toBe(H(17));
    const above = settle({ ...base, walletValue: H(190) }, SPLIT);
    expect(above.action).toBe('settle');
    expect(above.profit).toBe(H(22));
  });

  it('exactly the minimum settles', () => {
    const r = settle({ walletValue: H(170), capitalIn: H(150), takenOut: 0n, hwm: 0n, minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(r.action).toBe('settle');
    expect(r.profit).toBe(H(20));
  });
});

describe('settle(): arithmetic and guards', () => {
  it('rounds the buyback and costs down and gives the remainder to the part that stays', () => {
    const profit = H(20) + 7n; // an odd number of wei
    const r = settle({ walletValue: H(150) + profit, capitalIn: H(150), takenOut: 0n, hwm: 0n, minProfit: MIN, openPositions: 0 }, SPLIT);
    expect(r.buyback).toBe((profit * 6000n) / 10_000n);
    expect(r.costs).toBe((profit * 1000n) / 10_000n);
    expect(r.buyback + r.costs + r.stays).toBe(profit);
    expect(r.walletAfter).toBe(H(150) + profit - r.buyback - r.costs);
  });

  it('refuses negative amounts and a split that is not 100%', () => {
    const ok = { walletValue: H(1), capitalIn: H(1), takenOut: 0n, hwm: 0n, minProfit: 0n, openPositions: 0 };
    expect(() => settle({ ...ok, walletValue: -1n }, SPLIT)).toThrow(/negative/);
    expect(() => settle(ok, { buybackPct: 60, costsPct: 10, staysPct: 20 })).toThrow(/100%/);
  });

  it('a zero minimum settles any profit above zero, never zero itself', () => {
    const base = { capitalIn: H(150), takenOut: 0n, hwm: 0n, minProfit: 0n, openPositions: 0 };
    expect(settle({ ...base, walletValue: H(150) }, SPLIT).action).toBe('roll');
    expect(settle({ ...base, walletValue: H(150) + 1n }, SPLIT).action).toBe('settle');
  });

  it('uses risk.settlement for the split by default', () => {
    setRiskOverrideForTest(riskFixture({ settlement: { schedule: 'weekly sun 20:00', minProfitUsd: 20, buybackPct: 50, costsPct: 20, staysPct: 30, liveApprovalsRequired: 2 } }));
    const r = settle({ walletValue: H(250), capitalIn: H(150), takenOut: 0n, hwm: 0n, minProfit: MIN, openPositions: 0 });
    expect(r.buyback).toBe(H(50));
    expect(r.costs).toBe(H(20));
    expect(r.stays).toBe(H(30));
  });
});
