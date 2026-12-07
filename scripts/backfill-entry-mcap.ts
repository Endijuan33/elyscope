/**
 * Backfills the entry market cap of calls made before it was stored with the
 * call (2026-12-07 ~13:13 UTC). For each live call without one, it reads the
 * pool's spot price one block BEFORE the agent's buy (LaunchLens.tokenView at
 * that block, an archive read), multiplies by the circulating supply stored with
 * the scan and the HYPE/USD rate stored with the buy, and writes it into the call
 * decision's data as entryMcapUsd. Never guessed: a call whose buy, block, price
 * or supply cannot be read stays without a value.
 *
 *   pnpm exec tsx scripts/backfill-entry-mcap.ts            # dry run: prints the table
 *   pnpm exec tsx scripts/backfill-entry-mcap.ts --apply    # writes the values
 *
 * Read-only on chain; sends nothing, holds no key.
 */
import type { Hex } from 'viem';
import { spotMarketCapUsd } from '../src/agent/buy.js';
import { publicClient } from '../src/chain.js';
import { db } from '../src/db.js';
import { launchLensAbi } from '../src/montra/abis/index.js';
import { montraAddresses } from '../src/montra/core.js';

const apply = process.argv.includes('--apply');

type Row = { id: number; token: string; data_json: string | null };
const calls = db()
  .prepare(
    `select id, lower(token) token, data_json from decisions
     where stage = 'post' and action = 'buy' and dry_run = 0 and token is not null
       and (data_json is null or not json_valid(data_json) or json_extract(data_json, '$.entryMcapUsd') is null)
     order by id`,
  )
  .all() as Row[];

const { lens } = await montraAddresses();
let written = 0;
for (const c of calls) {
  const buy = db()
    .prepare(
      `select tx_hash, usd_per_hype from trades
       where lower(token) = ? and side = 'buy' and dry_run = 0 and status = 'confirmed' and tx_hash is not null
       order by id limit 1`,
    )
    .get(c.token) as { tx_hash: string; usd_per_hype: number | null } | undefined;
  if (!buy || !buy.usd_per_hype) {
    console.log(`${c.token}  no confirmed buy with a USD rate: left unknown`);
    continue;
  }
  let mcap: number | null = null;
  let block: bigint | null = null;
  try {
    const receipt = await publicClient.getTransactionReceipt({ hash: buy.tx_hash as Hex });
    block = receipt.blockNumber - 1n;
    const view = await publicClient.readContract({
      address: lens,
      abi: launchLensAbi,
      functionName: 'tokenView',
      args: [c.token as `0x${string}`],
      blockNumber: block,
    });
    mcap = spotMarketCapUsd(c.token, (view as { sqrtPriceX96: bigint }).sqrtPriceX96, buy.usd_per_hype);
  } catch (e) {
    console.log(`${c.token}  chain read failed (${(e as Error).message.slice(0, 80)}): left unknown`);
    continue;
  }
  if (mcap === null) {
    console.log(`${c.token}  supply or price unknown: left unknown`);
    continue;
  }
  console.log(`${c.token}  entry market cap $${mcap.toFixed(2)} (pool price at block ${block}, before the buy)`);
  if (apply) {
    db()
      .prepare(
        `update decisions set data_json = json_set(coalesce(case when json_valid(data_json) then data_json end, '{}'),
           '$.entryMcapUsd', ?, '$.entryMcapSource', 'backfill: pool price one block before the buy') where id = ?`,
      )
      .run(mcap, c.id);
    written++;
  }
}
console.log(`${calls.length} call(s) without an entry market cap, ${apply ? `${written} written` : 'dry run, nothing written'}`);
