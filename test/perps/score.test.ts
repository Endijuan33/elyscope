/**
 * The perps score (Glint's rules, src/perps/score.ts), the outcome math and
 * the paper simulation, on recorded Hyperliquid responses.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toCandle, type RawCandle } from '../../src/perps/api.js';
import { HOUR_MS, outcomeOf, signedMovePct, type Candle } from '../../src/perps/outcome.js';
import { simulatePaper, type PaperRules } from '../../src/perps/paper.js';
import { fundingFlips, scoreBand, scorePerps } from '../../src/perps/score.js';

const FIX = join(__dirname, '..', 'fixtures', 'perps');
const rawCandles = JSON.parse(readFileSync(join(FIX, 'candles-btc-1h.json'), 'utf8')) as RawCandle[];
const funding = JSON.parse(readFileSync(join(FIX, 'funding-btc.json'), 'utf8')) as Array<{ fundingRate: string; time: number }>;

describe('scorePerps (Glint)', () => {
  it('scores the recorded BTC hours and funding like Glint: gate, momentum, whale flow, direction', () => {
    const cs = rawCandles.map(toCandle).filter((c): c is Candle => c !== null);
    // The 25 closed hours before the last (still open) candle.
    const closed = cs.slice(-26, -1);
    const last = closed[closed.length - 1]!;
    const t24 = closed.slice(-24).reduce((s, c) => s + c.n!, 0);
    const r = scorePerps({ trades1h: last.n!, trades24h: t24, funding24h: funding.map((f) => Number(f.fundingRate)), price: last.c, price24hAgo: closed[0]!.c });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const raw = r.score.raw;
    // Glint's formulas, recomputed by hand from the same inputs.
    const baseline = t24 / 24;
    const ratioScore = Math.min(30, Math.max(0, Math.log(last.n! / baseline) / Math.log(4)) * 15);
    const volumeScore = Math.min(30, Math.log2(1 + last.n!) * 5);
    expect(raw.momentumBefore).toBe(Math.min(50, Math.round(ratioScore + volumeScore)));
    const move = (last.c - closed[0]!.c) / closed[0]!.c;
    expect(raw.whaleFlowBefore).toBe(Math.min(50, Math.round(Math.min(20, raw.flips24h * 8) + Math.min(30, Math.abs(move) * 200))));
    expect(r.score.total).toBe(r.score.momentum + r.score.whaleFlow);
  });

  it('refuses low volume (under 50 trades) and unknown inputs instead of reading them as 0', () => {
    const base = { trades1h: 400, trades24h: 4800, funding24h: [0.0000125], price: 100, price24hAgo: 95 };
    expect(scorePerps({ ...base, trades1h: 49 })).toEqual({ ok: false, reason: 'low volume: 49 trades in the last hour' });
    expect(scorePerps({ ...base, price24hAgo: NaN }).ok).toBe(false);
    expect(scorePerps({ ...base, funding24h: [] }).ok).toBe(false);
    expect(scorePerps({ ...base, trades24h: NaN }).ok).toBe(false);
  });

  it('direction: the 24 h move above 0.3% decides, funding breaks a flat tie, long x0.7 and short x1.1', () => {
    const base = { trades1h: 4000, trades24h: 24000, funding24h: [0.00001], price: 100, price24hAgo: 100 };
    const up = scorePerps({ ...base, price: 110 });
    const down = scorePerps({ ...base, price: 90 });
    const flatNeg = scorePerps({ ...base, funding24h: [-0.0001] });
    const flatPos = scorePerps({ ...base, funding24h: [0.0001] });
    const flat = scorePerps({ ...base, funding24h: [0.00001] });
    if (!up.ok || !down.ok || !flatNeg.ok || !flatPos.ok || !flat.ok) throw new Error('should score');
    expect(up.score.direction).toBe('long');
    expect(down.score.direction).toBe('short');
    expect(flatNeg.score.direction).toBe('long');
    expect(flatPos.score.direction).toBe('short');
    expect(flat.score.direction).toBeNull();
    // Same setup, 10% either way: the short scores higher (Glint's backtest handicap).
    expect(up.score.momentum).toBe(Math.round(up.score.raw.momentumBefore * 0.7));
    expect(down.score.momentum).toBe(Math.min(50, Math.round(down.score.raw.momentumBefore * 1.1)));
    expect(down.score.total).toBeGreaterThan(up.score.total);
  });

  it('counts funding sign flips, skipping zero rates', () => {
    expect(fundingFlips([0.1, 0, -0.1, -0.2, 0, 0.3])).toBe(2);
    expect(fundingFlips([0, 0, 0])).toBe(0);
  });

  it('bands', () => {
    expect([49, 50, 59, 60, 70, 80, 100].map(scoreBand)).toEqual(['below 50', '50-59', '50-59', '60-69', '70-79', '80+', '80+']);
  });
});

describe('outcome math', () => {
  const t0 = 1_796_000_400_000; // an hour edge
  const c = (h: number, o: number, hi: number, lo: number, cl: number): Candle => ({ t: t0 + h * HOUR_MS, o, h: hi, l: lo, c: cl });

  it('price at +1 h, +4 h, +24 h, best and worst move, signed for the side; unknown until known', () => {
    const cs = [c(0, 100, 103, 99, 102), c(1, 102, 104, 101, 103), c(2, 103, 104, 96, 97), c(3, 97, 99, 96, 98)];
    const now = t0 + 4 * HOUR_MS;
    const long = outcomeOf('long', 100, t0, cs, HOUR_MS, now);
    expect(long).toMatchObject({ price1h: 102, price4h: 98, price24h: null, move1hPct: 2, move4hPct: -2, maxFavPct: 4, maxAdvPct: -4, hit: null, done: false });
    const short = outcomeOf('short', 100, t0, cs, HOUR_MS, now);
    expect(short).toMatchObject({ move1hPct: -2, move4hPct: 2, maxFavPct: 4, maxAdvPct: -4 });
    expect(signedMovePct('short', 100, 95)).toBe(5);
  });

  it('a hit is +5% in favour within 24 h; 24 h without it is a miss', () => {
    const day = Array.from({ length: 24 }, (_, h) => c(h, 100, 101, 99, 100));
    const now = t0 + 25 * HOUR_MS;
    expect(outcomeOf('long', 100, t0, day, HOUR_MS, now)).toMatchObject({ hit: false, done: true, move24hPct: 0 });
    const withHit = day.map((x, i) => (i === 5 ? { ...x, h: 105.5 } : x));
    expect(outcomeOf('long', 100, t0, withHit, HOUR_MS, now).hit).toBe(true);
    expect(outcomeOf('short', 100, t0, withHit, HOUR_MS, now).hit).toBe(false);
  });
});

describe('paper simulation', () => {
  const t0 = 1_796_000_400_000;
  const rules: PaperRules = { notionalUsd: 30, leverage: 3, takeProfitPct: 10, stopLossPct: 5, maxHoldHours: 48, takerFeePct: 0.045 };
  const c = (h: number, hi: number, lo: number, cl: number): Candle => ({ t: t0 + h * HOUR_MS, o: 100, h: hi, l: lo, c: cl });

  it('a candle touching both the stop and the target counts as the stop (cautious)', () => {
    const r = simulatePaper('long', 100, t0, [c(0, 111, 94, 100)], HOUR_MS, [], rules, t0 + HOUR_MS);
    expect(r.exitReason).toBe('stop_loss');
    expect(r.exitPrice).toBe(95);
    // -5% of $30 = -1.50, fees 0.045% on 30 and on 28.5
    expect(r.pnlUsd).toBeCloseTo(-1.5 - 0.0135 - 0.012825, 3);
    expect(r.roePct).toBeCloseTo(((-1.5 - 0.0135 - 0.012825) / 10) * 100, 1);
  });

  it('take profit, funding paid by a long on positive rates, time exit, open stays unknown', () => {
    const fund = [{ time: t0 + HOUR_MS + 50, rate: 0.0001 }];
    const tp = simulatePaper('long', 100, t0, [c(0, 101, 99, 100), c(1, 111, 100, 110)], HOUR_MS, fund, rules, t0 + 3 * HOUR_MS);
    expect(tp.exitReason).toBe('take_profit');
    expect(tp.fundingUsd).toBeCloseTo(0.0001 * 0.3 * 100, 6);
    const short = simulatePaper('short', 100, t0, [c(0, 101, 99, 100), c(1, 111, 100, 110)], HOUR_MS, fund, rules, t0 + 3 * HOUR_MS);
    expect(short.exitReason).toBe('stop_loss');
    const open = simulatePaper('long', 100, t0, [c(0, 101, 99, 100)], HOUR_MS, [], rules, t0 + HOUR_MS);
    expect(open).toMatchObject({ closed: false, pnlUsd: null, roePct: null });
    const two = Array.from({ length: 48 }, (_, h) => c(h, 101, 99, 100.5));
    expect(simulatePaper('long', 100, t0, two, HOUR_MS, [], rules, t0 + 49 * HOUR_MS)).toMatchObject({ closed: true, exitReason: 'time', exitPrice: 100.5 });
  });
});
