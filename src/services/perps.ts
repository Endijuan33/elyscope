/**
 * `pnpm perps` (unit elyscope-perps): Hyperliquid perps signals and the perps
 * account. Holds ONLY the PERPS key role (a Hyperliquid API wallet that can
 * trade the perps account and cannot withdraw); never the AGENT or BUYBACK keys.
 *
 * Loops (each logs its errors and keeps going):
 * - every minute: asset contexts (mark, funding, OI, volume), heartbeat,
 *   watch the open positions (stops still on the exchange, closes booked),
 *   post closes, SQD whale fills;
 * - every hour, a minute after the candle closes: score, record the context,
 *   post the calls, open the traded ones (src/perps/engine.ts);
 * - every 5 minutes: call outcomes (+1 h, +4 h, +24 h, best and worst move);
 * - whale wallets: the leaderboard every whales.leaderboardHours, one wallet's
 *   positions at a time, spread over whales.refreshMinutes;
 * - live streams: Hyperliquid trades (top N coins), Binance, Bybit and OKX liquidations;
 * - daily: old minute rows pruned.
 * Request load stays under half of Hyperliquid's info limit (src/perps/api.ts).
 *
 *   pnpm perps            run
 *   pnpm perps --once     one hourly pass for the last closed hour (no streams), then exit
 */
import { db, kvSet, now } from '../db.js';
import { heldRoles } from '../env.js';
import { errMsg, logger } from '../log.js';
import { loadPerps } from '../perps/config.js';
import { postCloses, refreshCtx, scoreHour, updateOutcomes, type ContextSources } from '../perps/engine.js';
import { perpsModeText } from '../perps/exchange.js';
import { LiquidationStreams, pruneLiqs } from '../perps/liquidations.js';
import { SqdLive } from '../perps/sqd-live.js';
import { topCoins } from '../perps/store.js';
import { watchPositions } from '../perps/trader.js';
import { TradeStream } from '../perps/trades.js';
import { checkWhale, nextWhale, refreshWhaleList, whaleAddresses } from '../perps/whales.js';

const log = logger('perps');
const HOUR = 3600;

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

function fail(where: string, e: unknown): void {
  log.error(`${where} failed`, { error: errMsg(e) });
  try {
    kvSet('perps:last_error', `${new Date().toISOString().slice(0, 16)} ${where}: ${errMsg(e)}`.slice(0, 300));
  } catch {
    // the database itself is the problem; the log has it
  }
}

// Only the PERPS role, never a wallet key of the Elysium agent.
const roles = heldRoles();
if (roles.some((r) => r !== 'PERPS')) {
  log.error('refusing to run: this process holds keys other than PERPS', { roles });
  process.exit(2);
}

let whaleSet: ReadonlySet<string> = new Set();
const hlCoins = (): ReadonlySet<string> => new Set((db().prepare('select coin from perps_ctx').all() as Array<{ coin: string }>).map((r) => r.coin));
const trades = new TradeStream(() => whaleSet);
const liqs = new LiquidationStreams(hlCoins);
const sqd = new SqdLive();

const sources: ContextSources = {
  liqCovered: () => liqs.covered(HOUR * 1000),
  flowSource: () => (sqd.coveredFor(HOUR * 1000) ? 'sqd' : trades.socket.coveredFor(HOUR * 1000) ? 'ws' : null),
};

function streamsText(): string {
  const parts = [
    `trades ${trades.socket.connectedSince ? 'on' : 'off'}`,
    ...[...liqs.sockets.entries()].map(([k, s]) => `${k} ${s.connectedSince ? 'on' : 'off'}`),
    `sqd ${sqd.liveSince ? 'live' : 'not live'}`,
    `whales ${whaleSet.size}`,
  ];
  return parts.join(', ');
}

