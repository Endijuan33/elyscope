/**
 * Hyperliquid order wire format (pure), following the official Python SDK:
 * - numbers go on the wire as strings: float_to_wire rounds to 8 decimals and
 *   drops trailing zeros ("1670.1", "0.0147", "100");
 * - a perp price has at most 5 significant figures and at most
 *   (6 - szDecimals) decimals (the SDK's _slippage_price rounding);
 * - a size is rounded to the asset's szDecimals;
 * - the keys keep the SDK's order, since the signature hashes the msgpack bytes.
 */

export function floatToWire(x: number): string {
  if (!Number.isFinite(x)) throw new Error('not a finite number');
  const rounded = x.toFixed(8);
  if (Math.abs(Number(rounded) - x) >= 1e-12) throw new Error(`float_to_wire causes rounding: ${x}`);
  let s = rounded.includes('.') ? rounded.replace(/0+$/, '').replace(/\.$/, '') : rounded;
  if (s === '-0') s = '0';
  return s;
}

/** A perp price the exchange accepts: 5 significant figures, at most 6 - szDecimals decimals. */
export function roundPerpPrice(px: number, szDecimals: number): number {
  if (!(px > 0)) throw new Error('price must be positive');
  const sig = Number(px.toPrecision(5));
  const dec = Math.max(0, 6 - szDecimals);
  return Number(sig.toFixed(dec));
}

/** Rounds a size down to szDecimals (never above what was asked). */
export function roundSizeDown(sz: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Math.floor(sz * f + 1e-9) / f;
}

export type Tif = 'Ioc' | 'Gtc' | 'Alo';

export interface LimitOrderWire {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: { limit: { tif: Tif } };
  c?: string;
}

export interface TriggerOrderWire {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: { trigger: { isMarket: boolean; triggerPx: string; tpsl: 'tp' | 'sl' } };
  c?: string;
}

export type OrderWire = LimitOrderWire | TriggerOrderWire;

export function limitOrderWire(asset: number, isBuy: boolean, px: number, sz: number, reduceOnly: boolean, tif: Tif, cloid?: string): LimitOrderWire {
  const w: LimitOrderWire = { a: asset, b: isBuy, p: floatToWire(px), s: floatToWire(sz), r: reduceOnly, t: { limit: { tif } } };
  if (cloid) w.c = cloid;
  return w;
}

/**
 * A trigger order (stop loss 'sl' or take profit 'tp'). isMarket: true executes
 * as a market order when triggered; the limit price p is then the worst price
 * accepted (the SDK passes a slippage-adjusted price).
 */
export function triggerOrderWire(asset: number, isBuy: boolean, limitPx: number, sz: number, triggerPx: number, tpsl: 'tp' | 'sl'): TriggerOrderWire {
  return {
    a: asset,
    b: isBuy,
    p: floatToWire(limitPx),
    s: floatToWire(sz),
    r: true,
    t: { trigger: { isMarket: true, triggerPx: floatToWire(triggerPx), tpsl } },
  };
}

export function orderAction(orders: OrderWire[], grouping: 'na' | 'normalTpsl' | 'positionTpsl' = 'na') {
  return { type: 'order' as const, orders, grouping };
}

export function cancelAction(cancels: Array<{ a: number; o: number }>) {
  return { type: 'cancel' as const, cancels };
}

export function updateLeverageAction(asset: number, isCross: boolean, leverage: number) {
  return { type: 'updateLeverage' as const, asset, isCross, leverage };
}
