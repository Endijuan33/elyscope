/**
 * Poster service (`pnpm poster`): holds no wallet key.
 *
 * - every 15 s: new passing signals -> publish('signal'), then the Hyperliquid
 *   signals (src/hl, Telegram only, signals only, never traded) under the same
 *   hourly limit, and data/signals.json rewritten when the signals changed;
 * - Telegram long polling: /start /stop /help for anyone (the public signal
 *   bot), and the owner commands (/pause /resume /kill /approve /status);
 * - every 2 s: pending subscriber broadcasts are sent (also the ones queued by
 *   the agent or the jobs, or left behind by a restart). Not in POST_DRY_RUN.
 *
 * The loops log errors and keep going; the process never exits on its own.
 */
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import { drainBroadcasts } from '../posting/broadcast.js';
import { pollCommandsOnce } from '../posting/commands.js';
import { postPendingSignals } from '../posting/loop.js';
import { postPendingHlSignals } from '../hl/post.js';
import { botConfigured } from '../posting/telegram.js';
import { syncSignalsFile } from '../web/signals-file.js';

const log = logger('poster');
const SIGNAL_EVERY_MS = 15_000;
const BROADCAST_EVERY_MS = 2_000;

const stop = new AbortController();
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    if (stop.signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    stop.signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

async function signalLoop(): Promise<void> {
  while (!stop.signal.aborted) {
    try {
      const r = await postPendingSignals();
      if (r.posted || r.stoppedBy) log.info('signal pass', { ...r });
    } catch (err) {
      log.error('signal pass failed', { error: errMsg(err) });
    }
    try {
      const r = await postPendingHlSignals();
      if (r.posted || (r.stoppedBy && r.stoppedBy !== 'paused')) log.info('hyperliquid signal pass', { ...r });
    } catch (err) {
      log.error('hyperliquid signal pass failed', { error: errMsg(err) });
    }
    try {
      if (syncSignalsFile()) log.debug('data/signals.json written');
    } catch (err) {
      log.error('data/signals.json write failed', { error: errMsg(err) });
    }
    await sleep(SIGNAL_EVERY_MS);
  }
}

async function commandLoop(): Promise<void> {
  if (!botConfigured()) {
    log.warn('TELEGRAM_BOT_TOKEN is not set: the bot (subscribers and owner commands) is off');
    return;
  }
  if (!config.telegram.ownerId) log.warn('TELEGRAM_OWNER_ID is not set: owner commands are ignored and alerts go nowhere');
  let failures = 0;
  while (!stop.signal.aborted) {
    try {
      await pollCommandsOnce({ timeoutSec: 25, signal: stop.signal });
      failures = 0;
    } catch (err) {
      if (stop.signal.aborted) break;
      failures += 1;
      const wait = Math.min(60_000, 2_000 * 2 ** Math.min(failures - 1, 5));
      log.error('command poll failed', { error: errMsg(err), retryInMs: wait });
      await sleep(wait);
    }
  }
}

async function broadcastLoop(): Promise<void> {
  if (!botConfigured()) return;
  while (!stop.signal.aborted) {
    try {
      const r = await drainBroadcasts();
      if (r.sent || r.failed || r.blocked || r.broadcasts) log.info('broadcast pass', { ...r });
    } catch (err) {
      log.error('broadcast pass failed', { error: errMsg(err) });
    }
    await sleep(BROADCAST_EVERY_MS);
  }
}

process.on('uncaughtException', (err) => log.error('uncaught exception', { error: errMsg(err) }));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', { error: errMsg(err) }));
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    log.info('stopping', { signal: sig });
    stop.abort();
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}

log.info('poster starting', {
  postDryRun: config.postDryRun,
  xEnabled: config.xEnabled,
  telegram: botConfigured() ? 'configured' : 'not configured',
});
void Promise.all([signalLoop(), commandLoop(), broadcastLoop()]).then(() => log.info('poster stopped'));
