/**
 * Phase 3b step 1: the checklist before anything goes live. Read-only: it
 * never sends or signs, holds no key, and prints no secret (RPC URLs are
 * masked, key roles are names only).
 *
 *   pnpm preflight
 *
 * Exit code 1 when a check FAILs.
 */
import { formatEther, parseEther } from 'viem';
import { publicClient } from '../src/chain.js';
import { config } from '../src/config.js';
import { heldRoles } from '../src/env.js';
import { capitalInWei, openPositionCount, parkedPositionCount } from '../src/ledger.js';
import { errMsg } from '../src/log.js';
import { MONTRA } from '../src/montra/addresses.js';
import { montraAddresses } from '../src/montra/core.js';
import { hypeUsd } from '../src/price.js';
import { loadRisk, type Risk } from '../src/risk.js';
import { liveAllowedNow } from '../src/sender.js';
import { isKilled, isPaused } from '../src/state.js';

type Level = 'OK' | 'WARN' | 'FAIL' | 'INFO';
const rows: Array<{ level: Level; item: string; detail: string }> = [];
const add = (level: Level, item: string, detail: string): void => {
  rows.push({ level, item, detail });
};

/** Host only: hosted RPC URLs carry an API key in the path. */
function maskRpc(u: string): string {
  try {
    const url = new URL(u);
    return `${url.protocol}//${url.host}${url.pathname.length > 1 ? '/***' : ''}`;
  } catch {
    return '***';
  }
}

