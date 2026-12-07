/** Shared fixtures for the jobs tests. No network, no keys, in-memory database only. */
import { parseEther, type Hex } from 'viem';
import { db, now } from '../../src/db.js';
import { riskSchema, type Risk } from '../../src/risk.js';
import type { TxOutcome, TxRequest } from '../../src/sender.js';

/** HYPE amounts in wei. The tests price HYPE at 1 USD, so H(60) reads as "$60". */
export const H = (n: number | string): bigint => parseEther(String(n));

export const AGENT = '0x1111111111111111111111111111111111111111';
export const BUYBACK = '0x2222222222222222222222222222222222222222';
export const DEPLOYER = '0x3333333333333333333333333333333333333333';
export const COSTS = '0x4444444444444444444444444444444444444444';
export const TOKEN = '0x5555555555555555555555555555555555555555';
export const SPLITTER = '0x6666666666666666666666666666666666666666';
export const ROUTER = '0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157';

export function riskFixture(over: Record<string, unknown> = {}): Risk {
  return riskSchema.parse({
    maxTradeUsd: 10,
    maxTradeHype: 1,
    maxOpenPositions: 3,
    maxTradesPerDay: 10,
    dailyLossStopUsd: -10,
    totalDrawdownStopPct: -50,
    gasReserveHype: 0.1,
    slippageBps: 150,
    minOnchainScore: 70,
    buyWithoutGithub: false,
    noGithubSizePct: 50,
    weakBuilderSizePct: 75,
    maxSellImpactPct: 5,
    callMaxAgeSec: 600,
    exits: {
      stopLossPct: -35,
      trailingStopPct: 25,
      takeProfit: [{ atMultiple: 2, sellPct: 50 }],
      liquidityBreakPct: 30,
      timeStopHours: 48,
    },
    posting: { maxPostsPerHour: 6, minScore: 60 },
    capital: { startingUsd: 100 },
    fees: { schedule: 'every 6h' },
    buyback: { schedule: 'daily 21:00', minBalanceHype: 0.25, maxClipHype: 0.5, maxClipImpactPct: 2 },
    settlement: {
      schedule: 'weekly sun 20:00',
      minProfitUsd: 20,
      buybackPct: 60,
      costsPct: 10,
      staysPct: 30,
      liveApprovalsRequired: 2,
    },
    launch: { maxFirstBuyHype: 0 },
    testTrade: { maxHype: 0.05 },
    timezone: 'Africa/Tunis',
    ...over,
  });
}

export function addCapital(type: 'start' | 'fee_in' | 'top_up', hype: number | string, dryRun = true, at = now()): void {
  db()
    .prepare('insert into capital_events (at, type, amount_wei, usd_per_hype, tx_hash, note, dry_run) values (?, ?, ?, 1, null, null, ?)')
    .run(at, type, H(hype).toString(), dryRun ? 1 : 0);
}

/** A closed round trip: a buy of `cost` HYPE and a sell for `proceeds` HYPE (journal rows the paper wallet reads). */
export function addClosedPosition(o: {
  cost: number | string;
  proceeds: number | string;
  closedAt?: number;
  dryRun?: boolean;
  sellUsd?: number | null;
  token?: string;
}): number {
  const dry = (o.dryRun ?? true) ? 1 : 0;
  const closedAt = o.closedAt ?? now();
  const token = o.token ?? '0x7777777777777777777777777777777777777777';
  const id = Number(
    db()
      .prepare(
        `insert into positions (token, opened_at, closed_at, status, dry_run, cost_wei, tokens_bought, tokens_left, proceeds_wei)
         values (?, ?, ?, 'closed', ?, ?, '1000', '0', ?)`,
      )
      .run(token, closedAt - 3600, closedAt, dry, H(o.cost).toString(), H(o.proceeds).toString()).lastInsertRowid,
  );
  const status = dry ? 'simulated' : 'confirmed';
  db()
    .prepare(
      `insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, usd_per_hype, status) values (?, ?, 'buy', ?, ?, ?, '1000', 1, ?)`,
    )
    .run(id, token, closedAt - 3600, dry, H(o.cost).toString(), status);
  db()
    .prepare(
      `insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, usd_per_hype, status) values (?, ?, 'sell', ?, ?, '1000', ?, ?, ?)`,
    )
    .run(id, token, closedAt, dry, H(o.proceeds).toString(), o.sellUsd === undefined ? 1 : o.sellUsd, status);
  return id;
}

export function addOpenPosition(cost: number | string, dryRun = true): number {
  const dry = dryRun ? 1 : 0;
  const id = Number(
    db()
      .prepare(
        `insert into positions (token, opened_at, status, dry_run, cost_wei, tokens_bought, tokens_left) values (?, ?, 'open', ?, ?, '1000', '1000')`,
      )
      .run('0x8888888888888888888888888888888888888888', now(), dry, H(cost).toString()).lastInsertRowid,
  );
  db()
    .prepare(`insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, status) values (?, ?, 'buy', ?, ?, ?, '1000', ?)`)
    .run(id, '0x8888888888888888888888888888888888888888', now(), dry, H(cost).toString(), dryRun ? 'simulated' : 'confirmed');
  return id;
}

export function addCollection(role: string, hype: number | string, dryRun = true, status = dryRun ? 'simulated' : 'done', at = now()): void {
  db()
    .prepare('insert into collections (at, role, amount_wei, distribute_tx, collect_tx, dry_run, status, note) values (?, ?, ?, null, null, ?, ?, null)')
    .run(at, role, H(hype).toString(), dryRun ? 1 : 0, status);
}

export function rows<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  return db().prepare(sql).all(...params) as T[];
}

/** A dry-run sendTx outcome (what the real one returns when it simulates). */
export function simulated(extra: Partial<TxOutcome> = {}): TxOutcome {
  return { ok: true, status: 'simulated', dryRun: true, sendId: 0, ...extra };
}

/** Records a sends row the way the real send function does, for fakes that stand in for it. */
export function recordSend(req: TxRequest, status: string, dryRun: boolean, txHash: string | null): number {
  const ref = req.purpose === 'settle_transfer' && req.settlementId ? String(req.settlementId) : (req.ref?.toLowerCase() ?? null);
  return Number(
    db()
      .prepare(
        `insert into sends (at, role, purpose, to_addr, value_wei, dry_run, status, tx_hash, ref) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(now(), req.role, req.purpose, req.to.toLowerCase(), (req.value ?? 0n).toString(), dryRun ? 1 : 0, status, txHash, ref)
      .lastInsertRowid,
  );
}

let n = 0;
export const fakeHash = (): Hex => `0x${(++n).toString(16).padStart(64, '0')}` as Hex;
