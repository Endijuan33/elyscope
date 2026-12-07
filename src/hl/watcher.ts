/**
 * The Hyperliquid watcher (signals only). Each tick:
 *   1. discovery: new HyperEVM pools (GeckoTerminal new_pools), the latest
 *      DexScreener profiles and boosts on hyperevm / hyperliquid, and new
 *      HyperCore spot tokens (the info API's spot metadata, by token index);
 *      every token is stored once (hl_signals), a token whose launch is older
 *      than a day when first seen is stored as 'old' and never scanned
 *   2. checks on what is due (new first, then young skips on their cadence):
 *      DexScreener pairs (one call per chain for the whole batch), GeckoTerminal
 *      token info (links, holders, top 10), HyperCore genesis and order book
 *   3. the GitHub builder check (src/builder) on passes, with the token's links
 * Read-only: holds no key, sends no transaction, posts nothing (the poster
 * posts). The trading agent never reads hl_signals. Never throws: a failed
 * call leaves the data unknown and the loop goes on.
 */
import { checkBuilderLinks } from '../builder/index.js';
import { kvGet, kvSet, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import type { ApiLinks } from '../montra/api.js';
import { aggregate, runChecks, type HlInput } from './checks.js';
import { HL_RULES, type HlChain } from './rules.js';
import {
  coreBidDepth,
  coreSpotMeta,
  coreTokenDetails,
  dexProfiles,
  dexTokens,
  evmLatestBlock,
  evmNewPools,
  WHYPE,
  geckoNewPools,
  geckoTokenInfo,
  mergeLinks,
  type CoreToken,
  type DexTokenData,
} from './sources.js';
import {
  earlierSameTicker,
  getHl,
  hlBuilderDue,
  hlDue,
  hlKey,
  isKnown,
  parseJson,
  saveHlBuilder,
  saveHlScan,
  setCreatedAt,
  upsertCandidate,
  type HlRow,
} from './store.js';
import { EMPTY_MARKET, type CoreDetails, type HlCandidate, type HlLinks, type HlMarket, type HlTokenInfo } from './types.js';

const log = logger('hl-watcher');

export const CORE_INDEX_KEY = 'hl:core:max_index';
/** The last HyperEVM block whose new pools were read. */
export const EVM_CURSOR_KEY = 'hl:evm:last_block';
/** HyperCore tokens seen but not tradeable yet: { tokenId: first seen (unix seconds) }. */
export const CORE_PENDING_KEY = 'hl:core:pending';
const CORE_PENDING_MAX_SEC = 7 * 86_400;
const CORE_PENDING_MAX = 50;

function loadPending(): Record<string, number> {
  const v = parseJson<Record<string, unknown>>(kvGet(CORE_PENDING_KEY));
  const out: Record<string, number> = {};
  if (v && typeof v === 'object') for (const [k, t] of Object.entries(v)) if (/^0x[0-9a-f]{32}$/.test(k) && typeof t === 'number') out[k] = t;
  return out;
}

function savePending(p: Record<string, number>): void {
  const newest = Object.entries(p)
    .sort((a, b) => b[1] - a[1])
    .slice(0, CORE_PENDING_MAX);
  kvSet(CORE_PENDING_KEY, JSON.stringify(Object.fromEntries(newest)));
}

export interface HlTickReport {
  discovered: { hyperevm: number; hypercore: number };
  old: number;
  scanned: number;
  pass: number;
  refused: number;
  skip: number;
  builder: number;
  errors: number;
}

export interface HlWatcherOptions {
  once?: boolean;
  onLine?: (line: string) => void;
  nowSec?: () => number;
}

/** What a scan stores in raw_json and reuses on the next rescan. */
interface HlRaw {
  info?: HlTokenInfo | null;
  core?: CoreDetails | null;
  dex?: { pairs: number } | null;
}

const short = (a: string): string => (a.length > 14 ? `${a.slice(0, 6)}..${a.slice(-4)}` : a);

export function hlLine(chain: HlChain, symbol: string | null, address: string, status: string, score: number, reasons: string[]): string {
  const word = status === 'pass' ? `PASS ${score}` : status === 'refused' ? 'REFUSED' : 'SKIP';
  const lead = status === 'pass' ? 'passed: ' : '';
  return `${word} ${symbol ? `$${symbol}` : '$?'} ${chain} ${short(address)}: ${lead}${reasons.join(', ')}`;
}

/** Hyperliquid links as the builder check reads them (the Montra link shape). */
export function builderLinks(l: HlLinks | null): ApiLinks {
  const others = l?.others ?? [];
  return {
    description: l?.description ?? null,
    website: l?.website ?? null,
    twitter: l?.twitter ?? null,
    telegram: l?.telegram ?? null,
    discord: l?.discord ?? null,
    extra: others.length ? others.join(' ') : null,
    github: others.filter((u) => /^https?:\/\/(www\.)?github\.com\//i.test(u)),
  };
}

/** Prefers b's known numbers over a's. */
function mergeMarket(a: HlMarket | null, b: HlMarket | null): HlMarket | null {
  if (!a && !b) return null;
  const x = a ?? EMPTY_MARKET;
  const y = b ?? EMPTY_MARKET;
  const out = { ...x };
  for (const k of Object.keys(EMPTY_MARKET) as Array<keyof HlMarket>) {
    if (y[k] !== null && y[k] !== undefined) (out as Record<string, unknown>)[k] = y[k];
  }
  return out;
}

export class HlWatcher {
  private stopped = false;
  private lastCoreAt = 0;
  private lastProfilesAt = 0;
  private coreTokens: CoreToken[] = [];
  private idleMs: number = HL_RULES.loopMs;

  constructor(private readonly opts: HlWatcherOptions = {}) {}

  private t(): number {
    return this.opts.nowSec ? this.opts.nowSec() : now();
  }

  private emit(line: string): void {
    (this.opts.onLine ?? ((l: string) => process.stdout.write(`${l}\n`)))(line);
  }

  stop(): void {
    this.stopped = true;
  }

  private store(c: HlCandidate, report: HlTickReport, coin: string | null = null): void {
    const r = upsertCandidate(c, this.t(), { coin });
    if (r !== 'inserted') return;
    const row = getHl(hlKey(c.chain, c.address));
    if (row?.status === 'old') report.old += 1;
    else report.discovered[c.chain] += 1;
  }

  /** New HyperEVM pools from GeckoTerminal. */
  async discoverGecko(report: HlTickReport): Promise<void> {
    const pools = await geckoNewPools('hyperevm');
    if (pools === null) {
      report.errors += 1;
      return;
    }
    for (const c of pools) this.store(c, report);
  }

  /**
   * New HyperEVM pools straight from the chain (PairCreated / PoolCreated of
   * every Uniswap-style factory), read in small block ranges from the saved
   * cursor. Each side that is not WHYPE is a candidate; DexScreener tells its
   * name and its first pool, so an established token that only got a new pool
   * is stored as 'old' and never scanned. The cursor only moves past ranges
   * that were read.
   */
  async discoverEvmChain(report: HlTickReport): Promise<void> {
    const latest = await evmLatestBlock();
    if (latest === null) {
      report.errors += 1;
      return;
    }
    const saved = kvGet(EVM_CURSOR_KEY);
    const cursor = saved !== undefined && /^\d+$/.test(saved) ? Number(saved) : null;
    let from = cursor === null ? latest - HL_RULES.evmFirstRunBlocks : Math.max(cursor + 1, latest - HL_RULES.evmMaxCatchUpBlocks);
    const pools = new Map<string, { pool: string; factory: string }>();
    while (from <= latest && !this.stopped) {
      const to = Math.min(latest, from + HL_RULES.evmBlocksPerCall - 1);
      const events = await evmNewPools(from, to);
      if (events === null) {
        report.errors += 1;
        break;
      }
      for (const ev of events) for (const t of ev.tokens) if (t !== WHYPE && !pools.has(t)) pools.set(t, { pool: ev.pool, factory: ev.factory });
      kvSet(EVM_CURSOR_KEY, String(to));
      from = to + 1;
    }
    const fresh = [...pools.keys()].filter((a) => !isKnown(hlKey('hyperevm', a)));
    for (let i = 0; i < fresh.length; i += 30) {
      const batch = fresh.slice(i, i + 30);
      const dex = await dexTokens('hyperevm', batch);
      for (const a of batch) {
        const d = dex?.get(a) ?? null;
        const p = pools.get(a)!;
        this.store(
          {
            chain: 'hyperevm',
            address: a,
            name: d?.name ?? null,
            symbol: d?.symbol ?? null,
            // Not on DexScreener yet: the pool was created in the blocks just read.
            createdAt: d?.createdAt ?? this.t(),
            source: 'hyperevm_rpc',
            pool: d?.market.pair ?? p.pool,
            dex: null,
            market: d?.market ?? null,
            links: d?.links ?? null,
          },
          report,
        );
      }
    }
  }

  /** DexScreener profiles and boosts: only tokens not stored yet, their pair creation time read in one batch per chain. */
  async discoverProfiles(report: HlTickReport): Promise<void> {
    if (!this.opts.once && this.t() - this.lastProfilesAt < HL_RULES.dexProfilesEverySec) return;
    this.lastProfilesAt = this.t();
    const list = await dexProfiles();
    if (list === null) {
      report.errors += 1;
      return;
    }
    const fresh = list.filter((c) => !isKnown(hlKey(c.chain, c.address)));
    for (const chain of ['hyperevm', 'hypercore'] as const) {
      const mine = fresh.filter((c) => c.chain === chain);
      if (!mine.length) continue;
      const pairs = await dexTokens(chain === 'hyperevm' ? 'hyperevm' : 'hyperliquid', mine.map((c) => c.address));
      for (const c of mine) {
        const d = pairs?.get(c.address) ?? null;
        this.store(
          {
            ...c,
            name: d?.name ?? null,
            symbol: d?.symbol ?? null,
            createdAt: d?.createdAt ?? null,
            pool: d?.market.pair ?? null,
            market: d?.market ?? null,
            links: mergeLinks(c.links, d?.links ?? null),
          },
          report,
        );
      }
    }
  }

  /**
   * New HyperCore spot tokens by token index (the first run looks at the newest
   * few only). A token is stored once it is deployed and has its USDC pair; one
   * that is not there yet (deploy auction, genesis pending) is kept in a small
   * pending list and looked at again on the next passes, for up to a week. Its
   * launch is then the moment it was first seen tradeable, not the deploy.
   */
  async discoverCore(report: HlTickReport): Promise<void> {
    if (!this.opts.once && this.t() - this.lastCoreAt < HL_RULES.coreEverySec) return;
    this.lastCoreAt = this.t();
    const tokens = await coreSpotMeta();
    if (tokens === null) {
      report.errors += 1;
      return;
    }
    if (!tokens.length) return;
    this.coreTokens = tokens;
    const at = this.t();
    const maxIndex = tokens[tokens.length - 1]!.index;
    const saved = kvGet(CORE_INDEX_KEY);
    const from = saved !== undefined && /^\d+$/.test(saved) ? Number(saved) : null;
    const pending = loadPending();
    // Token 0 is USDC, the quote of every pair: never a launch.
    const listed = tokens.filter((t) => t.index > 0);
    const fresh = from === null ? listed.slice(-HL_RULES.coreFirstRunTokens) : listed.filter((t) => t.index > from || pending[t.tokenId] !== undefined);
    for (const t of fresh) {
      if (this.stopped) break;
      const key = hlKey('hypercore', t.tokenId);
      if (isKnown(key)) {
        delete pending[t.tokenId];
        continue;
      }
      const details = await coreTokenDetails(t.tokenId);
      const tradeable = details !== null && details.deployTime !== null && t.coin !== null && (details.circulatingSupply ?? 0) > 0;
      if (!tradeable) {
        pending[t.tokenId] ??= at;
        continue;
      }
      const wasPending = pending[t.tokenId];
      delete pending[t.tokenId];
      this.store(
        {
          chain: 'hypercore',
          address: t.tokenId,
          name: t.fullName ?? t.name,
          symbol: t.name,
          createdAt: wasPending !== undefined ? at : details.deployTime,
          source: 'hl_info',
          pool: t.coin,
          dex: 'hyperliquid',
          market: null,
          links: null,
        },
        report,
        t.coin,
      );
    }
    for (const [id, since] of Object.entries(pending)) if (at - since > CORE_PENDING_MAX_SEC) delete pending[id];
    savePending(pending);
    kvSet(CORE_INDEX_KEY, String(Math.max(maxIndex, from ?? 0)));
  }

  private coreTickerFor(row: HlRow): HlInput['coreTicker'] {
    if (row.chain !== 'hyperevm' || !row.symbol || !this.coreTokens.length) return null;
    const sym = row.symbol.toLowerCase();
    const t = this.coreTokens.find((x) => x.name.toLowerCase() === sym);
    return t ? { symbol: t.name, linked: t.evmContract === row.address } : null;
  }

  /** Checks one due token and stores the result. */
  async scanRow(row: HlRow, dex: DexTokenData | null, budget: { info: number }, report: HlTickReport): Promise<void> {
    const at = this.t();
    const raw = parseJson<HlRaw>(row.raw_json) ?? {};
    const createdAt = row.created_at ?? dex?.createdAt ?? null;
    if (row.created_at === null && createdAt !== null) {
      setCreatedAt(row.key, createdAt, at);
      if (getHl(row.key)?.status === 'old') return;
    }

    let info = raw.info ?? null;
    let infoAt: number | null = null;
    const infoDue = row.info_at === null || at - row.info_at >= HL_RULES.infoRefreshSec;
    if (infoDue && budget.info > 0) {
      budget.info -= 1;
      const fresh = await geckoTokenInfo(row.chain === 'hyperevm' ? 'hyperevm' : 'hyperliquid', row.address);
      if (fresh) {
        info = fresh;
        infoAt = at;
      }
    }

    let core = raw.core ?? null;
    let market = mergeMarket(parseJson<HlMarket>(row.market_json), dex?.market ?? null);
    if (row.chain === 'hypercore') {
      if (!core || core.deployTime === null) core = (await coreTokenDetails(row.address)) ?? core;
      const t = this.coreTokens.find((x) => x.tokenId === row.address);
      const coin = row.coin ?? t?.coin ?? null;
      const depth = coin ? await coreBidDepth(coin) : null;
      market = mergeMarket(market, {
        ...EMPTY_MARKET,
        bidDepthUsd: depth,
        // DexScreener's 24 h volume and trades win; the info API's day volume fills a gap.
        volume24hUsd: market?.volume24hUsd ?? t?.dayVolumeUsd ?? null,
        priceUsd: market?.priceUsd ?? t?.markPx ?? null,
        pair: market?.pair ?? coin,
      });
    }

    const links = mergeLinks(mergeLinks(info?.links ?? null, dex?.links ?? null), parseJson<HlLinks>(row.links_json));
    const launch = createdAt ?? (row.chain === 'hypercore' ? core?.deployTime ?? null : null);
    const input: HlInput = {
      chain: row.chain,
      name: row.name ?? dex?.name ?? null,
      symbol: row.symbol ?? dex?.symbol ?? null,
      createdAt: launch,
      nowSec: at,
      market,
      info,
      core,
      links,
      earlierSameTicker: earlierSameTicker(row.key, row.symbol ?? dex?.symbol ?? null, launch ?? row.first_seen_at),
      coreTicker: this.coreTickerFor({ ...row, symbol: row.symbol ?? dex?.symbol ?? null }),
    };
    const checks = runChecks(input);
    const windowOpen = at - (launch ?? row.first_seen_at) < HL_RULES.rescanWindowSec;
    const v = aggregate(checks, { windowOpen });
    saveHlScan({
      key: row.key,
      at,
      status: v.status,
      score: v.score,
      reasons: v.reasons,
      checks,
      market,
      links,
      raw: { info, core, dex: dex ? { pairs: dex.pairs } : (raw.dex ?? null) },
      name: input.name,
      symbol: input.symbol,
      infoAt,
    });
    if (launch !== null && row.created_at === null) setCreatedAt(row.key, launch, at);
    report.scanned += 1;
    report[v.status] += 1;
    if (this.opts.once || row.status !== v.status) this.emit(hlLine(row.chain, input.symbol, row.address, v.status, v.score, v.reasons));
  }

  async scanDue(report: HlTickReport): Promise<void> {
    const due = hlDue(this.t(), this.opts.once ? 200 : HL_RULES.maxScansPerTick);
    if (!due.length) return;
    const dexBy = new Map<string, DexTokenData>();
    for (const chain of ['hyperevm', 'hypercore'] as const) {
      const addrs = due.filter((r) => r.chain === chain).map((r) => r.address);
      for (let i = 0; i < addrs.length; i += 30) {
        const m = await dexTokens(chain === 'hyperevm' ? 'hyperevm' : 'hyperliquid', addrs.slice(i, i + 30));
        if (m === null) report.errors += 1;
        for (const [a, d] of m ?? []) dexBy.set(hlKey(chain, a), d);
      }
    }
    const budget = { info: this.opts.once ? Number.MAX_SAFE_INTEGER : HL_RULES.maxInfoCallsPerTick };
    for (const row of due) {
      if (this.stopped) return;
      try {
        await this.scanRow(row, dexBy.get(row.key) ?? null, budget, report);
      } catch (e) {
        report.errors += 1;
        log.error('hl scan failed', { key: row.key, error: errMsg(e) });
      }
    }
  }

  async runBuilders(report: HlTickReport): Promise<void> {
    const at = this.t();
    for (const row of hlBuilderDue(at, this.opts.once ? 50 : HL_RULES.maxBuildersPerTick)) {
      if (this.stopped) return;
      try {
        const prev = parseJson<{ attempts?: unknown }>(row.builder_facts);
        const attempts = (typeof prev?.attempts === 'number' ? prev.attempts : 0) + 1;
        const r = await checkBuilderLinks(
          { name: row.name, symbol: row.symbol, links: builderLinks(parseJson<HlLinks>(row.links_json)), launchedAt: row.created_at },
          { nowSec: at },
        );
        saveHlBuilder(row.key, r.outcome, { ...r.facts, retryable: r.outcome.retryable, attempts }, at);
        report.builder += 1;
        this.emit(`${hlLine(row.chain, row.symbol, row.address, 'pass', row.score ?? 0, [])}builder ${r.outcome.verdict}${r.outcome.score === null ? '' : ` ${r.outcome.score}`}: ${r.outcome.reasons.slice(0, 2).join(', ')}`);
      } catch (e) {
        report.errors += 1;
        log.error('hl builder check failed', { key: row.key, error: errMsg(e) });
      }
    }
  }

  /** One full pass. Never throws. */
  async tick(): Promise<HlTickReport> {
    const report: HlTickReport = { discovered: { hyperevm: 0, hypercore: 0 }, old: 0, scanned: 0, pass: 0, refused: 0, skip: 0, builder: 0, errors: 0 };
    const steps: Array<[string, () => Promise<void>]> = [
      ['hyperevm chain discovery', () => this.discoverEvmChain(report)],
      ['gecko discovery', () => this.discoverGecko(report)],
      ['dexscreener discovery', () => this.discoverProfiles(report)],
      ['hypercore discovery', () => this.discoverCore(report)],
      ['scan', () => this.scanDue(report)],
      ['builder', () => this.runBuilders(report)],
    ];
    for (const [name, step] of steps) {
      if (this.stopped) break;
      try {
        await step();
      } catch (e) {
        report.errors += 1;
        log.error(`${name} failed`, { error: errMsg(e) });
      }
    }
    return report;
  }

  /** Runs until stop() (or one pass with `once`). */
  async run(): Promise<HlTickReport[]> {
    const reports: HlTickReport[] = [];
    do {
      const started = Date.now();
      const r = await this.tick();
      reports.push(r);
      if (this.opts.once) break;
      // Everything failing (APIs down or rate limited): back off up to 10 minutes.
      const allFailed = r.errors > 0 && r.scanned === 0 && r.discovered.hyperevm + r.discovered.hypercore === 0;
      this.idleMs = allFailed ? Math.min(600_000, Math.max(HL_RULES.loopMs, this.idleMs * 2)) : HL_RULES.loopMs;
      const wait = Math.max(0, this.idleMs - (Date.now() - started));
      await new Promise((res) => setTimeout(res, wait));
      if (reports.length > 50) reports.splice(0, reports.length - 50);
    } while (!this.stopped);
    return reports;
  }
}
