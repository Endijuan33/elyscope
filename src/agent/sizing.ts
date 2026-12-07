/**
 * Trade sizing (phase 3a step d). Pure: no I/O.
 *
 * size = risk.maxTradeUsd x gate % converted to HYPE at the given price,
 * capped by what the wallet holds above the gas reserve and the gas the trade
 * and its exits need, and by the absolute risk.maxTradeHype cap. The send
 * function enforces both caps itself, with the same conversion (usdToWei), so a
 * size from here never exceeds what it allows.
 */
import { formatEther, parseEther } from 'viem';

export interface SizingInput {
  maxTradeUsd: number;
  /** From the builder gate: 100 for ok, smaller for weak or no GitHub. */
  sizePct: number;
  usdPerHype: number;
  balanceWei: bigint;
  gasReserveWei: bigint;
  /** Gas this trade and its later approve + sell need, kept free above the reserve. */
  gasHeadroomWei: bigint;
  /** Stay this far under the USD cap, in basis points (default 0). */
  marginBps?: number;
  /** Refuse sizes under this many USD (default 0). */
  minTradeUsd?: number;
  /** Absolute cap in HYPE wei (risk.maxTradeHype), whatever the price says. */
  maxTradeWei?: bigint;
}

export type Sizing =
  | {
      ok: true;
      sizeWei: bigint;
      sizeUsd: number;
      capUsd: number;
      capWei: bigint;
      availableWei: bigint;
      cappedBy: 'limit' | 'hype_cap' | 'balance';
      reason: string;
    }
  | { ok: false; reason: string };

const fmt = (wei: bigint): string => formatEther(wei);

/** USD -> HYPE wei, exactly as the send function converts its cap. Throws on a bad price. */
export function usdToWei(usd: number, usdPerHype: number): bigint {
  if (!(Number.isFinite(usdPerHype) && usdPerHype > 0)) throw new Error('bad HYPE/USD price');
  const hype = usd / usdPerHype;
  if (!(Number.isFinite(hype) && hype >= 0 && hype < 1e15)) throw new Error('USD amount out of range');
  return parseEther(hype.toFixed(18));
}

export function sizeBuy(i: SizingInput): Sizing {
  if (!(Number.isFinite(i.usdPerHype) && i.usdPerHype > 0)) {
    return { ok: false, reason: 'HYPE/USD price unknown: cannot size in USD' };
  }
  if (!(i.sizePct > 0)) return { ok: false, reason: 'size 0% from the builder gate' };
  if (!(i.maxTradeUsd > 0)) return { ok: false, reason: 'maxTradeUsd is not positive' };

  const capUsd = (i.maxTradeUsd * Math.min(i.sizePct, 100)) / 100;
  let capFull: bigint;
  try {
    capFull = usdToWei(capUsd, i.usdPerHype);
  } catch (e) {
    return { ok: false, reason: `cannot convert ${capUsd} USD to HYPE: ${(e as Error).message}` };
  }
  const margin = Math.max(0, Math.min(9_999, Math.round(i.marginBps ?? 0)));
  const usdCapWei = (capFull * BigInt(10_000 - margin)) / 10_000n;
  const hypeCapped = i.maxTradeWei !== undefined && i.maxTradeWei < usdCapWei;
  const capWei = hypeCapped ? i.maxTradeWei! : usdCapWei;

  const availableWei = i.balanceWei - i.gasReserveWei - i.gasHeadroomWei;
  if (availableWei <= 0n) {
    return {
      ok: false,
      reason: `balance ${fmt(i.balanceWei)} HYPE leaves nothing above the ${fmt(i.gasReserveWei)} HYPE gas reserve and ${fmt(i.gasHeadroomWei)} HYPE gas headroom`,
    };
  }
  const cappedBy: 'limit' | 'hype_cap' | 'balance' = capWei <= availableWei ? (hypeCapped ? 'hype_cap' : 'limit') : 'balance';
  const sizeWei = cappedBy === 'balance' ? availableWei : capWei;
  const sizeUsd = Number(formatEther(sizeWei)) * i.usdPerHype;
  const minUsd = i.minTradeUsd ?? 0;
  if (sizeWei <= 0n || sizeUsd < minUsd) {
    return { ok: false, reason: `size ${sizeUsd.toFixed(2)} USD is under the ${minUsd} USD minimum (capped by ${cappedBy})` };
  }
  return {
    ok: true,
    sizeWei,
    sizeUsd,
    capUsd,
    capWei,
    availableWei,
    cappedBy,
    reason:
      cappedBy === 'limit'
        ? `${fmt(sizeWei)} HYPE (${sizeUsd.toFixed(2)} USD): ${i.sizePct}% of the ${i.maxTradeUsd} USD max per trade`
        : cappedBy === 'hype_cap'
          ? `${fmt(sizeWei)} HYPE (${sizeUsd.toFixed(2)} USD): capped by the ${fmt(capWei)} HYPE max per trade`
          : `${fmt(sizeWei)} HYPE (${sizeUsd.toFixed(2)} USD): capped by the balance above the gas reserve`,
  };
}
