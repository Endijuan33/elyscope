/**
 * One human line per token for `pnpm scan`:
 *   PASS 82 $SYM 0xabcd..ef12: passed: 34 holders, top10 31%, ... | builder ok 72: 4 contributors, ...
 *   REFUSED $SYM 0xabcd..ef12: bundles 41% (3 wallets)
 *   SKIP $SYM 0xabcd..ef12: anti-snipe window open
 * Text from outside (names, symbols) is cleaned: no control characters, no em
 * or en dashes, capped length.
 */
import type { BuilderOutcome } from '../builder/index.js';
import { shortAddr } from './checks.js';
import type { ScanStatus } from './score.js';

/** Removes control characters and em/en dashes, collapses whitespace, caps the length. */
export function clean(text: string, max = 400): string {
  const s = text
    .replace(/[\u2012-\u2015]/g, '-')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

export function builderPart(b: BuilderOutcome | null | undefined): string | null {
  if (!b) return null;
  if (b.verdict === 'none') return 'no builder evidence';
  const head = b.score === null ? `builder ${b.verdict}` : `builder ${b.verdict} ${b.score}`;
  const why = b.reasons.slice(0, 2).join(', ');
  return why ? `${head}: ${why}` : head;
}

export function formatScanLine(o: {
  status: ScanStatus;
  score: number;
  symbol: string | null;
  token: string;
  summary: string;
  reasons: readonly string[];
  builder?: BuilderOutcome | null;
}): string {
  const sym = `$${clean(o.symbol ?? '?', 16).replace(/\s/g, '_')}`;
  const addr = shortAddr(o.token);
  let line: string;
  if (o.status === 'pass') line = `PASS ${o.score} ${sym} ${addr}: ${o.summary}`;
  else line = `${o.status === 'refused' ? 'REFUSED' : 'SKIP'} ${sym} ${addr}: ${o.reasons.join(', ')}`;
  const b = builderPart(o.builder);
  return clean(b ? `${line} | ${b}` : line, 600);
}
