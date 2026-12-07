/**
 * `pnpm scan` (phases 1 + 1b): tails new Montra launches, runs the on-chain
 * safety checks, runs the builder check on anything that passed, stores every
 * result in SQLite and prints one line per token:
 *   PASS 82 $SYM 0xabcd..ef12: passed: ... | builder ok 72: 4 contributors, ...
 *   REFUSED $SYM 0xabcd..ef12: bundles 41% (3 wallets)
 *   SKIP $SYM 0xabcd..ef12: anti-snipe window open
 *
 * Flags:
 *   --once              one pass (ingest to the latest block, scan everything due once), then exit
 *   --since-blocks N    start N blocks back from the latest block instead of the saved cursor
 *
 * Read-only: this process holds no wallet key, sends no transaction and posts
 * nothing. It never crashes on a failed call: it logs and continues.
 */
import { errMsg, logger } from '../log.js';
import { Watcher, type TickReport } from '../scan/watcher.js';

const log = logger('scan-cli');

interface Args {
  once: boolean;
  sinceBlocks?: number;
  help: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { once: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--once') args.once = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--since-blocks' || a.startsWith('--since-blocks=')) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      const n = Number(v);
      if (!v || !Number.isSafeInteger(n) || n < 0) throw new Error(`--since-blocks needs a whole number of blocks, got "${v ?? ''}"`);
      args.sinceBlocks = n;
    } else if (a !== '--') {
      throw new Error(`unknown argument "${a}" (use --once, --since-blocks N)`);
    }
  }
  return args;
}

function summary(r: TickReport): string {
  const range = r.fromBlock !== null ? `blocks ${r.fromBlock}-${r.toBlock}, ` : '';
  return `# ${range}${r.events} launch events (${r.newLaunches} new, ${r.apiOnly} api-only), scanned ${r.scanned}: ${r.pass} pass, ${r.refused} refused, ${r.skip} skip, builder ${r.builder}, errors ${r.errors}`;
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${errMsg(e)}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write('usage: pnpm scan [--once] [--since-blocks N]\n');
    return;
  }

  process.on('unhandledRejection', (e) => log.error('unhandled rejection', { error: errMsg(e) }));
  process.on('uncaughtException', (e) => log.error('uncaught exception', { error: errMsg(e) }));

  const watcher = new Watcher({ once: args.once, sinceBlocks: args.sinceBlocks });
  const stop = (): void => {
    process.stdout.write('# stopping after this pass\n');
    watcher.stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  if (args.once) {
    const [r] = await watcher.run();
    if (r) process.stdout.write(`${summary(r)}\n`);
    return;
  }
  process.stdout.write(`# watching Montra launches${args.sinceBlocks !== undefined ? ` from ${args.sinceBlocks} blocks back` : ''} (read-only)\n`);
  await watcher.run();
}

main().catch((e: unknown) => {
  log.error('scan stopped', { error: errMsg(e) });
  process.exitCode = 1;
});
