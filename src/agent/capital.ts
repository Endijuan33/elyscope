/**
 * Dry-run start capital. On the first start in dry-run the paper wallet gets
 * its starting capital: one capital_events row, type 'start', dry_run 1, for
 * risk.capital.startingUsd converted at the current HYPE price (source logged
 * and stored in the note). Live capital is never invented here: it is the
 * real funding, recorded with its transaction hash.
 */
import { formatEther } from 'viem';
import { db, now } from '../db.js';
import { logger } from '../log.js';
import type { UsdPrice } from '../price.js';
import type { Risk } from '../risk.js';
import { usdToWei } from './sizing.js';

const log = logger('agent');

export type PaperCapitalState = 'exists' | 'inserted' | 'no_price';

export function hasPaperStart(): boolean {
  return !!db().prepare(`select 1 from capital_events where type = 'start' and dry_run = 1 limit 1`).get();
}

export function ensurePaperCapital(risk: Risk, price: UsdPrice | null): PaperCapitalState {
  if (hasPaperStart()) return 'exists';
  if (!price) {
    log.warn('paper start capital not recorded yet: HYPE/USD price unknown, retrying next loop');
    return 'no_price';
  }
  const usd = risk.capital.startingUsd;
  const wei = usdToWei(usd, price.usd);
  const note = `paper start capital: ${usd} USD at ${price.usd} USD/HYPE from ${price.source}`;
  const r = db()
    .prepare(
      `insert into capital_events (at, type, amount_wei, usd_per_hype, tx_hash, note, dry_run)
       select ?, 'start', ?, ?, null, ?, 1
       where not exists (select 1 from capital_events where type = 'start' and dry_run = 1)`,
    )
    .run(now(), wei.toString(), price.usd, note);
  if (r.changes === 0) return 'exists';
  log.info('paper start capital recorded', { usd, hype: formatEther(wei), usdPerHype: price.usd, source: price.source });
  return 'inserted';
}
