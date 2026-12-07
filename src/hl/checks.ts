/**
 * The Hyperliquid checks. Pure functions of what the sources returned, each
 * giving { pass, value, reason } in plain words like the Montra scanner:
 *   pass true / false, or null when unknown (never counted as a pass)
 *   pending   a failure that may still change while the token is young
 *             (rescanned; a refusal once the rescan window has closed)
 *   na        the check does not apply on this chain (left out of the score)
 * Then aggregate() turns them into pass / refused / skip with a 0 to 100 score.
 */
import { norm } from '../builder/links.js';
import { hasAnyLink } from './sources.js';
import { HL_RULES, HL_WEIGHTS, RESERVED_TICKERS, type HlChain } from './rules.js';
import type { CoreDetails, HlLinks, HlMarket, HlTokenInfo } from './types.js';

export type HlCheckName = keyof typeof HL_WEIGHTS;
export const HL_CHECK_ORDER: readonly HlCheckName[] = ['name', 'honeypot', 'liquidity', 'volume', 'holders', 'concentration', 'age', 'links'];

export interface HlCheck {
  pass: boolean | null;
  value: unknown;
  reason: string;
  pending?: boolean;
  na?: boolean;
  /** 0..1, how well a pass passed (scales its weight). */
  quality?: number;
}

export type HlChecks = Record<HlCheckName, HlCheck>;

export type HlStatus = 'pass' | 'refused' | 'skip';

/** Everything the checks look at for one token. */
export interface HlInput {
  chain: HlChain;
  name: string | null;
  symbol: string | null;
  createdAt: number | null;
  nowSec: number;
  market: HlMarket | null;
  info: HlTokenInfo | null;
  core: CoreDetails | null;
  links: HlLinks | null;
  /** An earlier Hyperliquid token with the same ticker: its symbol and when it was first seen. */
  earlierSameTicker: { symbol: string; firstSeenAt: number } | null;
  /**
   * HyperEVM only: a HyperCore spot token with the same ticker, and whether this
   * token is the HyperEVM contract that HyperCore token is linked to (then it is
   * the same project, not a copy).
   */
  coreTicker?: { symbol: string; linked: boolean } | null;
}

