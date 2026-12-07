import { describe, expect, it } from 'vitest';
import { parseEther } from 'viem';
import { fmtAmount } from '../src/units.js';

describe('fmtAmount', () => {
  it('groups thousands and keeps at most 4 decimals, rounded down', () => {
    expect(fmtAmount(parseEther('1520663.453206122210532078'))).toBe('1,520,663.4532');
  });
  it('keeps significant digits below 1', () => {
    expect(fmtAmount(parseEther('0.15540644794792822'))).toBe('0.1554');
    expect(fmtAmount(parseEther('0.0000123456'))).toBe('0.00001234');
  });
  it('trims trailing zeros and handles whole numbers, zero and negatives', () => {
    expect(fmtAmount(parseEther('2.5'))).toBe('2.5');
    expect(fmtAmount(parseEther('1000'))).toBe('1,000');
    expect(fmtAmount(0n)).toBe('0');
    expect(fmtAmount(-parseEther('0.35'))).toBe('-0.35');
  });
});
