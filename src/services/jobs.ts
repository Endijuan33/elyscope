/**
 * Jobs service (phases 6 and 7): fee collection, buyback and burn, the weekly
 * settlement, the weekly recap and monitoring. The loop and its schedule are
 * in src/jobs/service.ts; one job can be run by hand with src/jobs/run.ts.
 *
 * Holds the AGENT and BUYBACK keys only (ELYSCOPE_KEY_ROLES=AGENT,BUYBACK from
 * the systemd unit or `pnpm jobs`). Sends nothing unless DRY_RUN=false and no
 * KILL file exists (enforced in src/sender.ts).
 */
import { startJobsService } from '../jobs/service.js';

startJobsService();
