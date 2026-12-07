/**
 * Hyperliquid rows for /signals.json (src/web/data.ts), in the same shape as
 * the Montra rows plus the chain: chain 'hyperevm' | 'hypercore', a chain
 * label, no Montra link, their own DexScreener link. Read-only, no network.
 * "unknown" for anything not known, never 0.
 */
import { db } from '../db.js';
import { asVerdict, parseReasons, verdictLabel } from '../posting/signal-view.js';
import { cleanText, defang, num, safeGithubUrl, safeName, safeXUrl, UNKNOWN } from '../posting/text.js';
import { hlDexscreenerUrl, hlPostRef } from './links.js';
import { HL_CHAIN_LABEL } from './rules.js';
import { parseJson, type HlRow } from './store.js';
import type { HlLinks, HlMarket } from './types.js';

export type HlWebStatus = 'signal' | 'pass' | 'all';

/** The Hyperliquid version of the owner rule: a pass, builder checked, a GitHub link, no red flag. */
export function isHlSiteSignal(r: Pick<HlRow, 'status' | 'builder_verdict' | 'github_url'>): boolean {
  const v = asVerdict(r.builder_verdict);
  return r.status === 'pass' && v !== null && v !== 'red_flag' && safeGithubUrl(r.github_url) !== null;
}

const WHERE: Record<HlWebStatus, string> = {
  all: `where status in ('pass', 'refused', 'skip')`,
  pass: `where status = 'pass'`,
  signal: `where status = 'pass' and builder_verdict is not null and builder_verdict <> 'red_flag' and coalesce(github_url, '') <> ''`,
};

const unk = (v: unknown): number | typeof UNKNOWN => num(v) ?? UNKNOWN;

/** The rows, newest launch first, each with `ref` (the posts.ref of its signal post) for the post links. */
export function hlSignalRows(status: HlWebStatus, limit: number) {
  const rows = (
    db()
      .prepare(`select * from hl_signals ${WHERE[status]} order by coalesce(created_at, first_seen_at) desc, key asc limit ?`)
      .all(limit) as HlRow[]
  ).filter((r) => status !== 'signal' || isHlSiteSignal(r));
  return rows.map((r) => {
    const market = parseJson<HlMarket>(r.market_json);
    const links = parseJson<HlLinks>(r.links_json);
    const info = parseJson<{ info?: { holders?: unknown; top10Pct?: unknown } | null }>(r.raw_json)?.info ?? null;
    const reasons = parseReasons(r.reasons, 5, 160);
    const isSignal = isHlSiteSignal(r);
    const verdict = asVerdict(r.builder_verdict);
    return {
      chain: r.chain,
      chainLabel: HL_CHAIN_LABEL[r.chain],
      ref: hlPostRef(r),
      token: r.address,
      name: safeName(r.name, 40),
      symbol: safeName(r.symbol, 16),
      scannedAt: r.scanned_at ?? UNKNOWN,
      launchedAt: r.created_at ?? UNKNOWN,
      isSignal,
      why: isSignal || r.status === 'pass' ? '' : reasons[0] ? defang(cleanText(reasons[0], 140)) : '',
      onchain: { status: r.status, score: r.score ?? UNKNOWN, reasons },
      numbers: {
        holders: unk(info?.holders),
        top10Pct: unk(info?.top10Pct),
        creatorPct: UNKNOWN,
        liquidityUsd: unk(market?.liquidityUsd ?? market?.bidDepthUsd),
        liquidityHype: UNKNOWN,
        marketCapUsd: unk(market?.marketCapUsd ?? market?.fdvUsd),
        volume24hUsd: unk(market?.volume24hUsd),
        // The live market cache and the agent's calls are Montra only: no "now" figures here.
        marketCapNowUsd: UNKNOWN,
        callMarketCapUsd: UNKNOWN,
        multipleBase: UNKNOWN,
        multiple: UNKNOWN,
        mcapNowAt: UNKNOWN,
        peakMultiple: UNKNOWN,
      },
      builder: {
        checked: r.builder_checked_at !== null,
        verdict,
        label: verdictLabel(verdict),
        score: r.builder_score ?? UNKNOWN,
        reasons: parseReasons(r.builder_reasons, 3, 140),
        githubUrl: safeGithubUrl(r.github_url),
        checkedAt: r.builder_checked_at ?? UNKNOWN,
      },
      montraUrl: null,
      dexscreenerUrl: hlDexscreenerUrl(r.chain, r.address, market),
      xUrl: safeXUrl(links?.twitter),
      /** Signals only: the agent never trades a Hyperliquid token. */
      signalOnly: true,
    };
  });
}

export interface HlCounts {
  scanned: number;
  passed: number;
  signals: number;
  noGithub: number;
  redFlag: number;
  pending: number;
  refused: number;
  skipped: number;
}

/** The same count line as the Montra one, for the Hyperliquid tokens that were scanned. */
export function hlCounts(): HlCounts {
  const by = db().prepare(`select status s, count(*) n from hl_signals where status in ('pass', 'refused', 'skip') group by status`).all() as Array<{ s: string; n: number }>;
  const n = (s: string): number => by.find((r) => r.s === s)?.n ?? 0;
  const passes = db().prepare(`select status, builder_verdict, github_url from hl_signals where status = 'pass'`).all() as Array<Pick<HlRow, 'status' | 'builder_verdict' | 'github_url'>>;
  let signals = 0;
  let noGithub = 0;
  let redFlag = 0;
  let pending = 0;
  for (const r of passes) {
    const v = asVerdict(r.builder_verdict);
    if (v === 'red_flag') redFlag += 1;
    else if (v === null) pending += 1;
    else if (isHlSiteSignal(r)) signals += 1;
    else noGithub += 1;
  }
  return { scanned: n('pass') + n('refused') + n('skip'), passed: n('pass'), signals, noGithub, redFlag, pending, refused: n('refused'), skipped: n('skip') };
}

/** A cheap fingerprint of hl_signals for data/signals.json. */
export function hlVersion(): string {
  const r = db().prepare('select count(*) n, max(updated_at) u from hl_signals').get() as { n: number; u: number | null };
  return `${r.n}:${r.u ?? 0}`;
}
