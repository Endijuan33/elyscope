/**
 * Stable keys for refusal reasons, so the journal can be grouped (dry-run
 * report) and de-duplicated (one row per change, not one per loop). The
 * patterns follow the wording of src/sender.ts and of the agent's own
 * pre-checks in src/agent/risk-check.ts, which reuse that wording.
 */
const RISK_KEYS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^KILL/, 'kill switch'],
  [/^PAUSED/, 'paused'],
  [/^max open positions/, 'max open positions'],
  [/^max trades per day/, 'max trades per day'],
  [/^daily loss stop/, 'daily loss stop'],
  [/^drawdown stop/, 'drawdown stop'],
  [/above the cap/, 'max per trade'],
  [/under the [\d.]+ HYPE reserve/, 'gas reserve'],
  [/slippage cap|above the fresh quote/, 'slippage cap'],
  [/call post/, 'no call post'],
  [/^no capital recorded/, 'no capital recorded'],
  [/^equity unknown/, 'equity unknown'],
  [/HYPE\/USD price unknown/, 'price unknown'],
  [/outside the sane range/, 'price not sane'],
  [/above maxTradeHype/, 'max HYPE per trade'],
  [/^an? (open|parked) position already holds|^an earlier trade_buy/, 'one buy per token'],
];

/** The risk limit a refusal reason names, or null when it is not a risk-limit refusal. */
export function riskKey(reason: string | null | undefined): string | null {
  if (!reason) return null;
  for (const [re, key] of RISK_KEYS) if (re.test(reason)) return key;
  return null;
}

export const isRiskRefusal = (reason: string | null | undefined): boolean => riskKey(reason) !== null;

/** The reason with addresses, hashes and numbers blanked: equal for "the same refusal" across loops. */
export function stableReason(reason: string): string {
  return reason.replace(/0x[0-9a-fA-F]+/g, '0x').replace(/-?\d+(\.\d+)?/g, '#');
}
