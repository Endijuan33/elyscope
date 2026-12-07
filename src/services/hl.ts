/**
 * `pnpm hl`: the Hyperliquid watcher (SIGNALS ONLY). Finds new tokens on
 * HyperEVM (GeckoTerminal new pools, DexScreener profiles) and HyperCore spot
 * (the Hyperliquid info API), checks them, runs the GitHub builder check on
 * passes and stores everything in hl_signals. One line per token:
 *   PASS 74 $SYM hyperevm 0xabcd..ef12: passed: liquidity $42k, ...
 *   REFUSED $SYM hypercore 0x1ed0..cb11: one wallet received 98.8% of the supply at genesis
 *
 * Flags:
 *   --once   one pass (discover, scan everything due, builder checks), then exit
 *
 * Read-only: holds no wallet key, sends no transaction and posts nothing (the
 * poster posts the signals). The trading agent never reads hl_signals, so a
 * Hyperliquid token is never bought. Never crashes on a failed call.
 */
import { errMsg, logger } from '../log.js';
import { HlWatcher, type HlTickReport } from '../hl/watcher.js';

const log = logger('hl-cli');

function summary(r: HlTickReport): string {
  return `# new: ${r.discovered.hyperevm} hyperevm, ${r.discovered.hypercore} hypercore (${r.old} older than a day, not scanned); scanned ${r.scanned}: ${r.pass} pass, ${r.refused} refused, ${r.skip} skip; builder ${r.builder}; errors ${r.errors}`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((a) => a !== '--');
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('usage: pnpm hl [--once]\n');
    return;
  }
  const unknown = argv.find((a) => a !== '--once');
  if (unknown) {
    process.stderr.write(`unknown argument "${unknown}" (use --once)\n`);
    process.exitCode = 2;
    return;
  }
  const once = argv.includes('--once');

  process.on('unhandledRejection', (e) => log.error('unhandled rejection', { error: errMsg(e) }));
  process.on('uncaughtException', (e) => log.error('uncaught exception', { error: errMsg(e) }));

  const watcher = new HlWatcher({ once });
  const stop = (): void => {
    process.stdout.write('# stopping after this pass\n');
    watcher.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  if (once) {
    const [r] = await watcher.run();
    if (r) process.stdout.write(`${summary(r)}\n`);
    return;
  }
  process.stdout.write('# watching Hyperliquid launches: HyperEVM and HyperCore spot (read-only, signals only)\n');
  await watcher.run();
}

main().catch((e: unknown) => {
  log.error('hl watcher stopped', { error: errMsg(e) });
  process.exitCode = 1;
});
