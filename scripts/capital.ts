/**
 * Records capital (never profit): the starting funding of the AGENT wallet and
 * manual top-ups, each verified on chain from its own transaction. Fee deposits
 * are recorded by the fees job itself (type 'fee_in').
 *
 *   pnpm capital list
 *   pnpm capital add --type start  --tx 0x...   [--note "..."]
 *   pnpm capital add --type top_up --tx 0x...   [--note "..."]
 *   add --internal when a bridge or router delivered the HYPE (amount = AGENT's balance change in that block)
 *
 * The amount is read from the transaction (HYPE sent to AGENT_ADDRESS), never
 * typed in. Bookkeeping only: sends nothing, holds no key. Settlement refuses to
 * run without capital, and an unrecorded top-up would be counted as profit, so
 * record every funding transaction here.
 */
import { formatEther, type Hex } from 'viem';
import { publicClient, txUrl } from '../src/chain.js';
import { config } from '../src/config.js';
import { db } from '../src/db.js';
import { hypeUsd } from '../src/price.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function add(): Promise<void> {
  const type = arg('type');
  if (type !== 'start' && type !== 'top_up') throw new Error('--type must be start or top_up');
  const tx = arg('tx');
  if (!tx || !/^0x[0-9a-fA-F]{64}$/.test(tx)) throw new Error('--tx must be a transaction hash');
  const agent = config.wallets.AGENT;
  if (!agent) throw new Error('AGENT_ADDRESS is not configured');
  const hash = tx.toLowerCase() as Hex;
  if (db().prepare('select id from capital_events where lower(tx_hash) = ? and dry_run = 0').get(hash)) {
    throw new Error('this transaction is already recorded');
  }
  if (type === 'start' && db().prepare("select id from capital_events where type = 'start' and dry_run = 0").get()) {
    throw new Error('a live start entry already exists: use --type top_up');
  }

  const [t, receipt] = await Promise.all([
    publicClient.getTransaction({ hash }),
    publicClient.getTransactionReceipt({ hash }),
  ]);
  if (receipt.status !== 'success') throw new Error('the transaction did not succeed');
  const direct = !!t.to && t.to.toLowerCase() === agent.toLowerCase() && t.value > 0n;
  let amount: bigint;
  if (direct) {
    amount = t.value;
  } else {
    // A bridge or router delivers HYPE by an internal transfer: the transaction
    // itself pays a contract. Only with --internal, and only when this is the one
    // transaction in its block that touches AGENT, the amount is AGENT's balance
    // change across that block, read from the chain.
    if (!process.argv.includes('--internal')) {
      throw new Error('the transaction does not pay AGENT_ADDRESS directly: if a bridge or router delivered it, add --internal');
    }
    const needle = agent.toLowerCase().slice(2);
    const ser = (x: unknown) => JSON.stringify(x, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)).toLowerCase();
    const full = await publicClient.getBlock({ blockNumber: receipt.blockNumber, includeTransactions: true });
    const touching: string[] = [];
    for (const other of full.transactions) {
      const r = other.hash === hash ? receipt : await publicClient.getTransactionReceipt({ hash: other.hash });
      if ((ser(other) + ser(r.logs)).includes(needle)) touching.push(other.hash);
    }
    if (touching.length !== 1 || touching[0]?.toLowerCase() !== hash) {
      throw new Error(`expected exactly this transaction to touch AGENT in block ${receipt.blockNumber}, found ${touching.length}`);
    }
    const [before, after] = await Promise.all([
      publicClient.getBalance({ address: agent, blockNumber: receipt.blockNumber - 1n }),
      publicClient.getBalance({ address: agent, blockNumber: receipt.blockNumber }),
    ]);
    amount = after - before;
    if (amount <= 0n) throw new Error('AGENT balance did not grow in that block');
  }
  const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
  const price = await hypeUsd();

  db()
    .prepare(
      'insert into capital_events (at, type, amount_wei, usd_per_hype, tx_hash, note, dry_run) values (?, ?, ?, ?, ?, ?, 0)',
    )
    .run(
      Number(block.timestamp),
      type,
      amount.toString(),
      price?.usd ?? null,
      hash,
      arg('note') ?? (price ? `usd from ${price.source}` : 'usd unknown'),
    );
  const usd = price ? ` (about ${(Number(formatEther(amount)) * price.usd).toFixed(2)} USD at ${price.usd} from ${price.source})` : ' (USD unknown)';
  console.log(`recorded ${type}: ${formatEther(amount)} HYPE${direct ? '' : ' (internal transfer)'}${usd}`);
  console.log(`  ${txUrl(hash)}`);
}

function list(): void {
  const rows = db()
    .prepare('select at, type, amount_wei, tx_hash, dry_run from capital_events order by at, id')
    .all() as Array<{ at: number; type: string; amount_wei: string; tx_hash: string | null; dry_run: number }>;
  if (!rows.length) {
    console.log('no capital recorded yet');
    return;
  }
  for (const r of rows) {
    console.log(
      `${new Date(r.at * 1000).toISOString()}  ${r.dry_run ? 'paper' : 'live '}  ${r.type.padEnd(7)}  ${formatEther(BigInt(r.amount_wei))} HYPE  ${r.tx_hash ?? ''}`,
    );
  }
}

const cmd = process.argv[2];
try {
  if (cmd === 'add') await add();
  else if (cmd === 'list' || cmd === undefined) list();
  else throw new Error(`unknown command ${cmd}: use list or add`);
} catch (e) {
  console.error('capital:', (e as Error).message);
  process.exit(1);
}
