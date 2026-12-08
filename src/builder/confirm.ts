/**
 * Late confirmation (owner decision 2026-12-08, "strict + late confirmation").
 *
 * The agent buys only a token its project confirms: the repo or the project's
 * own website names the token address or the wallet that launched it
 * (BUILDER_RULES.requireTokenAck, src/builder/checks.ts). Most real teams do not
 * publish the address at launch time, so a pass whose builder check is "ok but
 * not confirmed" (evidence.tokenLink 'claimed') is re-checked here every
 * risk.builders.confirmEveryMin for risk.builders.confirmWindowHours after the
 * launch. The scanner process runs the pass (src/scan/watcher.ts).
 *
 * One re-check:
 *   1. the builder check again on the token's current links (nothing stored
 *      yet), with GitHub answers revalidated instead of read from the 6 h cache
 *   2. still not confirmed, or the check could not finish: nothing changes but
 *      the note; tried again next time while the window is open
 *   3. a red flag now (for example the real project's website names another
 *      contract): stored, and the re-checks end. Never bought.
 *   4. confirmed by the project: a FRESH on-chain re-check first (the scanner's
 *      own full scan: pool facts, entry line, holders, liquidity, sell test).
 *        pass     the fresh scan and the builder result are stored together and
 *                 confirmed_at is set: the agent's buy window (5 minutes) counts
 *                 from this moment (src/agent/signals.ts), and every other buy
 *                 gate still applies, in the agent and in src/sender.ts
 *        refused  the builder result is stored (the project did confirm), the
 *                 stored pass is left as it was, confirmed_at stays empty: no buy
 *        skip     an unknown or pending input: nothing stored, tried again next
 *                 time while the window is open
 * Read-only on chain: no key, no transaction, nothing posted (the poster posts
 * the confirmation, src/posting/loop.ts). Never throws.
 */
