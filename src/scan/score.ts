/**
 * Turns the checks of one scan into a status, a 0-100 score and short human
 * reasons. Pure.
 *
 * Status, first match wins:
 *   refused  a hard failure (bundles, concentration, fee tier, quote, hook,
 *            tax, a sell that reverts or loses far more than the fees)
 *   refused  a pending failure (few holders, thin liquidity, not sellable yet,
 *            market cap already above 3x the launch) that is still there
 *            when the rescan window has closed
 *   skip     a pending failure or an unknown input: rescanned while young
 *   pass     every check passed
 * Unknown never counts as a pass. The score only counts verified passes:
 * each check adds weight x quality when it passed and nothing otherwise.
 */
import { CHECK_ORDER, type CheckName, type Checks } from './checks.js';
import { CHECK_WEIGHTS, SCAN_RULES } from './rules.js';

export type ScanStatus = 'pass' | 'refused' | 'skip';

export interface ScanVerdict {
  status: ScanStatus;
  score: number;
  reasons: string[];
}

/** The key numbers a pass shows, in this order. */
const PASS_REASONS: readonly CheckName[] = ['holders', 'top10', 'creator', 'bundles', 'entry', 'liquidity', 'feeTier'];

export function computeScore(checks: Checks): number {
  let total = 0;
  for (const name of CHECK_ORDER) {
    const c = checks[name];
    if (c.pass === true) total += CHECK_WEIGHTS[name] * (c.quality ?? 1);
  }
  return Math.max(0, Math.min(100, Math.round(total)));
}

const windowLabel = (): string => {
  const s = SCAN_RULES.rescanWindowSec;
  return s % 3600 === 0 ? `${s / 3600}h` : `${Math.round(s / 60)}m`;
};

export function aggregate(checks: Checks, opts: { windowOpen: boolean }): ScanVerdict {
  const score = computeScore(checks);
  const by = (f: (n: CheckName) => boolean): CheckName[] => CHECK_ORDER.filter(f);
  const hard = by((n) => checks[n].pass === false && !checks[n].pending);
  const pending = by((n) => checks[n].pass === false && !!checks[n].pending);
  const unknowns = by((n) => checks[n].pass === null);
  const reason = (n: CheckName): string => checks[n].reason;

  if (hard.length) return { status: 'refused', score, reasons: hard.map(reason) };
  if (pending.length && !opts.windowOpen) {
    return { status: 'refused', score, reasons: pending.map((n) => `${reason(n)} ${windowLabel()} after launch`) };
  }
  if (pending.length || unknowns.length) {
    const shown = [...pending, ...unknowns.filter((n) => !checks[n].notRun)];
    return { status: 'skip', score, reasons: (shown.length ? shown : unknowns).map(reason) };
  }
  return { status: 'pass', score, reasons: PASS_REASONS.map(reason) };
}

const WORD: Record<ScanStatus, string> = { pass: 'passed', refused: 'refused', skip: 'skip' };

/** "passed: 34 holders, top10 31%, ..." / "refused: bundles 41% (3 wallets)" / "skip: anti-snipe window open". */
export function summaryLine(status: ScanStatus, reasons: readonly string[]): string {
  return `${WORD[status]}: ${reasons.join(', ')}`;
}