const trim = (s: string): string => s.replace(/\.0$/, '');
const usd = (n: number): string => {
  if (n >= 1_000_000) return `$${trim((n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1))}M`;
  if (n >= 1_000) return `$${trim((n / 1_000).toFixed(n >= 10_000 ? 0 : 1))}k`;
  return `$${Math.round(n)}`;
};
const pct = (n: number): string => `${Math.round(n * 10) / 10}%`;
const ago = (sec: number): string => {
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} min`;
  if (sec < 172_800) return `${Math.round(sec / 3600)} h`;
  return `${Math.round(sec / 86_400)} days`;
};
const quality = (v: number, min: number): number => Math.max(0.5, Math.min(1, v / (4 * min)));
const unknown = (reason: string): HlCheck => ({ pass: null, value: null, reason });

/** A copycat ticker: a reserved name, or the ticker of an earlier Hyperliquid token. */
export function checkName(i: HlInput): HlCheck {
  const sym = i.symbol ? norm(i.symbol) : '';
  const name = i.name ? norm(i.name) : '';
  if (!sym && !name) return unknown('name unknown');
  const hit = [sym, name].find((v) => v && RESERVED_TICKERS.has(v));
  if (hit) return { pass: false, value: hit, reason: `copies the name of a known asset (${hit.toUpperCase()})` };
  if (i.chain === 'hyperevm' && i.coreTicker && !i.coreTicker.linked) {
    return { pass: false, value: i.coreTicker.symbol, reason: `copies the ticker of the HyperCore spot token $${i.coreTicker.symbol.toUpperCase()}` };
  }
  if (i.earlierSameTicker && !(i.chain === 'hyperevm' && i.coreTicker?.linked)) {
    return {
      pass: false,
      value: i.earlierSameTicker.symbol,
      reason: `copies the ticker of an earlier Hyperliquid token ($${i.earlierSameTicker.symbol.toUpperCase()}, seen ${ago(Math.max(60, i.nowSec - i.earlierSameTicker.firstSeenAt))} earlier)`,
    };
  }
  return { pass: true, value: i.symbol ?? i.name, reason: 'name is not a copy of a known ticker' };
}

/** GeckoTerminal's honeypot flag: it can only refuse. Unknown is not a pass and does not block. */
export function checkHoneypot(i: HlInput): HlCheck {
  const h = i.info?.honeypot ?? null;
  if (h === true) return { pass: false, value: true, reason: 'flagged as a honeypot (GeckoTerminal)' };
  return { pass: null, value: h, reason: h === false ? 'not flagged as a honeypot' : 'sell test not run', na: true };
}

export function checkLiquidity(i: HlInput): HlCheck {
  const m = i.market;
  if (i.chain === 'hypercore') {
    const d = m?.bidDepthUsd ?? null;
    if (d === null) return unknown('order book depth unknown');
    const min = HL_RULES.minBidDepthUsd;
    if (d < min) return { pass: false, value: d, pending: true, reason: `thin order book: ${usd(d)} of bids within ${HL_RULES.bookDepthPct}% (needs ${usd(min)})` };
    return { pass: true, value: d, quality: quality(d, min), reason: `${usd(d)} of bids within ${HL_RULES.bookDepthPct}%` };
  }
  const l = m?.liquidityUsd ?? null;
  if (l === null) return unknown('liquidity unknown');
  const min = HL_RULES.minLiquidityUsd;
  if (l < min) return { pass: false, value: l, pending: true, reason: `thin liquidity ${usd(l)} (needs ${usd(min)})` };
  return { pass: true, value: l, quality: quality(l, min), reason: `liquidity ${usd(l)}` };
}

export function checkVolume(i: HlInput): HlCheck {
  const v = i.market?.volume24hUsd ?? null;
  const t = i.market?.trades24h ?? null;
  if (v === null) return unknown('volume unknown');
  if (t !== null && t > 0 && v / t > HL_RULES.maxAvgTradeUsd) {
    return { pass: false, value: { v, t }, reason: `wash-like volume: ${usd(v)} from only ${t} trades` };
  }
  if (v < HL_RULES.minVolume24hUsd) return { pass: false, value: { v, t }, pending: true, reason: `low volume ${usd(v)} in 24 h (needs ${usd(HL_RULES.minVolume24hUsd)})` };
  if (t === null) {
    // HyperCore pairs on the info API carry no trade count: the volume alone decides.
    if (i.chain === 'hypercore') return { pass: true, value: { v, t }, quality: quality(v, HL_RULES.minVolume24hUsd), reason: `volume ${usd(v)} in 24 h` };
    return unknown(`volume ${usd(v)} in 24 h, trade count unknown`);
  }
  if (t < HL_RULES.minTrades24h) return { pass: false, value: { v, t }, pending: true, reason: `only ${t} trades in 24 h (needs ${HL_RULES.minTrades24h})` };
  return { pass: true, value: { v, t }, quality: quality(v, HL_RULES.minVolume24hUsd), reason: `volume ${usd(v)} in 24 h (${t} trades)` };
}

export function checkHolders(i: HlInput): HlCheck {
  const n = i.info?.holders ?? null;
  if (n === null) {
    // No public holder list for HyperCore spot tokens: the genesis check stands in.
    if (i.chain === 'hypercore') return { pass: null, value: null, reason: 'holders not published for HyperCore spot', na: true };
    return unknown('holders unknown');
  }
  if (n < HL_RULES.minHolders) return { pass: false, value: n, pending: true, reason: `only ${n} holders (needs ${HL_RULES.minHolders})` };
  return { pass: true, value: n, quality: quality(n, HL_RULES.minHolders), reason: `${n.toLocaleString('en-US')} holders` };
}

export function checkConcentration(i: HlInput): HlCheck {
  const top10 = i.info?.top10Pct ?? null;
  if (top10 !== null) {
    if (top10 >= HL_RULES.maxTop10Pct) return { pass: false, value: top10, reason: `top 10 hold ${pct(top10)}` };
    return { pass: true, value: top10, quality: 1 - top10 / 100, reason: `top 10 hold ${pct(top10)}` };
  }
  if (i.chain === 'hypercore') {
    const g = i.core?.topGenesisPct ?? null;
    if (g === null) return unknown('genesis distribution unknown');
    if (g > HL_RULES.maxGenesisWalletPct) return { pass: false, value: g, reason: `one wallet received ${pct(g)} of the supply at genesis` };
    return { pass: true, value: g, quality: 1 - g / 100, reason: `largest genesis wallet ${pct(g)} of the supply` };
  }
  return unknown('top 10 share unknown');
}

export function checkAge(i: HlInput): HlCheck {
  if (i.createdAt === null) return unknown('launch time unknown');
  const age = i.nowSec - i.createdAt;
  if (age < HL_RULES.minAgeSec) return { pass: false, value: age, pending: true, reason: `too new (${ago(Math.max(60, age))} old), numbers not settled` };
  return { pass: true, value: age, reason: `launched ${ago(age)} ago` };
}

export function checkLinks(i: HlInput): HlCheck {
  const l = i.links;
  if (!hasAnyLink(l)) return { pass: false, value: null, pending: true, reason: 'no website, X or Telegram published' };
  const kinds = [l!.website ? 'website' : null, l!.twitter ? 'X' : null, l!.telegram ? 'Telegram' : null, l!.discord ? 'Discord' : null].filter(Boolean);
  if (!l!.website && !l!.twitter) return { pass: false, value: kinds, pending: true, reason: `no website or X (only ${kinds.join(', ') || 'other links'})` };
  return { pass: true, value: kinds, quality: kinds.length >= 2 ? 1 : 0.7, reason: `links: ${kinds.join(', ')}` };
}

export function runChecks(i: HlInput): HlChecks {
  return {
    name: checkName(i),
    honeypot: checkHoneypot(i),
    liquidity: checkLiquidity(i),
    volume: checkVolume(i),
    holders: checkHolders(i),
    concentration: checkConcentration(i),
    age: checkAge(i),
    links: checkLinks(i),
  };
}

/** Share of the applicable weights earned by verified passes, 0 to 100. */
export function hlScore(c: HlChecks): number {
  let got = 0;
  let possible = 0;
  for (const n of HL_CHECK_ORDER) {
    const x = c[n];
    if (x.na || HL_WEIGHTS[n] === 0) continue;
    possible += HL_WEIGHTS[n];
    if (x.pass === true) got += HL_WEIGHTS[n] * (x.quality ?? 1);
  }
  return possible > 0 ? Math.max(0, Math.min(100, Math.round((got / possible) * 100))) : 0;
}

export interface HlVerdict {
  status: HlStatus;
  score: number;
  reasons: string[];
}

/** First match wins: hard failure, pending failure after the window, pending or unknown, pass. */
export function aggregate(c: HlChecks, opts: { windowOpen: boolean }): HlVerdict {
  const score = hlScore(c);
  const by = (f: (x: HlCheck) => boolean): HlCheckName[] => HL_CHECK_ORDER.filter((n) => f(c[n]));
  const hard = by((x) => x.pass === false && !x.pending);
  const pending = by((x) => x.pass === false && !!x.pending);
  const unknowns = by((x) => x.pass === null && !x.na);
  const reason = (n: HlCheckName): string => c[n].reason;
  if (hard.length) return { status: 'refused', score, reasons: hard.map(reason) };
  if (pending.length && !opts.windowOpen) return { status: 'refused', score, reasons: pending.map((n) => `${reason(n)} ${HL_RULES.rescanWindowSec / 3600}h after launch`) };
  if (pending.length || unknowns.length) return { status: 'skip', score, reasons: [...pending, ...unknowns].map(reason) };
  return { status: 'pass', score, reasons: (['liquidity', 'volume', 'holders', 'concentration', 'links'] as const).filter((n) => !c[n].na).map(reason) };
}
