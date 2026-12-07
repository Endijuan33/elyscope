/**
 * Phase 6: fee collection from the FeeSplitter (50% BUYBACK, 50% AGENT).
 *
 * 1. distribute(): pulls the pool's creator-side fees out of the hook into the
 *    splitter and divides them by share. Anyone may call it; AGENT sends it
 *    because it always holds gas (its starting capital). The splitter has no
 *    stream (that is the token's holder rewards): what distribute() divides is
 *    owed at once, so waiting for it means waiting for its receipt, which
 *    sendTx does. It is skipped when an eth_call says there is nothing to pull.
 * 2. Each recipient reads owedTo() and, when it is above 0, collects exactly
 *    that with collect(itself, owed), sent from its own wallet.
 * 3. Every collection is a `collections` row. Every AGENT collection is also a
 *    `capital_events` row of type 'fee_in': fees are capital, never profit.
 *
 * Dry-run: nothing changes on chain, so the run works out what each wallet
 * would collect: owed now, plus its share of what distribute() would pull (an
 * eth_call), less what earlier dry runs already counted since the last live
 * collection. The paper balances (src/ledger.ts) never count a fee twice.
 *
 * test (phase 5a): the throwaway splitter (TEST_SPLITTER_ADDRESS) with
 * TEST_BUYBACK and TEST_AGENT, no capital events, owed before and after, and a
 * check that both wallets collected the same amount.
 *
 * Live, a collect whose receipt sendTx never saw (sends row 'sent', or flipped
 * to 'confirmed' later by the send function) is reconciled on the next run from
 * its receipt, so no fee deposit is ever missing from capital_events (it would
 * otherwise be counted as profit).
 */
import { parseEventLogs, type Hex, type Log } from 'viem';
import { publicClient } from '../chain.js';
import { config, type Address } from '../config.js';
import { db, now } from '../db.js';
import type { WalletRole } from '../env.js';
import { errMsg, logger } from '../log.js';
import { feeSplitterAbi } from '../montra/abis/index.js';
import {
  buildCollect,
  buildDistribute,
  owedTo,
  parseCollected,
  readSplitter,
  type SplitterState,
} from '../montra/splitter.js';
import { hypeUsd } from '../price.js';
import { liveAllowedNow, sendTx, type TxOutcome } from '../sender.js';
import { isKilled } from '../state.js';
import { eqAddr, fmtHype, plain, sleep, sumWei } from './util.js';

const log = logger('jobs.fees');

export interface FeesOptions {
  /** Phase 5a: the throwaway splitter and the TEST_* wallets. */
  test?: boolean;
  /** Tests: no waiting between owed re-reads. */
  retryDelayMs?: number;
}

export type StepStatus = 'done' | 'simulated' | 'skipped' | 'refused' | 'failed';

export interface CollectStep {
  role: WalletRole;
  address: Address;
  shareBps: number | null;
  owedBefore: bigint | null;
  amount: bigint | null;
  status: StepStatus;
  collectTx: Hex | null;
  owedAfter: bigint | null;
  collectionId: number | null;
  capitalEventId: number | null;
  reason?: string;
}

export interface FeesResult {
  status: 'done' | 'skipped' | 'failed';
  reason?: string;
  dryRun: boolean;
  test: boolean;
  splitter: Address | null;
  distribute: { status: StepStatus; amount: bigint | null; txHash: Hex | null; reason?: string } | null;
  collections: CollectStep[];
  /** Dry-run refusals and other things worth reading that did not fail the run. */
  warnings: string[];
  lines: string[];
}

const stepStatus = (o: TxOutcome): StepStatus =>
  o.status === 'confirmed' ? 'done' : o.status === 'simulated' ? 'simulated' : o.status === 'failed' ? 'failed' : 'refused';

/** What distribute() would pull right now (eth_call), or null when the call fails. */
async function previewDistribute(splitter: Address, caller: Address): Promise<bigint | null> {
  try {
    const { result } = await publicClient.simulateContract({
      address: splitter,
      abi: feeSplitterAbi,
      functionName: 'distribute',
      account: caller,
    });
    return result;
  } catch (e) {
    log.warn('distribute preview failed', { error: errMsg(e) });
    return null;
  }
}

function distributedAmount(logs: Log[] | undefined, splitter: Address): bigint | null {
  if (!logs?.length) return null;
  const ev = parseEventLogs({ abi: feeSplitterAbi, logs, eventName: 'Distributed' }).find((l) => eqAddr(l.address, splitter));
  return ev ? ev.args.amount : null;
}

/** Dry-run collections already counted for `role` since its last live collection. */
function paperCountedSince(role: WalletRole): bigint {
  const lastLive =
    (db().prepare(`select max(at) t from collections where role = ? and dry_run = 0 and status = 'done'`).get(role) as {
      t: number | null;
    }).t ?? 0;
  return sumWei(
    `select amount_wei v from collections where role = ? and dry_run = 1 and status in ('simulated','done') and at > ?`,
    role,
    lastLive,
  );
}