import { db, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { confirmationOf, isUnconfirmedOk, UNCONFIRMED_OK_SQL } from '../posting/signal-view.js';
import { buildersConfig, loadRisk, type BuildersConfig } from '../risk.js';
import { scanToken, type ScanOutcome } from '../scan/scanner.js';
import { auditScan, getSignal, saveScan } from '../scan/store.js';
import { githubState, withGithubFreshness } from './github.js';
import { builderAttempts, checkStoredToken, storeBuilderResult, type BuilderResult } from './index.js';

const log = logger('builder.confirm');

export const CONFIRM_RULES = {
  /** Tokens re-checked per pass, so the scanner's new launches never wait long. */
  perPass: 2,
  /** How often the scanner looks for due re-checks (each token: risk.builders.confirmEveryMin). */
  passEverySec: 60,
  /** No re-check while the GitHub token has fewer requests left this hour: new checks come first. */
  minGithubRemaining: 1000,
  /** Cached GitHub answers older than this are revalidated during a re-check (a 304 costs no rate limit). */
  githubFreshSec: 60,
} as const;

export interface ConfirmWindow {
  /** Seconds after the launch the re-checks run; 0 = off. */
  windowSec: number;
  /** Seconds between two re-checks of one token. */
  everySec: number;
}

export function confirmWindow(cfg: Pick<BuildersConfig, 'confirmWindowHours' | 'confirmEveryMin'>): ConfirmWindow {
  return { windowSec: Math.round(cfg.confirmWindowHours * 3600), everySec: Math.round(cfg.confirmEveryMin * 60) };
}

export interface DueConfirm {
  token: string;
  /** The launch time (else the first pass): the window counts from it. */
  startAt: number;
  checks: number;
}

/**
 * Passes whose builder check is ok but not confirmed by the project, launched
 * inside the window, whose last check (first check or re-check) is at least
 * everySec old: least recently checked first.
 */
export function confirmDue(nowSec: number, w: ConfirmWindow, limit: number): DueConfirm[] {
  if (w.windowSec <= 0 || limit <= 0) return [];
  return db()
    .prepare(
      `select s.token as token, coalesce(l.launched_at, s.first_pass_at, s.scanned_at) as startAt, coalesce(s.confirm_checks, 0) as checks
       from signals s left join launches l on l.token = s.token
       where s.first_pass_at >= @windowStart
         and s.onchain_status = 'pass'
         and ${UNCONFIRMED_OK_SQL}
         and coalesce(s.confirm_state, 'waiting') = 'waiting'
         and coalesce(l.launched_at, s.first_pass_at, s.scanned_at) >= @windowStart
         and coalesce(s.confirm_checked_at, s.builder_checked_at, 0) <= @dueAt
       order by coalesce(s.confirm_checked_at, s.builder_checked_at, 0) asc, s.token asc
       limit @limit`,
    )
    .all({ windowStart: nowSec - w.windowSec, dueAt: nowSec - w.everySec, limit }) as DueConfirm[];
}

export interface ConfirmDeps {
  /** The builder check on the token's current links; stores nothing. */
  builder(token: string, nowSec: number): Promise<BuilderResult>;
  /** A fresh full on-chain scan of the stored pass; stores nothing. */
  onchain(token: string, nowSec: number): Promise<ScanOutcome>;
}

export const defaultConfirmDeps: ConfirmDeps = {
  builder: (token, nowSec) => withGithubFreshness(CONFIRM_RULES.githubFreshSec, () => checkStoredToken(token, { nowSec })),
  onchain: (token, nowSec) => scanToken(token, { fresh: true, nowSec }),
};

export type ConfirmResult = 'confirmed' | 'waiting' | 'onchain_failed' | 'red_flag' | 'skipped';

export interface ConfirmOutcome {
  token: string;
  result: ConfirmResult;
  note: string;
}

function mark(token: string, state: string, note: string, at: number): void {
  db()
    .prepare(
      `update signals set confirm_state = ?, confirm_checked_at = ?, confirm_checks = coalesce(confirm_checks, 0) + 1, confirm_note = ? where token = ?`,
    )
    .run(state, at, note.slice(0, 300), token);
}

/** One late-confirmation re-check of one token (see the header). Never throws. */
export async function confirmToken(tokenIn: string, w: ConfirmWindow, deps: ConfirmDeps = defaultConfirmDeps, nowSec: number = now()): Promise<ConfirmOutcome> {
  const token = tokenIn.toLowerCase();
  const out = (result: ConfirmResult, note: string): ConfirmOutcome => ({ token, result, note });
  const sig = getSignal(token);
  if (!sig || sig.onchain_status !== 'pass' || !isUnconfirmedOk(sig.builder_verdict, sig.builder_facts) || (sig.confirm_state ?? 'waiting') !== 'waiting') {
    return out('skipped', 'not an unconfirmed pass any more');
  }
  const again = `tried again in ${Math.round(w.everySec / 60)} min`;
  const waiting = (note: string): ConfirmOutcome => {
    mark(token, 'waiting', note, nowSec);
    return out('waiting', note);
  };

  let r: BuilderResult;
  try {
    r = await deps.builder(token, nowSec);
  } catch (e) {
    return waiting(`re-check failed (${errMsg(e)}): ${again}`);
  }
  const o = r.outcome;
  const attempts = builderAttempts(sig.builder_facts) + 1;

  if (o.verdict === 'red_flag') {
    const note = `re-check found a red flag: ${o.reasons[0] ?? 'see the builder check'}. Never bought.`;
    db().transaction(() => {
      storeBuilderResult(token, r, nowSec, attempts);
      mark(token, 'red_flag', note, nowSec);
    }).immediate();
    log.info('late re-check: red flag', { token, reason: o.reasons[0] ?? null });
    return out('red_flag', note);
  }
  if (o.retryable || o.verdict === 'unknown' || o.verdict === 'none') {
    return waiting(`re-check could not finish (${o.reasons[0] ?? o.verdict}): ${again}`);
  }
  if (confirmationOf(r.facts) !== 'confirmed') {
    return waiting(`not confirmed by the project yet (neither the repo nor its website names this token): ${again}`);
  }

  // Confirmed by the project. The on-chain pass is from the first scan: read it again before any buy.
  let scan: ScanOutcome;
  try {
    scan = await deps.onchain(token, nowSec);
  } catch (e) {
    return waiting(`confirmed by the project; the fresh on-chain re-check failed to run (${errMsg(e)}): ${again}`);
  }
  const record = {
    token,
    name: scan.name,
    symbol: scan.symbol,
    at: nowSec,
    status: scan.status,
    score: scan.score,
    reasons: scan.reasons,
    checks: scan.checks ?? ({} as never),
    raw: { ...(scan.raw ?? {}), lateConfirm: true },
  };

  if (scan.status === 'pass' && scan.checks) {
    const note = `confirmed by the project (${(r.facts.evidence as { strongWhy?: string[] } | undefined)?.strongWhy?.[0] ?? 'the token is named'}); fresh on-chain re-check passed, score ${scan.score}`;
    db().transaction(() => {
      saveScan(record);
      storeBuilderResult(token, r, nowSec, attempts);
      db().prepare('update signals set confirmed_at = coalesce(confirmed_at, ?) where token = ?').run(nowSec, token);
      mark(token, 'confirmed', note, nowSec);
    }).immediate();
    log.info('confirmed by the project: buy window open', { token, onchainScore: scan.score });
    return out('confirmed', note);
  }
  if (scan.status === 'refused') {
    const note = `confirmed by the project, but the fresh on-chain re-check refused it (${scan.reasons.slice(0, 2).join('; ')}): no buy`;
    db().transaction(() => {
      if (scan.checks) auditScan(record);
      storeBuilderResult(token, r, nowSec, attempts);
      mark(token, 'onchain_failed', note, nowSec);
    }).immediate();
    log.info('confirmed by the project, on-chain re-check refused', { token, reasons: scan.reasons.slice(0, 3) });
    return out('onchain_failed', note);
  }
  return waiting(`confirmed by the project; the fresh on-chain re-check is not decided yet (${scan.reasons.slice(0, 2).join('; ') || 'unknown'}): ${again}`);
}

export interface ConfirmPassResult {
  checked: number;
  confirmed: number;
  skipped: string | null;
}

let running = false;

/** Re-checks up to CONFIRM_RULES.perPass due tokens. Never throws. */
export async function runConfirmPass(deps: ConfirmDeps = defaultConfirmDeps, nowSec: number = now()): Promise<ConfirmPassResult> {
  const res: ConfirmPassResult = { checked: 0, confirmed: 0, skipped: null };
  if (running) return { ...res, skipped: 'already running' };
  running = true;
  try {
    let w: ConfirmWindow;
    try {
      w = confirmWindow(buildersConfig(loadRisk()));
    } catch (e) {
      return { ...res, skipped: `risk config invalid: ${errMsg(e)}` };
    }
    if (w.windowSec <= 0) return { ...res, skipped: 'off (confirmWindowHours is 0)' };
    const gh = githubState();
    if (gh.lastRemaining !== null && gh.lastRemaining < CONFIRM_RULES.minGithubRemaining) return { ...res, skipped: `github budget low (${gh.lastRemaining} left this hour)` };
    if (Date.now() < gh.pausedUntilMs) return { ...res, skipped: 'github paused (rate limit)' };
    for (const d of confirmDue(nowSec, w, CONFIRM_RULES.perPass)) {
      const o = await confirmToken(d.token, w, deps, nowSec);
      if (o.result !== 'skipped') res.checked += 1;
      if (o.result === 'confirmed') res.confirmed += 1;
    }
    return res;
  } catch (e) {
    log.error('confirmation pass failed', { error: errMsg(e) });
    return { ...res, skipped: `error: ${errMsg(e)}` };
  } finally {
    running = false;
  }
}

/** Tests only. */
export function resetConfirmStateForTest(): void {
  running = false;
}
