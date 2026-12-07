/** Display helpers for amounts. Never use these for stored or posted numbers: those keep exact decimals. */
import { formatEther } from 'viem';

/**
 * A human-readable 18-decimal amount: thousands separators and at most `dp`
 * decimals (rounded down, trailing zeros trimmed). Below 1, `dp` counts the
 * significant digits after the leading zeros, so 0.0000123456 stays 0.00001234.
 */
export function fmtAmount(wei: bigint, dp = 4): string {
  const neg = wei < 0n;
  const [int = '0', frac = ''] = formatEther(neg ? -wei : wei).split('.');
  const intPart = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let decimals: string;
  if (int === '0') {
    const lead = frac.match(/^0*/)?.[0] ?? '';
    decimals = (lead + frac.slice(lead.length, lead.length + dp)).replace(/0+$/, '');
  } else {
    decimals = frac.slice(0, dp).replace(/0+$/, '');
  }
  return `${neg ? '-' : ''}${intPart}${decimals ? `.${decimals}` : ''}`;
}