function insertCollection(r: {
  role: WalletRole;
  amount: bigint;
  distributeTx: Hex | null;
  collectTx: Hex | null;
  dryRun: boolean;
  status: string;
  note: string | null;
}): number {
  const res = db()
    .prepare(
      `insert into collections (at, role, amount_wei, distribute_tx, collect_tx, dry_run, status, note) values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(now(), r.role, r.amount.toString(), r.distributeTx, r.collectTx, r.dryRun ? 1 : 0, r.status, r.note);
  return Number(res.lastInsertRowid);
}

/** AGENT fee deposits are capital, never profit. */
function insertFeeIn(amount: bigint, txHash: Hex | null, dryRun: boolean, note: string, usdPerHype: number | null): number {
  const res = db()
    .prepare(`insert into capital_events (at, type, amount_wei, usd_per_hype, tx_hash, note, dry_run) values (?, 'fee_in', ?, ?, ?, ?, ?)`)
    .run(now(), amount.toString(), usdPerHype, txHash, note, dryRun ? 1 : 0);
  return Number(res.lastInsertRowid);
}

/**
 * Records a collection that went through: its collections row and, for AGENT, the
 * capital event, in ONE transaction. Either both rows exist or neither: a
 * collections row without its capital event would never be repaired (the
 * reconciliation looks for collects that have no collections row) and the fee
 * would count as profit at the next settlement. The price is read before the
 * transaction, so nothing waits on the network between the two rows.
 */
async function recordCollected(r: {
  role: WalletRole;
  amount: bigint;
  distributeTx: Hex | null;
  collectTx: Hex | null;
  dryRun: boolean;
  status: string;
  note: string | null;
  capitalNote: (collectionId: number) => string;
}): Promise<{ collectionId: number; capitalEventId: number | null }> {
  const usdPerHype = r.role === 'AGENT' ? ((await hypeUsd())?.usd ?? null) : null;
  return db()
    .transaction(() => {
      const collectionId = insertCollection(r);
      const capitalEventId = r.role === 'AGENT' ? insertFeeIn(r.amount, r.collectTx, r.dryRun, r.capitalNote(collectionId), usdPerHype) : null;
      return { collectionId, capitalEventId };
    })
    .immediate();
}

/**
 * Live: collect transactions that left without sendTx seeing a receipt (receipt
 * timeout, broadcast error) and so have no collections row, settled from their
 * receipts. Rows still 'sent' AND rows the send function has since flipped to
 * 'confirmed' (reconcilePending runs before every send of the wallet) are both
 * read: what matters is that no collections row exists for the hash yet.
 */
async function reconcileSentCollects(lines: string[]): Promise<void> {
  const rows = db()
    .prepare(
      `select s.id, s.role, s.tx_hash from sends s
       where s.purpose = 'fee_collect' and s.status in ('sent','confirmed') and s.dry_run = 0 and s.tx_hash is not null
         and s.role in ('AGENT','BUYBACK')
         and not exists (select 1 from collections c where c.collect_tx = s.tx_hash)
       order by s.id`,
    )
    .all() as Array<{ id: number; role: WalletRole; tx_hash: Hex }>;
  for (const r of rows) {
    const address = config.wallets[r.role];
    if (!address) continue;
    try {
      const receipt = await publicClient.getTransactionReceipt({ hash: r.tx_hash });
      if (receipt.status !== 'success') continue;
      const amount = parseCollected(receipt.logs, address);
      if (amount === null || amount <= 0n) continue;
      const note = `reconciled: sends #${r.id} was sent but its receipt arrived after sendTx gave up`;
      await recordCollected({
        role: r.role,
        amount,
        distributeTx: null,
        collectTx: r.tx_hash,
        dryRun: false,
        status: 'done',
        note,
        capitalNote: (id) => `${note} (collections #${id})`,
      });
      lines.push(`reconciled ${r.role} collect ${r.tx_hash}: ${fmtHype(amount)} HYPE`);
    } catch (e) {
      log.warn('reconcile read failed', { tx: r.tx_hash, error: errMsg(e) });
    }
  }
}

