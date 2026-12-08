/**
 * The launch watcher (phase 1). Each tick:
 *   1. reads TokenLaunched events from the saved cursor + 1 to the latest block
 *      (batched), stores each launch idempotently and saves the cursor in the
 *      same transaction as the batch, so a restart neither misses nor doubles
 *   2. cross-checks and fills from /api/tokens?sort=new&limit=100; a token only
 *      the API knows is stored with source 'api' and scanned like any other
 *   3. scans what is due: new launches first, then 'skip' tokens on their
 *      rescan cadence (pass and refused are final)
 *   4. retries builder checks that failed for a transient reason
 *   5. the late-confirmation re-checks (src/builder/confirm.ts): a pass that is
 *      builder ok but not confirmed by the project is checked again every few
 *      minutes for a few hours after its launch, at most once a minute here
 * Read-only: no transaction is ever sent, nothing is posted. A failure is
 * logged and the loop continues.
 */
import { db, kvGet, kvSet, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import * as api from '../montra/api.js';
import * as events from '../montra/events.js';
import { runBuilderCheck } from '../builder/index.js';
import { CONFIRM_RULES, runConfirmPass } from '../builder/confirm.js';
import { formatScanLine } from './format.js';
import { CURSOR_KEY, SCAN_RULES } from './rules.js';
import { scanToken, type ScanOutcome } from './scanner.js';
import { builderDue, dueTokens, getSignal, pruneScanRuns, upsertApiLaunch, upsertChainLaunch } from './store.js';

const log = logger('watcher');
/** scan_runs retention runs at most this often (each run deletes in small batches). */
const PRUNE_EVERY_SEC = 600;

export interface WatcherOptions {
  /** Start this many blocks back from the latest block on the first tick, ignoring the saved cursor. */
  sinceBlocks?: number;
  /** One pass: ingest up to the latest block, scan everything due once, no per-tick cap. */
  once?: boolean;
  /** Where the per-token lines go (default stdout). */
  onLine?: (line: string) => void;
}

export interface TickReport {
  fromBlock: bigint | null;
  toBlock: bigint | null;
  events: number;
  newLaunches: number;
  apiOnly: number;
  scanned: number;
  pass: number;
  refused: number;
  skip: number;
  builder: number;
  errors: number;
}

export class Watcher {
  private sinceApplied = false;
  private latest: bigint | null = null;
  private stopped = false;
  private idleMs = 0;
  private lastPruneAt = 0;
  private lastConfirmAt = 0;
  /** Cards of the newest list past its first page, refreshed every listDeepEverySec. */
  private deepCards = new Map<string, api.ApiToken>();
  private deepAt = 0;

  constructor(private readonly opts: WatcherOptions = {}) {}

  private emit(line: string): void {
    (this.opts.onLine ?? ((l: string) => process.stdout.write(`${l}\n`)))(line);
  }

  stop(): void {
    this.stopped = true;
  }

  /** Reads launch events in batches up to the latest block. Returns the scanned range. */
  async ingest(report: TickReport): Promise<void> {
    const latest = await events.latestBlock();
    this.latest = latest;
    const saved = kvGet(CURSOR_KEY);
    let from: bigint;
    if (this.opts.sinceBlocks !== undefined && !this.sinceApplied) {
      this.sinceApplied = true;
      from = latest - BigInt(Math.max(0, Math.floor(this.opts.sinceBlocks))) + 1n;
      if (from < 0n) from = 0n;
      this.emit(`# reading launches from block ${from} (${this.opts.sinceBlocks} blocks back from ${latest}), saved cursor ${saved ?? 'none'}`);
    } else if (saved !== undefined) {
      from = BigInt(saved) + 1n;
    } else {
      from = await events.startBlock();
    }
    const maxBatches = this.opts.once ? Number.MAX_SAFE_INTEGER : SCAN_RULES.maxBatchesPerTick;
    for (let i = 0; i < maxBatches && from <= latest && !this.stopped; i++) {
      const to = from + BigInt(SCAN_RULES.maxBlocksPerBatch) - 1n < latest ? from + BigInt(SCAN_RULES.maxBlocksPerBatch) - 1n : latest;
      const evs = await events.fetchLaunchEvents(from, to);
      const at = now();
      let inserted = 0;
      // The batch and its cursor are stored together: all or nothing.
      db().transaction(() => {
        for (const ev of evs) if (upsertChainLaunch(ev, at) === 'inserted') inserted += 1;
        kvSet(CURSOR_KEY, to.toString());
      }).immediate();
      report.fromBlock ??= from;
      report.toBlock = to;
      report.events += evs.length;
      report.newLaunches += inserted;
      from = to + 1n;
    }
  }

  /** Cross-check and fill from the API's newest tokens. Returns the cards by token. */
  async crossCheck(report: TickReport): Promise<Map<string, api.ApiToken>> {
    const cards = new Map<string, api.ApiToken>();
    const list = await api.listTokens({ sort: 'new', limit: 100 });
    if (!list) {
      log.warn('api cross-check unavailable: /api/tokens answered nothing');
      return cards;
    }
    const at = now();
    for (const card of list) {
      const token = card.address.toLowerCase();
      cards.set(token, card);
      const r = upsertApiLaunch(card, at);
      if (r.action === 'inserted') report.apiOnly += 1;
      if (r.mismatches.length) log.warn('chain and API disagree', { token, fields: r.mismatches });
    }
    await this.refreshDeepCards(list, at);
    for (const [token, card] of this.deepCards) if (!cards.has(token)) cards.set(token, card);
    return cards;
  }

  /**
   * Reads the newest list past its first page, at most every listDeepEverySec,
   * until a page reaches launches older than the rescan window (or listMaxPages).
   * These cards only feed rescans: a token still waiting for holders reads its
   * holder count from them instead of asking for its own detail every time. A
   * card here is up to listDeepEverySec old; a full scan always reads the
   * token's fresh detail. A page that fails ends the pass: the tokens past it
   * fall back to their own slower detail calls.
   */
  private async refreshDeepCards(first: readonly api.ApiToken[], at: number): Promise<void> {
    if (at - this.deepAt < SCAN_RULES.listDeepEverySec) return;
    this.deepAt = at;
    const cutoff = at - SCAN_RULES.rescanWindowSec;
    const reachesCutoff = (page: readonly api.ApiToken[]): boolean => {
      const oldest = page[page.length - 1]?.launchedAt ?? null;
      return oldest !== null && oldest < cutoff;
    };
    const deep = new Map<string, api.ApiToken>();
    let last: readonly api.ApiToken[] = first;
    for (let page = 2; page <= SCAN_RULES.listMaxPages && last.length >= 100 && !reachesCutoff(last) && !this.stopped; page++) {
      const cardsOfPage = await api.listTokens({ sort: 'new', limit: 100, page });
      if (!cardsOfPage || cardsOfPage.length === 0) break;
      for (const card of cardsOfPage) deep.set(card.address.toLowerCase(), card);
      last = cardsOfPage;
    }
    this.deepCards = deep;
  }

  private count(report: TickReport, o: ScanOutcome): void {
    report.scanned += 1;
    report[o.status] += 1;
  }

  private async scanAll(tokens: string[], cards: ReadonlyMap<string, api.ApiToken>, report: TickReport): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < tokens.length && !this.stopped) {
        const token = tokens[next++]!;
        try {
          const o = await scanToken(token, { cards });
          this.count(report, o);
          // One line when a token is first seen and one when its status changes (every line with --once).
          if (this.opts.once || (o.mode !== 'final' && o.previousStatus !== o.status)) this.emit(formatScanLine(o));
        } catch (e) {
          report.errors += 1;
          log.error('scan failed', { token, error: errMsg(e) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SCAN_RULES.scanConcurrency, tokens.length) }, worker));
  }

  private async retryBuilders(report: TickReport): Promise<void> {
    for (const token of builderDue(now()).slice(0, this.opts.once ? undefined : 5)) {
      if (this.stopped) return;
      try {
        const b = await runBuilderCheck(token as `0x${string}`);
        report.builder += 1;
        const sig = getSignal(token);
        if (sig) {
          const reasons = JSON.parse(sig.onchain_reasons) as string[];
          this.emit(
            formatScanLine({
              status: sig.onchain_status,
              score: sig.onchain_score,
              symbol: sig.symbol,
              token,
              summary: `passed: ${reasons.join(', ')}`,
              reasons,
              builder: b,
            }),
          );
        }
      } catch (e) {
        report.errors += 1;
        log.error('builder retry failed', { token, error: errMsg(e) });
      }
    }
  }

  /** The late-confirmation re-checks, at most once per CONFIRM_RULES.passEverySec. Never throws. */
  private async confirmIfDue(): Promise<void> {
    const t = now();
    if (t - this.lastConfirmAt < CONFIRM_RULES.passEverySec || this.stopped) return;
    this.lastConfirmAt = t;
    const r = await runConfirmPass();
    if (r.confirmed > 0) this.emit(`# confirmed by the project: ${r.confirmed} token(s), buy window open`);
    if (r.checked > 0 || r.confirmed > 0) log.info('late confirmation pass', { ...r });
  }

  /** scan_runs retention (7 days), at most once per PRUNE_EVERY_SEC. Never throws. */
  private async pruneIfDue(): Promise<void> {
    const t = now();
    if (t - this.lastPruneAt < PRUNE_EVERY_SEC) return;
    this.lastPruneAt = t;
    try {
      const n = await pruneScanRuns(t);
      if (n > 0) log.info('old scan_runs deleted', { rows: n });
    } catch (e) {
      log.error('scan_runs retention failed', { error: errMsg(e) });
    }
  }

  /** One full pass. Never throws. */
  async tick(): Promise<TickReport> {
    const report: TickReport = {
      fromBlock: null,
      toBlock: null,
      events: 0,
      newLaunches: 0,
      apiOnly: 0,
      scanned: 0,
      pass: 0,
      refused: 0,
      skip: 0,
      builder: 0,
      errors: 0,
    };
    try {
      await this.ingest(report);
    } catch (e) {
      report.errors += 1;
      log.error('launch events failed, cursor kept', { error: errMsg(e) });
    }
    let cards = new Map<string, api.ApiToken>();
    try {
      cards = await this.crossCheck(report);
    } catch (e) {
      report.errors += 1;
      log.error('api cross-check failed', { error: errMsg(e) });
    }
    try {
      const due = dueTokens({
        nowSec: now(),
        latestBlock: this.latest === null ? null : Number(this.latest),
        listed: new Set(cards.keys()),
        // Only while the list answers: with the API down nobody can tell indexed from not, and one pass scans everything.
        deferUnlisted: cards.size > 0 && !this.opts.once,
      });
      const batch = this.opts.once ? due : due.slice(0, SCAN_RULES.maxScansPerTick);
      await this.scanAll(
        batch.map((d) => d.token),
        cards,
        report,
      );
      await this.retryBuilders(report);
    } catch (e) {
      report.errors += 1;
      log.error('scan pass failed', { error: errMsg(e) });
    }
    await this.confirmIfDue();
    await this.pruneIfDue();
    return report;
  }

  /** Tails launches until stop() (or one pass with `once`). */
  async run(): Promise<TickReport[]> {
    const reports: TickReport[] = [];
    do {
      const started = Date.now();
      const r = await this.tick();
      reports.push(r);
      if (this.opts.once) break;
      // Back off while everything fails (API or RPC down), up to a minute.
      this.idleMs = r.errors > 0 && r.scanned === 0 && r.events === 0 ? Math.min(60_000, Math.max(SCAN_RULES.loopMs, this.idleMs * 2)) : SCAN_RULES.loopMs;
      const wait = Math.max(0, this.idleMs - (Date.now() - started));
      await new Promise((res) => setTimeout(res, wait));
      if (reports.length > 50) reports.splice(0, reports.length - 50);
    } while (!this.stopped);
    return reports;
  }
}
