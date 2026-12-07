/** The copy candidate rules (src/copy/rules.ts). Pure. */
import { describe, expect, it } from 'vitest';
import { copyDecision, paidPrice, type CopyRuleInput } from '../../src/copy/rules.js';

const NOW = 1_796_700_000;
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const E18 = 10n ** 18n;

/** A buy of 1 HYPE for 1,000 tokens: 0.001 HYPE per token. */
const buy = (wallet: string, ago: number, quoteWei = E18, tokens = 1000n * E18) => ({ wallet, boughtAt: NOW - ago, quoteWei, tokenAmount: tokens });

const input = (over: Partial<CopyRuleInput> = {}): CopyRuleInput => ({
  token: '0xaaaa00000000000000000000000000000000000a',
  nowSec: NOW,
  buys: [buy(A, 30)],
  cfg: { minWallets: 1, maxAgeSec: 120, maxRunUpPct: 30 },
  alreadyBought: false,
  signal: { onchain_status: 'pass', builder_verdict: 'ok' },
  pricePaidNow: 0.0011,
  ...over,
});

describe('copyDecision', () => {
  it('a fresh buy of a followed wallet on an on-chain pass, price within the run-up limit: copy', () => {
    const d = copyDecision(input());
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.wallets).toEqual([A]);
    expect(d.runUpPct).toBeCloseTo(10);
    expect(d.newestAgeSec).toBe(30);
    expect(d.reason).toBe('Copy buy: following 1 top wallet (0x0000..00a1); newest buy 30 s ago, price 10.0% above their entry');
  });

  it('a buy older than maxAgeSec is not followed', () => {
    const d = copyDecision(input({ buys: [buy(A, 121)] }));
    expect(d).toMatchObject({ ok: false, stable: false, reason: 'Copy skip: 0 top wallets bought in the last 120 s (need 1)' });
  });

  it('minWallets counts distinct wallets: two buys of one wallet are one', () => {
    const cfg = { minWallets: 2, maxAgeSec: 120, maxRunUpPct: 30 };
    expect(copyDecision(input({ cfg, buys: [buy(A, 30), buy(A, 10)] })).ok).toBe(false);
    const d = copyDecision(input({ cfg, buys: [buy(A, 30), buy(B, 10)] }));
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.reason).toMatch(/^Copy buy: following 2 top wallets \(0x0000\.\.00a1, 0x0000\.\.00b2\)/);
  });

  it('never copies a token the agent already bought', () => {
    expect(copyDecision(input({ alreadyBought: true }))).toMatchObject({ ok: false, stable: true, reason: 'Copy skip: already bought this token: one buy per token' });
  });

  it('needs a stored on-chain PASS from the scanner', () => {
    expect(copyDecision(input({ signal: null }))).toMatchObject({ ok: false, stable: false, reason: 'Copy skip: no stored on-chain scan for this token' });
    expect(copyDecision(input({ signal: { onchain_status: 'refused', builder_verdict: null } }))).toMatchObject({
      ok: false,
      stable: true,
      reason: 'Copy skip: on-chain refused: only on-chain passes are copied',
    });
  });

  it('never copies a builder red flag, whoever bought it', () => {
    const d = copyDecision(input({ buys: [buy(A, 5), buy(B, 5)], signal: { onchain_status: 'pass', builder_verdict: 'red_flag' } }));
    expect(d).toMatchObject({ ok: false, stable: true, reason: 'Copy skip: builder red flag: never copied' });
  });

  it('refuses when the price ran more than maxRunUpPct above the lowest wallet entry', () => {
    // B paid 0.0008 per token: the run-up is measured from the lowest entry.
    const buys = [buy(A, 30), buy(B, 20, 8n * 10n ** 17n)];
    const d = copyDecision(input({ buys, pricePaidNow: 0.0011 }));
    expect(d).toMatchObject({ ok: false, stable: false });
    expect(d.reason).toBe("Copy skip: price is 37.5% above the top wallets' entry (limit 30%)");
    expect(copyDecision(input({ pricePaidNow: 0.0013 })).ok).toBe(true);
    expect(copyDecision(input({ pricePaidNow: 0.001301 })).ok).toBe(false);
  });

  it('an unknown price never passes', () => {
    expect(copyDecision(input({ pricePaidNow: null }))).toMatchObject({ ok: false, reason: 'Copy skip: no buy quote now: price unknown' });
    expect(copyDecision(input({ buys: [{ wallet: A, boughtAt: NOW - 5, quoteWei: null, tokenAmount: null }] })).ok).toBe(false);
  });
});

describe('paidPrice', () => {
  it('is HYPE per token, null for anything unknown or zero', () => {
    expect(paidPrice(E18, 1000n * E18)).toBeCloseTo(0.001);
    expect(paidPrice(null, E18)).toBeNull();
    expect(paidPrice(0n, E18)).toBeNull();
    expect(paidPrice(E18, 0n)).toBeNull();
  });
});