async function minuteLoop(): Promise<void> {
  while (!stop.signal.aborted) {
    try {
      await refreshCtx();
      kvSet('perps:heartbeat', String(now()));
      kvSet('perps:mode', perpsModeText());
      kvSet('perps:streams', streamsText());
      // For the website: which liquidation streams are connected now, and since when (ms).
      kvSet('perps:liq_live', JSON.stringify(Object.fromEntries([...liqs.sockets.entries()].map(([k, x]) => [k, x.connectedSince]))));
      const coins = topCoins(loadPerps().universe.topN);
      trades.setCoins(coins);
      liqs.setCoins(coins);
    } catch (e) {
      fail('minute pass', e);
    }
    try {
      const w = await watchPositions();
      if (w.closed.length || w.restoredStops || w.errors) log.info('positions watched', { ...w });
      await postCloses();
    } catch (e) {
      fail('position watch', e);
    }
    try {
      await sqd.poll([...whaleSet], hlCoins());
    } catch (e) {
      fail('sqd poll', e);
    }
    await sleep(60_000);
  }
}

async function hourLoop(once: boolean): Promise<void> {
  while (!stop.signal.aborted) {
    const t = now();
    const hourAt = t - (t % HOUR);
    const done = Number(db().prepare(`select v from kv where k = 'perps:last_hour'`).pluck().get() ?? 0);
    if (once || (hourAt > done && t - hourAt >= 60 && t - hourAt < 30 * 60)) {
      try {
        const r = await scoreHour(hourAt, sources);
        log.info('hourly perps pass', { ...r });
      } catch (e) {
        fail('hourly pass', e);
      }
      if (once) return;
    }
    await sleep(30_000);
  }
}

async function outcomeLoop(): Promise<void> {
  while (!stop.signal.aborted) {
    try {
      await updateOutcomes();
    } catch (e) {
      fail('outcomes', e);
    }
    await sleep(5 * 60_000);
  }
}

async function whaleLoop(): Promise<void> {
  let listAt = 0;
  while (!stop.signal.aborted) {
    let cfg;
    try {
      cfg = loadPerps().whales;
    } catch (e) {
      fail('whales config', e);
      await sleep(60_000);
      continue;
    }
    if (!cfg.enabled) {
      await sleep(60_000);
      continue;
    }
    try {
      if (Date.now() - listAt > cfg.leaderboardHours * 3600_000) {
        const n = await refreshWhaleList(cfg);
        listAt = Date.now();
        log.info('whale list refreshed', { wallets: n });
      }
      whaleSet = new Set(whaleAddresses());
      const w = nextWhale();
      if (w) await checkWhale(w);
    } catch (e) {
      fail('whale check', e);
    }
    const n = Math.max(1, whaleSet.size);
    await sleep(Math.max(3_000, (cfg.refreshMinutes * 60_000) / n));
  }
}

async function dailyLoop(): Promise<void> {
  while (!stop.signal.aborted) {
    try {
      const cfg = loadPerps();
      const t = now();
      pruneLiqs(cfg.liquidations.keepDays, t);
      db().prepare('delete from perps_trade_min where minute < ?').run(t - 7 * 86400);
      db().prepare('delete from perps_whale_flow where minute < ?').run(t - 90 * 86400);
      db().prepare('delete from perps_funding where time < ?').run((t - 30 * 86400) * 1000);
    } catch (e) {
      fail('prune', e);
    }
    await sleep(24 * 3600_000);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((a) => a !== '--');
  const once = argv.includes('--once');
  loadPerps(); // fail fast on an invalid config/perps.json
  process.on('unhandledRejection', (e) => log.error('unhandled rejection', { error: errMsg(e) }));
  process.on('uncaughtException', (e) => log.error('uncaught exception', { error: errMsg(e) }));
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => {
      log.info('stopping', { signal: sig });
      stop.abort();
      trades.stop();
      liqs.stop();
      setTimeout(() => process.exit(0), 3_000).unref();
    });
  }
  await refreshCtx();
  log.info('perps starting', { mode: perpsModeText(), once });
  if (once) {
    await hourLoop(true);
    return;
  }
  const cfg = loadPerps();
  const coins = topCoins(cfg.universe.topN);
  trades.start(coins);
  if (cfg.liquidations.enabled) await liqs.start(coins);
  await Promise.all([minuteLoop(), hourLoop(false), outcomeLoop(), whaleLoop(), dailyLoop()]);
}

main().catch((e: unknown) => {
  log.error('perps service stopped', { error: errMsg(e) });
  process.exitCode = 1;
});
