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

export type PostKind = 'signal' | 'call' | 'exit' | 'buyback' | 'settlement' | 'recap' | 'alert' | 'builders' | 'confirmed' | 'perps';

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
  /** Montra pool id (bytes32) for the DexScreener link. Null or missing: no link. */
  poolId?: string | null;
  /** The project's X profile (x.com or twitter.com profile link). Null or missing: no button. */
  xUrl?: string | null;
  /** The top builder reason stored on the signal. */
  builderReason?: string | null;
  /** Seconds since the launch at the moment of the call. */
  launchAgeSec?: number | null;
  /** Key on-chain numbers from the stored scan; each null when unknown (left out of the post). */
  facts?: TokenFactsPayload | null;
  /** A copy buy: how many followed top wallets bought it (src/agent/copy.ts). Null or missing: a signal buy. */
  copyWallets?: number | null;
  /** What the repo contains, 2 to 3 short plain lines (src/builder/snapshot.ts repoLines). Untrusted repo text: escaped by the formatter. */
  repoLines?: string[] | null;
}

export interface TokenFactsPayload {
  holders: number | null;
  top10Pct: number | null;
  creatorPct: number | null;
  liquidityUsd: number | null;
  /** HYPE (decimal string) on the quote side of the pool. */
  liquidityHype: string | null;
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
  // Optional context for the post (all filled from stored rows; unknown stays null):
  name?: string | null;
  /** The exit rule that fired: 'take_profit', 'trailing_stop', 'stop_loss', 'time_stop', 'liquidity_break'. */
  exitKind?: string | null;
  poolId?: string | null;
  githubUrl?: string | null;
  xUrl?: string | null;
  /** Price multiple of this sale vs the entry (HYPE per token received over HYPE per token paid). */
  multiple?: number | null;
  /** HYPE spent on the position (fees included), decimal string. */
  costHype?: string | null;
  /** HYPE received from every sale of the position so far (after gas), decimal string. */
  proceedsTotalHype?: string | null;
  /** Tokens still held after this sale, decimal string. */
  tokensLeft?: string | null;
  /** The position is closed after this sale. */
  closed?: boolean | null;
  /** Closed with tokens kept in the wallet as a moonbag. */
  moonbag?: boolean | null;
  /** Market cap in USD from the pool's spot price read for this exit. */
  mcapUsd?: number | null;
  /** USD per HYPE used for the USD figures. */
  usdPerHype?: number | null;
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

/** A Builders List status change (src/builder/recheck.ts): bot subscribers only, never X. */
export interface BuildersUpdatePayload {
  token: Address;
  name: string | null;
  symbol: string | null;
  /** The status before ('active' | 'flagged' | 'removed'), null for a new listing. */
  from: string | null;
  to: 'active' | 'flagged' | 'removed';
  /** The plain reason of the change. */
  reason: string;
  githubUrl: string | null;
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
  builders: BuildersUpdatePayload;
  /**
   * A late confirmation (src/builder/confirm.ts): the project confirmed a token it
   * had not named at launch and a fresh on-chain re-check passed. Posted once, like
   * a new signal, from the stored row. Telegram only (bot subscribers and the chat).
   */
  confirmed: SignalPayload;
  /** Hyperliquid perps posts go through publishPerps() (src/posting/index.ts), never publish(). */
  perps: never;
}

export interface PublishResult {
  /** True when at least one channel posted (or printed, in POST_DRY_RUN). */
  posted: boolean;
  /** posts table row ids created by this call. */
  postIds: number[];
  /** Why nothing was posted (duplicate, paused, below min score, rate limited, refused signal...). */
  reason?: string;
}
