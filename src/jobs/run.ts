/**
 * Run one job by hand. Dry-run unless DRY_RUN=false in .env and the process
 * holds the keys it needs (ELYSCOPE_KEY_ROLES), exactly like the service.
 *
 *   tsx src/jobs/run.ts fees [--test]                  phase 6 fee collection (--test: the 5a throwaway splitter)
 *   tsx src/jobs/run.ts buyback [--simulate-balance <hype>]
 *   tsx src/jobs/run.ts settle [--force]               this week's settlement (--force re-runs a skipped or failed week)
 *   tsx src/jobs/run.ts resume                         execute approved settlements now
 *   tsx src/jobs/run.ts recap
 *   tsx src/jobs/run.ts monitor
 *   tsx src/jobs/run.ts next                           when each job runs next
 *
 * Live, the keys come from the environment of this command, for example:
 *   ELYSCOPE_KEY_ROLES=AGENT,BUYBACK pnpm exec tsx src/jobs/run.ts fees
 *   ELYSCOPE_KEY_ROLES=TEST_AGENT,TEST_BUYBACK pnpm exec tsx src/jobs/run.ts fees --test
 */
import { db } from '../db.js';
import { errMsg } from '../log.js';
import { loadRisk } from '../risk.js';
import { runBuyback, simulateBuyback } from './buyback.js';
import { runFees } from './fees.js';
import { runMonitor } from './monitor.js';
import { runRecap } from './recap.js';
import { formatSlot, nextRun, parseSchedule } from './schedule.js';
import { defaultJobs } from './service.js';
import { executeSettlement, runSettlement } from './settle.js';
import { configuredLive, isEntryPoint } from './util.js';

const USAGE = `usage: tsx src/jobs/run.ts <fees [--test] | buyback [--simulate-balance <hype>] | settle [--force] | resume | recap | monitor | next>`;

function print(lines: string[]): void {
  for (const l of lines) process.stdout.write(`${l}\n`);
}

export async function main(argv: string[]): Promise<number> {
  const [job, ...rest] = argv;
  const has = (flag: string): boolean => rest.includes(flag);
  switch (job) {
    case 'fees': {
      const r = await runFees({ test: has('--test') });
      print(r.lines);
      for (const w of r.warnings) print([`warning: ${w}`]);
      return r.status === 'failed' ? 1 : 0;
    }
    case 'buyback': {
      const i = rest.indexOf('--simulate-balance');
      if (i >= 0) {
        const amount = rest[i + 1];
        if (!amount) {
          print([USAGE]);
          return 2;
        }
        const r = await simulateBuyback(amount);
        if ('refused' in r) {
          print([`refused: ${r.refused}`]);
          return 1;
        }
        print(r.lines);
        return r.status === 'failed' ? 1 : 0;
      }
      const r = await runBuyback();
      print(r.lines);
      return r.status === 'failed' ? 1 : 0;
    }
    case 'settle': {
      const r = await runSettlement({ force: has('--force') });
      print(r.lines);
      return r.status === 'failed' ? 1 : 0;
    }
    case 'resume': {
      const flag = configuredLive() ? 0 : 1;
      const rows = db().prepare(`select id from settlements where status = 'approved' and dry_run = ? order by id`).all(flag) as Array<{
        id: number;
      }>;
      if (!rows.length) print(['no approved settlement waits']);
      for (const row of rows) print((await executeSettlement(row.id)).lines);
      return 0;
    }
    case 'recap': {
      const r = await runRecap();
      print(r.lines);
      return 0;
    }
    case 'monitor': {
      const r = await runMonitor();
      print(r.alerts.length ? r.alerts.map((a) => `alert ${a}`) : ['no new alerts']);
      print(r.notes.map((n) => `note: ${n}`));
      return 0;
    }
    case 'next': {
      const risk = loadRisk();
      for (const j of defaultJobs()) {
        const spec = j.schedule(risk);
        print([`${j.name.padEnd(11)} ${spec.padEnd(18)} next ${formatSlot(nextRun(parseSchedule(spec), new Date(), risk.timezone), risk.timezone)}`]);
      }
      return 0;
    }
    default:
      print([USAGE]);
      return 2;
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      process.stderr.write(`error: ${errMsg(e)}\n`);
      process.exit(1);
    });
}
