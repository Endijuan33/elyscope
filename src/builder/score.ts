/**
 * Builder verdict and score from the builder checks. Pure.
 *   red_flag  any red flag (the score is capped low, stars never lift it)
 *   ok        score >= 60: real-looking builder evidence
 *   weak      some evidence, but thin
 * ('none' and 'unknown' are decided before any check runs and carry no score.)
 * The score counts verified passes only: sum(weight x quality) over the checks
 * that apply, as a share of their weights.
 */
import { BUILDER_ORDER, BUILDER_RULES, BUILDER_WEIGHTS, type BuilderCheckName, type BuilderChecks } from './checks.js';

export type BuilderVerdict = 'ok' | 'weak' | 'none' | 'unknown' | 'red_flag';

export const BUILDER_SCORE = { ok: 60, redFlagCap: 20 } as const;

/**
 * Shown first when the repo looks fine but nothing ties it to this token: the
 * score then describes a repo, not yet this token's builder (a copycat of a
 * real project points at the real repo and gets the real repo's score).
 */
export const UNCONFIRMED_REASON = 'not confirmed: neither the repo nor its website names this token';

/** Reasons shown first for a non-red result: who built it, how, since when. */
const LEAD: readonly BuilderCheckName[] = ['contributors', 'commits', 'age', 'fork', 'activity', 'readme', 'ci'];

export function scoreBuilder(checks: BuilderChecks): { verdict: 'ok' | 'weak' | 'red_flag'; score: number; reasons: string[] } {
  let got = 0;
  let possible = 0;
  for (const name of BUILDER_ORDER) {
    const c = checks[name];
    if (c.pass === null) continue;
    possible += BUILDER_WEIGHTS[name];
    if (c.pass) got += BUILDER_WEIGHTS[name] * (c.quality ?? 1);
  }
  const raw = possible > 0 ? Math.round((got / possible) * 100) : 0;
  const red = BUILDER_ORDER.filter((n) => checks[n].red);
  if (red.length) {
    return { verdict: 'red_flag', score: Math.min(raw, BUILDER_SCORE.redFlagCap), reasons: red.map((n) => checks[n].reason) };
  }
  const positives = LEAD.filter((n) => checks[n].pass === true && !(n === 'fork' && checks[n].reason === 'not a fork')).map(
    (n) => checks[n].reason,
  );
  const negatives = BUILDER_ORDER.filter((n) => checks[n].pass === false && n !== 'popularity' && n !== 'signed').map((n) => checks[n].reason);
  const link = (checks.matches.value as { tokenLink?: unknown } | null)?.tokenLink;
  const unconfirmed = BUILDER_RULES.requireTokenAck && checks.matches.pass === true && link === 'claimed' ? [UNCONFIRMED_REASON] : [];
  return { verdict: raw >= BUILDER_SCORE.ok ? 'ok' : 'weak', score: raw, reasons: [...unconfirmed, ...positives.slice(0, 3), ...negatives].slice(0, 6) };
}
