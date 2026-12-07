/**
 * The trading agent service (phase 3). Runs the agent loop every 10 s, never
 * crashes (every error is logged and the loop goes on), writes the
 * 'agent:heartbeat' kv row after every loop (the web terminal's DRY RUN / LIVE
 * and staleness come from it), and logs a one-line status every minute.
 *
 * Dry-run unless DRY_RUN=false at start AND in .env at the moment of sending
 * AND no KILL file (the send function decides, per transaction). Holds only
 * the AGENT key, and only when started with ELYSCOPE_KEY_ROLES=AGENT
 * (`pnpm agent`); in dry-run it needs no key at all.
 *
 *   pnpm agent
 */
import { clearDisabledExits } from '../agent/exit-loop.js';
import { agentStatus, tick, writeHeartbeat } from '../agent/loop.js';
import { AGENT_PARAMS } from '../agent/params.js';
import { startCopyBackground } from '../copy/background.js';
import { config } from '../config.js';
import { heldRoles } from '../env.js';
import { errMsg, logger } from '../log.js';
import { loadRisk } from '../risk.js';
import { liveAllowedNow } from '../sender.js';

const log = logger('agent');

let stopping = false;
let wake: (() => void) | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      wake = null;
      resolve();
    }, ms);
    wake = () => {
      clearTimeout(t);
      wake = null;
      resolve();
    };
  });
}

function stop(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info('stopping after the current loop', { signal });
  wake?.();
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('unhandledRejection', (e) => log.error('unhandled rejection', { error: errMsg(e) }));
process.on('uncaughtException', (e) => log.error('uncaught exception', { error: errMsg(e) }));

async function logStatus(): Promise<void> {
  try {
    const s = await agentStatus();
    log.info(s.line, { status: s });
  } catch (e) {
    log.error('status failed', { error: errMsg(e) });
  }
}

async function main(): Promise<void> {
  log.info('agent starting', {
    mode: liveAllowedNow() ? 'live' : 'dry-run',
    dryRunAtStart: config.dryRun,
    agent: config.wallets.AGENT ?? null,
    heldRoles: heldRoles(),
    loopMs: AGENT_PARAMS.loopMs,
  });
  try {
    // An exit started under an older config is never finished by a rule that is now off.
    const cleared = clearDisabledExits(loadRisk().exits);
    if (cleared > 0) log.warn('unfinished exits cleared on start', { cleared });
  } catch (e) {
    log.error('clearing unfinished exits failed', { error: errMsg(e) });
  }
  // Copy trading: hourly smart wallet discovery and, while copyTrade is on, the wallet watcher.
  // Read-only background work; it never sends and never blocks this loop.
  const copyBg = startCopyBackground(() => stopping);
  let lastStatus = 0;
  let lastState = '';
  while (!stopping) {
    const started = Date.now();
    let lastError: string | null = null;
    try {
      const r = await tick();
      lastError = r.lastError;
      if (r.state !== lastState) {
        log.info('agent state', { state: r.state, note: r.note ?? null });
        lastState = r.state;
      }
      if (r.buys?.bought || r.copy?.bought || r.exits?.sold) log.info('agent loop', { ...r });
    } catch (e) {
      lastError = errMsg(e);
      log.error('agent loop failed', { error: lastError });
    }
    try {
      // The web terminal reads the agent's real mode from this row (stale after 2 minutes).
      writeHeartbeat(lastError);
    } catch (e) {
      log.error('heartbeat write failed', { error: errMsg(e) });
    }
    if (Date.now() - lastStatus >= AGENT_PARAMS.statusEveryMs) {
      lastStatus = Date.now();
      await logStatus();
    }
    if (stopping) break;
    await sleep(Math.max(0, AGENT_PARAMS.loopMs - (Date.now() - started)));
  }
  await copyBg.stopped;
  log.info('agent stopped');
}

main().catch((e) => {
  // main() itself catches every loop error; this only reports a failure to start.
  log.error('agent failed to start', { error: errMsg(e) });
  process.exitCode = 1;
});
