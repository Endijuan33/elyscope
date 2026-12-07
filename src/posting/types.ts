/**
 * Posting contract shared by the poster, the trading agent and the jobs.
 * INTERFACE OWNED BY CORE (keep these names and shapes). Implementation: src/posting/*.
 *
 * Rules every implementation keeps:
 * - Everything posted is generated from stored rows / these payloads, never free text from outside.
 * - POST_DRY_RUN=true prints instead of sending, and still records a posts row (dry_run = 1).
 * - 'call' records its posts row BEFORE publish() returns: the send function refuses a
 *   trade_buy without it ("the call goes out before the buy").
 * - PAUSED stops signal, call and recap posts. Alerts always go out (to the owner chat).
 * - No em dashes or en dashes in any text. Plain words, no hype, no "buy now", no price talk.
 */
import type { Address } from '../config.js';

export type PostKind = 'signal' | 'call' | 'exit' | 'buyback' | 'settlement' | 'recap' | 'alert';

/** The poster loads the signals row itself. */
export interface SignalPayload {
  token: Address;
}

export interface CallPayload {
  token: Address;
  symbol: string | null;
  name: string | null;
  /** HYPE amount as a decimal string, e.g. "0.16". */
  sizeHype: string;
  sizeUsd: number | null;
  /** Market cap in USD at the moment of the call, from the pool's spot price. Null when unknown. */
  entryMcapUsd?: number | null;
  onchainScore: number;
  builderScore: number | null;
  builderVerdict: 'ok' | 'weak' | 'none' | 'unknown' | 'red_flag';
  githubUrl: string | null;
  dryRun: boolean;
}

export interface ExitPayload {
  positionId: number;
  token: Address;
  symbol: string | null;
  /** e.g. "stop loss -35%", "take profit 2x (50%)", "trailing stop", "time stop 48h", "liquidity break". */
  reason: string;
  soldTokens: string;
  proceedsHype: string | null;
  /** Realized only when the position is fully closed; null otherwise. */
  pnlHype: string | null;
  pnlPct: number | null;
  txHash: string | null;
  dryRun: boolean;
}

export interface BuybackPayload {
  runId: string;
  source: 'buyback' | 'settlement';
  hypeIn: string;
  tokensBurned: string | null;
  swapTx: string | null;
  burnTx: string | null;
  dryRun: boolean;
}

export interface SettlementPayload {
  settlementId: number;
  week: string;
  action: 'settle' | 'roll' | 'skip';
  profitHype: string | null;
  buybackHype: string | null;
  costsHype: string | null;
  staysHype: string | null;
  reason: string;
  txs: string[];
  dryRun: boolean;
}

export interface RecapPayload {
  week: string;
  trades: number;
  winRatePct: number | null;
  realizedHype: string | null;
  realizedUsd: number | null;
  feesInHype: string | null;
  burnedWeek: string | null;
  burnedTotal: string | null;
  walletValueHype: string | null;
  /** Human time of the next settlement, e.g. "Sun 20:00 (Tunis)". */
  nextSettlement: string;
}

export interface AlertPayload {
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface PayloadByKind {
  signal: SignalPayload;
  call: CallPayload;
  exit: ExitPayload;
  buyback: BuybackPayload;
  settlement: SettlementPayload;
  recap: RecapPayload;
  alert: AlertPayload;
}

export interface PublishResult {
  /** True when at least one channel posted (or printed, in POST_DRY_RUN). */
  posted: boolean;
  /** posts table row ids created by this call. */
  postIds: number[];
  /** Why nothing was posted (duplicate, paused, below min score, rate limited, refused signal...). */
  reason?: string;
}