async function main(): Promise<void> {
  // DRY_RUN, at start and in .env right now (liveAllowedNow reads only the DRY_RUN line).
  add(config.dryRun ? 'OK' : 'WARN', 'DRY_RUN at process start', config.dryRun ? 'true' : 'false');
  const live = liveAllowedNow();
  add(
    live ? 'WARN' : 'OK',
    'live sending allowed now',
    live
      ? 'YES: DRY_RUN=false at start and in .env, and no KILL. sendTx will send real transactions.'
      : 'no: sendTx only simulates (live needs DRY_RUN=false at start AND in .env now AND no KILL)',
  );

  // KILL and PAUSED.
  const killed = isKilled();
  add(killed ? 'WARN' : 'OK', 'KILL file', `${killed ? 'PRESENT: every transaction is refused, sells included' : 'absent'} (${config.killFile})`);
  add(
    'INFO',
    'KILL test',
    'create the KILL file (or /kill in Telegram) and run this again: it must show PRESENT, the agent idles and sendTx refuses everything. Only a human removes it.',
  );
  add(isPaused() ? 'WARN' : 'OK', 'PAUSED', isPaused() ? 'yes: no new buys or posts, exits continue' : 'no');

  // Limits.
  let risk: Risk | null = null;
  try {
    risk = loadRisk();
    add(
      'OK',
      'risk limits loaded',
      `max ${risk.maxTradeUsd} USD per trade, ${risk.maxOpenPositions} open, ${risk.maxTradesPerDay ?? 'no limit on'} trades/day, ` +
        `daily loss stop ${risk.dailyLossStopUsd} USD, drawdown stop ${risk.totalDrawdownStopPct}%, gas reserve ${risk.gasReserveHype} HYPE, ` +
        `slippage ${risk.slippageBps / 100}%, min on-chain score ${risk.minOnchainScore}, buyWithoutGithub ${risk.buyWithoutGithub} ` +
        `(no GitHub ${risk.noGithubSizePct}%, weak ${risk.weakBuilderSizePct}%), stop loss ${risk.exits.stopLossPct === null ? "off" : `${risk.exits.stopLossPct}%`}, ` +
        `trailing ${risk.exits.trailingStopPct === null ? 'off' : `${risk.exits.trailingStopPct}%`}, time stop ${risk.exits.timeStopHours === null ? 'off' : `${risk.exits.timeStopHours}h`}, moonbag ${risk.exits.moonbagPct}%`,
    );
  } catch (e) {
    add('FAIL', 'risk limits', `config/risk.json invalid, sendTx refuses everything: ${errMsg(e)}`);
  }

  // Chain and registry.
  try {
    const id = await publicClient.getChainId();
    add(id === config.chainId ? 'OK' : 'FAIL', 'chain id', `${id} (expected ${config.chainId}) via ${config.rpcUrls.map(maskRpc).join(', ')}`);
  } catch (e) {
    add('FAIL', 'chain id', `read failed: ${errMsg(e)}`);
  }
  try {
    const a = await montraAddresses();
    const same = a.router.toLowerCase() === MONTRA.LaunchRouter.toLowerCase();
    add(same ? 'OK' : 'FAIL', 'registry router', same ? `${a.router} = pinned LaunchRouter` : `${a.router} differs from pinned ${MONTRA.LaunchRouter}: trading refuses until reviewed`);
  } catch (e) {
    add('FAIL', 'registry router', `read failed: ${errMsg(e)}`);
  }

  // Price.
  const price = await hypeUsd();
  add(price ? 'OK' : 'FAIL', 'HYPE/USD price', price ? `${price.usd} from ${price.source}` : 'unknown: every buy is refused until a source answers');

  // AGENT wallet, balance read from the chain.
  const agent = config.wallets.AGENT;
  if (!agent) {
    add('FAIL', 'AGENT address', 'AGENT_ADDRESS is not set (pnpm gen-wallets on the VPS)');
  } else {
    add('OK', 'AGENT address', agent);
    try {
      const bal = await publicClient.getBalance({ address: agent });
      const usd = price ? ` (${(Number(formatEther(bal)) * price.usd).toFixed(2)} USD)` : '';
      const reserve = risk ? parseEther(String(risk.gasReserveHype)) : null;
      const above = reserve === null ? null : bal - reserve;
      add(
        reserve !== null && bal <= reserve ? 'WARN' : 'OK',
        'AGENT balance (chain)',
        `${formatEther(bal)} HYPE${usd}` +
          (above === null ? '' : above > 0n ? `, ${formatEther(above)} HYPE above the gas reserve` : ', at or under the gas reserve: no buy can pass'),
      );
    } catch (e) {
      add('FAIL', 'AGENT balance (chain)', `read failed: ${errMsg(e)}`);
    }
  }

  // Keys: role names only.
  const roles = heldRoles();
  add(roles.length === 0 ? 'OK' : 'WARN', 'keys held by this process', roles.length ? `${roles.join(', ')} (names only)` : 'none (the preflight needs no key)');

  // Journal state.
  const liveCapital = capitalInWei(false);
  add(
    liveCapital > 0n ? 'INFO' : 'WARN',
    'capital recorded',
    `live ${formatEther(liveCapital)} HYPE, dry-run ${formatEther(capitalInWei(true))} HYPE` +
      (liveCapital > 0n ? '' : '. Live buys are refused until the AGENT funding is recorded as a capital_events row (dry_run 0, with its tx hash).'),
  );
  add('INFO', 'open positions', `live ${openPositionCount(false)}, dry-run ${openPositionCount(true)}`);
  add('INFO', 'parked positions', `live ${parkedPositionCount(false)}, dry-run ${parkedPositionCount(true)}`);

  const width = Math.max(...rows.map((r) => r.item.length));
  console.log('Elyscope preflight (phase 3b). Read-only: nothing is sent or signed.\n');
  for (const r of rows) console.log(`[${r.level.padEnd(4)}] ${r.item.padEnd(width)}  ${r.detail}`);
  const fails = rows.filter((r) => r.level === 'FAIL').length;
  const warns = rows.filter((r) => r.level === 'WARN').length;
  console.log(`\n${fails ? 'RESULT FAILED' : 'RESULT OK'}: ${fails} failed, ${warns} warnings`);
  process.exitCode = fails ? 1 : 0;
}

main().catch((e: unknown) => {
  console.error(`preflight error: ${errMsg(e)}`);
  process.exitCode = 1;
});
