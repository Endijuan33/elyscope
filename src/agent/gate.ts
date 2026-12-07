/**
 * The GitHub / builder buy gate (phase 3a step c). Pure: no I/O.
 *
 *   red_flag      never buys; no flag can override it
 *   none, unknown no buy, unless risk.buyWithoutGithub, then risk.noGithubSizePct of the max size
 *   weak          risk.weakBuilderSizePct of the max size
 *   ok            100%
 *   missing       wait: never buy before the builder check is stored
 *
 * The send function enforces the same gate again (src/sender.ts checkTradeBuy).
 */
import type { Risk } from '../risk.js';

export const BUILDER_VERDICTS = ['ok', 'weak', 'none', 'unknown', 'red_flag'] as const;
export type BuilderVerdict = (typeof BUILDER_VERDICTS)[number];

export type GateRisk = Pick<Risk, 'buyWithoutGithub' | 'noGithubSizePct' | 'weakBuilderSizePct'>;

export type GateDecision =
  | { buy: true; verdict: BuilderVerdict; sizePct: number; cut: boolean; reason: string }
  | { buy: false; verdict: BuilderVerdict | null; wait: boolean; reason: string };

export function isBuilderVerdict(v: unknown): v is BuilderVerdict {
  return typeof v === 'string' && (BUILDER_VERDICTS as readonly string[]).includes(v);
}

function sized(verdict: BuilderVerdict, pct: number, why: string): GateDecision {
  if (!(pct > 0)) {
    return { buy: false, verdict, wait: false, reason: `builder ${verdict}: size is 0% (${why}), no buy` };
  }
  const sizePct = Math.min(pct, 100);
  return {
    buy: true,
    verdict,
    sizePct,
    cut: sizePct < 100,
    reason: sizePct < 100 ? `builder ${verdict}: size cut to ${sizePct}% (${why})` : `builder ${verdict}: full size (${why})`,
  };
}

export function builderGate(verdict: string | null | undefined, risk: GateRisk): GateDecision {
  if (verdict === null || verdict === undefined || verdict === '') {
    return { buy: false, verdict: null, wait: true, reason: 'waiting for the builder check: never buy before it is stored' };
  }
  if (!isBuilderVerdict(verdict)) {
    return { buy: false, verdict: null, wait: false, reason: `unrecognized builder verdict "${verdict}": no buy` };
  }
  switch (verdict) {
    case 'red_flag':
      return { buy: false, verdict, wait: false, reason: 'builder red_flag: never buy' };
    case 'none':
    case 'unknown':
      if (!risk.buyWithoutGithub) {
        return { buy: false, verdict, wait: false, reason: `builder ${verdict}: no buy while buyWithoutGithub is off` };
      }
      return sized(verdict, risk.noGithubSizePct, 'buyWithoutGithub is on, noGithubSizePct');
    case 'weak':
      return sized(verdict, risk.weakBuilderSizePct, 'weakBuilderSizePct');
    case 'ok':
      return { buy: true, verdict, sizePct: 100, cut: false, reason: 'builder ok: full size' };
  }
}
