/**
 * Copy trading background work inside the agent service, beside (never inside)
 * the 10 s trading loop:
 *   - discovery: a new smart wallet ranking every COPY_PARAMS.refreshEverySec,
 *     only while risk.copyTrade.enabled (read-only, it fills the "Top wallets" panel);
 *   - the watcher: polls the followed wallets every COPY_PARAMS.watchEveryMs,
 *     only while risk.copyTrade.enabled.
 * Neither ever sends a transaction: buys happen only in the agent loop
 * (src/agent/copy.ts) through sendTx().
 */
import { errMsg, logger } from '../log.js';
import { copyTradeConfig, loadRisk } from '../risk.js';
import { COPY_PARAMS } from './params.js';
import { runDiscovery } from './refresh.js';
import { discoveryMeta } from './store.js';
import { pollTopWallets } from './watch.js';

const log = logger('copy');

const sleep = (ms: number, stopping: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    const end = Date.now() + ms;
    const step = (): void => {
      if (stopping() || Date.now() >= end) resolve();
      else setTimeout(step, Math.min(1_000, end - Date.now()));
    };
    step();
  });

async function discoveryLoop(stopping: () => boolean): Promise<void> {
  while (!stopping()) {
    // Parked (owner 2026-12-07): no ranking while copy trading is off, so the
    // scanner keeps the whole Montra API budget. Checked again every minute.
    let enabled = false;
    try {
      enabled = copyTradeConfig(loadRisk()).enabled;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      await sleep(60_000, stopping);
      continue;
    }
    const last = discoveryMeta()?.at ?? 0;
    const due = last + COPY_PARAMS.refreshEverySec - Math.floor(Date.now() / 1000);
    if (due > 0) {
      await sleep(Math.min(due, 60) * 1000, stopping);
      continue;
    }
    try {
      await runDiscovery({ stop: stopping });
    } catch (e) {
      log.error('copy discovery failed', { error: errMsg(e) });
      await sleep(300_000, stopping);
    }
  }
}

async function watchLoop(stopping: () => boolean): Promise<void> {
  while (!stopping()) {
    const started = Date.now();
    try {
      const cfg = copyTradeConfig(loadRisk());
      if (cfg.enabled) {
        const r = await pollTopWallets({ topN: cfg.topN, maxAgeSec: cfg.maxAgeSec });
        if (r.newBuys > 0 || r.failed > 0) log.info('copy watcher', { ...r });
      }
    } catch (e) {
      log.error('copy watcher failed', { error: errMsg(e) });
    }
    await sleep(Math.max(1_000, COPY_PARAMS.watchEveryMs - (Date.now() - started)), stopping);
  }
}

export function startCopyBackground(stopping: () => boolean): { stopped: Promise<void> } {
  const stopped = Promise.all([discoveryLoop(stopping), watchLoop(stopping)]).then(() => undefined);
  return { stopped };
}
