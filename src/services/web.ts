/**
 * Web service (`pnpm web`): the public read-only terminal on WEB_HOST:WEB_PORT.
 * Separate process from the trader, holds no key, never imports `secrets`.
 * Put nginx or Caddy (HTTPS) in front and pass the client IP in X-Real-IP.
 */
import { errMsg, logger } from '../log.js';
import { startWebServer, type WebServer } from '../web/server.js';

const log = logger('web');

process.on('uncaughtException', (err) => log.error('uncaught exception', { error: errMsg(err) }));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', { error: errMsg(err) }));

let web: WebServer | null = null;

async function start(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      web = await startWebServer();
      return;
    } catch (err) {
      const wait = Math.min(30_000, 1_000 * attempt);
      log.error('web server could not start', { error: errMsg(err), retryInMs: wait });
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    log.info('stopping', { signal: sig });
    web?.server.close();
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}

void start();