export async function runFees(opts: FeesOptions = {}): Promise<FeesResult> {
  const test = opts.test === true;
  const retryDelayMs = opts.retryDelayMs ?? 1500;
  const splitter = test ? config.testSplitter : config.splitter;
  const roles: WalletRole[] = test ? ['TEST_BUYBACK', 'TEST_AGENT'] : ['BUYBACK', 'AGENT'];
  const caller: WalletRole = test ? 'TEST_AGENT' : 'AGENT';
  const dryRun = !liveAllowedNow();
  const res: FeesResult = {
    status: 'done',
    dryRun,
    test,
    splitter: splitter ?? null,
    distribute: null,
    collections: [],
    warnings: [],
    lines: [],
  };
  const say = (line: string): void => {
    res.lines.push(plain(line));
  };
  const stop = (status: FeesResult['status'], reason: string): FeesResult => {
    res.status = status;
    res.reason = reason;
    say(`${status}: ${reason}`);
    if (status === 'failed') log.warn('fees run failed', { reason });
    else log.info(`fees run ${status}`, { reason });
    return res;
  };

  say(`Fee collection${test ? ' (phase 5a test splitter)' : ''}, ${dryRun ? 'DRY RUN' : 'LIVE'}`);
  if (!splitter) {
    return stop('skipped', test ? 'TEST_SPLITTER_ADDRESS is not set' : 'SPLITTER_ADDRESS is not set (no token launched yet)');
  }
  if (isKilled()) return stop('skipped', 'KILL file present: nothing is sent');
  const callerAddress = config.wallets[caller];
  const expected = roles.map((r) => config.wallets[r]);
  if (!callerAddress || expected.some((a) => !a)) {
    return stop('skipped', `wallet addresses missing: ${roles.filter((r) => !config.wallets[r]).join(', ') || caller}`);
  }

  if (!dryRun && !test) await reconcileSentCollects(res.lines);

  let state: SplitterState;
  try {
    state = await readSplitter(splitter);
  } catch (e) {
    return stop('failed', `splitter read failed: ${errMsg(e)}`);
  }
  const sameRecipients =
    state.recipients.length === expected.length && state.recipients.every((a, i) => eqAddr(a, expected[i]));
  if (!sameRecipients) {
    return stop('failed', `splitter recipients [${state.recipients.join(', ')}] are not [${roles.join(', ')}]: review by hand`);
  }
  if (state.shares.length !== 2 || state.shares[0] !== 5000 || state.shares[1] !== 5000) {
    return stop('failed', `splitter shares [${state.shares.join(', ')}] are not [5000, 5000]: review by hand`);
  }
  say(`splitter ${splitter}, recipients ${roles.map((r, i) => `${r} ${expected[i]}`).join(' and ')}, shares 5000 / 5000`);

  const owedBefore: Record<string, bigint | null> = {};
  for (const r of roles) owedBefore[r] = state.owed[config.wallets[r]!.toLowerCase()] ?? null;

  // 1. distribute
  const preview = await previewDistribute(splitter, callerAddress);
  if (preview === 0n) {
    res.distribute = { status: 'skipped', amount: 0n, txHash: null, reason: 'nothing to distribute' };
    say('distribute: nothing to pull from the pool, skipped');
  } else {
    const call = buildDistribute(splitter);
    const out = await sendTx({ role: caller, purpose: 'fee_distribute', to: call.to, data: call.data, value: call.value, ref: splitter });
    const status = stepStatus(out);
    const amount = out.status === 'confirmed' ? (distributedAmount(out.logs, splitter) ?? preview) : preview;
    res.distribute = { status, amount, txHash: out.txHash ?? null, reason: out.reason ?? out.note };
    say(
      `distribute: ${status}${amount !== null ? `, ${fmtHype(amount)} HYPE divided` : ', amount unknown'}${out.txHash ? `, tx ${out.txHash}` : ''}${out.reason ? ` (${out.reason})` : ''}`,
    );
    if (status === 'refused' || status === 'failed') {
      if (dryRun) res.warnings.push(`distribute ${status}: ${out.reason ?? ''}`);
      else res.status = 'failed';
    }
  }
  const distributeTx = res.distribute.txHash;
  const distributed = res.distribute.status === 'done' || res.distribute.status === 'simulated' ? res.distribute.amount : 0n;

  // 2. each recipient collects its own owed amount
  for (const role of roles) {
    const address = config.wallets[role]!;
    const idx = state.recipients.findIndex((a) => eqAddr(a, address));
    const shareBps = idx >= 0 ? (state.shares[idx] ?? null) : null;
    const step: CollectStep = {
      role,
      address,
      shareBps,
      owedBefore: owedBefore[role] ?? null,
      amount: null,
      status: 'skipped',
      collectTx: null,
      owedAfter: null,
      collectionId: null,
      capitalEventId: null,
    };
    res.collections.push(step);

    let owed: bigint;
    try {
      owed = await owedTo(splitter, address);
      // A confirmed distribute is final on Elysium's sequencer, but a failover RPC can lag a block.
      const expectedShare = !dryRun && distributed && shareBps ? (distributed * BigInt(shareBps)) / 10_000n : 0n;
      for (let i = 0; i < 3 && owed < expectedShare; i++) {
        await sleep(retryDelayMs);
        owed = await owedTo(splitter, address);
      }
    } catch (e) {
      step.status = 'failed';
      step.reason = `owed read failed: ${errMsg(e)}`;
      say(`${role}: ${step.reason}`);
      if (!dryRun) res.status = 'failed';
      continue;
    }

    let amount: bigint;
    if (dryRun) {
      const pending = distributed && shareBps ? (distributed * BigInt(shareBps)) / 10_000n : 0n;
      const counted = paperCountedSince(role);
      const entitled = owed + pending;
      amount = entitled > counted ? entitled - counted : 0n;
      say(
        `${role}: owed ${fmtHype(owed)} + share of distribute ${fmtHype(pending)} - already counted in dry runs ${fmtHype(counted)} = ${fmtHype(amount)} HYPE`,
      );
    } else {
      amount = owed;
      say(`${role}: owed ${fmtHype(owed)} HYPE`);
    }
    step.amount = amount;
    if (amount === 0n) {
      step.reason = 'nothing owed';
      continue;
    }

    const call = buildCollect(splitter, address, amount);
    const out = await sendTx({ role, purpose: 'fee_collect', to: call.to, data: call.data, value: call.value, ref: splitter });
    step.status = stepStatus(out);
    step.collectTx = out.txHash ?? null;
    if (step.status === 'refused' || step.status === 'failed') {
      step.reason = out.reason;
      say(`${role}: collect ${step.status}: ${out.reason ?? ''}`);
      if (step.status === 'failed') {
        step.collectionId = insertCollection({
          role,
          amount,
          distributeTx,
          collectTx: step.collectTx,
          dryRun: out.dryRun,
          status: 'failed',
          note: out.reason ?? null,
        });
      }
      if (dryRun) res.warnings.push(`${role} collect ${step.status}: ${out.reason ?? ''}`);
      else res.status = 'failed';
      continue;
    }

    let collected = amount;
    let note: string | null = out.note ?? null;
    if (out.status === 'confirmed') {
      const fromEvent = parseCollected(out.logs ?? [], address);
      if (fromEvent === null) note = [note, 'Collected event not found: recorded the requested amount'].filter(Boolean).join('; ');
      else collected = fromEvent;
    }
    step.amount = collected;
    try {
      const rec = await recordCollected({
        role,
        amount: collected,
        distributeTx,
        collectTx: step.collectTx,
        dryRun: out.dryRun,
        status: step.status,
        note,
        capitalNote: (id) => `fee collection (collections #${id})`,
      });
      step.collectionId = rec.collectionId;
      step.capitalEventId = rec.capitalEventId;
    } catch (e) {
      // Nothing was recorded (one transaction). Live, the next run records it from the
      // receipt (reconcileSentCollects); a dry run simply counts it again.
      step.status = 'failed';
      step.reason = `collected ${fmtHype(collected)} HYPE (${out.status}) but it could not be recorded: ${errMsg(e)}`;
      say(`${role}: ${step.reason}${out.dryRun ? '' : '; the next run records it from its receipt'}`);
      log.error('collection not recorded', { role, collectTx: step.collectTx, error: errMsg(e) });
      res.status = 'failed';
      res.reason = step.reason;
      continue;
    }
    say(
      `${role}: collected ${fmtHype(collected)} HYPE (${step.status})${step.collectTx ? `, tx ${step.collectTx}` : ''}${role === 'AGENT' ? ', recorded as capital (fee_in)' : ''}`,
    );
    if (!out.dryRun) {
      try {
        step.owedAfter = await owedTo(splitter, address);
      } catch {
        step.owedAfter = null;
      }
    }
  }

  if (test) {
    for (const s of res.collections) {
      say(
        `${s.role}: owed before ${s.owedBefore === null ? 'unknown' : fmtHype(s.owedBefore)}, collected ${s.amount === null ? 'none' : fmtHype(s.amount)}, owed after ${s.owedAfter === null ? 'unknown' : fmtHype(s.owedAfter)}`,
      );
    }
    const [a, b] = res.collections.map((s) => (s.status === 'done' || s.status === 'simulated' ? s.amount : null));
    if (a !== null && a !== undefined && b !== null && b !== undefined) {
      const diff = a > b ? a - b : b - a;
      say(diff <= 1n ? `50/50 check: equal (${fmtHype(a)} and ${fmtHype(b)} HYPE)` : `50/50 check: NOT equal (${fmtHype(a)} vs ${fmtHype(b)} HYPE)`);
    } else {
      say('50/50 check: not both wallets collected in this run');
    }
  }

  for (const w of res.warnings) log.warn('fees dry-run warning', { warning: w });
  log.info('fees run finished', {
    status: res.status,
    dryRun,
    collected: res.collections.map((c) => ({ role: c.role, status: c.status, amount: c.amount })),
  });
  return res;
}
