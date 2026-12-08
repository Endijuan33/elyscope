/**
 * Reads one `signals` row into a clean view for the posts and the site.
 * Pure: no config, no secrets, no I/O. Imported by the web server too.
 *
 * Key numbers (holders, top-10 %, creator %, liquidity) are looked up in
 * checks_json first (check name -> { pass, value, reason }), then in
 * raw_json. Anything not found is null and prints as "unknown".
 *
 * The pool id is the one the scan read on chain (raw_json.pool.poolId, the
 * Uniswap v4 id of the LaunchLens pool key). Every pass has it, because a pass
 * needs the pool read. A scan that never read the pool has none: no link.
 */
import { safePoolId } from '../montra/dexscreener.js';
import { cleanText, defang, num, safeGithubUrl, safeName, unitsToDecimal } from './text.js';

export type BuilderVerdict = 'ok' | 'weak' | 'none' | 'unknown' | 'red_flag';
export const BUILDER_VERDICTS: readonly BuilderVerdict[] = ['ok', 'weak', 'none', 'unknown', 'red_flag'];

/**
 * Whether the project itself confirmed the token, from the stored builder facts
 * (builder_facts.evidence, written by src/builder/index.ts):
 *   confirmed    the repo or the project's own website names the token (or the
 *                wallet that launched it)
 *   unconfirmed  the repo looks fine but only the token points at it (a copycat
 *                can do that): shown with a warning, never as a plain "ok"
 *   null         nothing to say (no evidence stored, an older check, or no token
 *                address to look for)
 * With the owner switch BUILDER_RULES.requireTokenAck off, the one-way match is a
 * strong match again (evidence.strongMatch true), so nothing reads as unconfirmed.
 */
export type Confirmation = 'confirmed' | 'unconfirmed' | null;

export function confirmationOf(facts: unknown): Confirmation {
  const v = typeof facts === 'string' ? parseJson(facts) : facts;
  const ev = isObj(v) && isObj(v.evidence) ? v.evidence : null;
  if (!ev) return null;
  if (ev.tokenLink === 'acknowledged') return 'confirmed';
  if (ev.tokenLink === 'claimed' && ev.strongMatch !== true) return 'unconfirmed';
  return null;
}

/** An "ok" builder verdict the project has not confirmed: capped (shown and posted as unconfirmed). */
export function isUnconfirmedOk(verdict: unknown, facts: unknown): boolean {
  return verdict === 'ok' && confirmationOf(facts) === 'unconfirmed';
}

/** SQL for isUnconfirmedOk on a signals row (alias `s`), safe on rows whose builder_facts is not JSON. */
export const UNCONFIRMED_OK_SQL = `(s.builder_verdict = 'ok' and case when json_valid(s.builder_facts)
  then json_extract(s.builder_facts, '$.evidence.tokenLink') = 'claimed'
   and coalesce(json_extract(s.builder_facts, '$.evidence.strongMatch'), 0) <> 1 else 0 end)`;

/** The columns of the `signals` table (src/db.ts). */
export interface SignalRow {
  token: string;
  name: string | null;
  symbol: string | null;
  scanned_at: number;
  onchain_status: string;
  onchain_score: number;
  onchain_reasons: string;
  checks_json: string;
  raw_json: string;
  github_url: string | null;
  github_source: string | null;
  github_others: string | null;
  builder_score: number | null;
  builder_verdict: string | null;
  builder_reasons: string | null;
  builder_facts: string | null;
  builder_checked_at: number | null;
  updated_at: number;
  /** Late confirmation (src/builder/confirm.ts); missing on rows read by older queries. */
  confirmed_at?: number | null;
  confirm_state?: string | null;
}

export interface SignalNumbers {
  holders: number | null;
  top10Pct: number | null;
  creatorPct: number | null;
  liquidityUsd: number | null;
  /** Market cap in USD from the Montra card at scan time. */
  marketCapUsd: number | null;
  /** HYPE (decimal string) on the quote side of the pool, when the scan stored it. */
  liquidityHype: string | null;
}

export interface SignalView {
  token: string;
  name: string | null;
  symbol: string | null;
  scannedAt: number;
  onchain: { status: 'pass' | 'refused' | 'skip' | 'unknown'; score: number | null; reasons: string[] };
  numbers: SignalNumbers;
  /** The token's Montra pool id (bytes32, lowercase) as the scan read it, or null. */
  poolId: string | null;
  builder: {
    /** False while the builder check has not stored a verdict yet. */
    checked: boolean;
    verdict: BuilderVerdict | null;
    score: number | null;
    reasons: string[];
    githubUrl: string | null;
    checkedAt: number | null;
    /** Whether the project itself confirmed the token (see confirmationOf). */
    confirmation: Confirmation;
    /** How the project confirmed it ("the repo names the token address"), null when it did not. */
    confirmedWhy: string | null;
    /** When a late re-check confirmed it (after the first check), null otherwise. */
    confirmedAt: number | null;
  };
}

export function parseJson(s: unknown): unknown {
  if (typeof s !== 'string' || !s) return null;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
}

/**
 * A JSON string array (or anything else) as clean one-line strings. Reasons can
 * quote outside text (a README, a repo description), so links and mentions are
 * defanged here, for the posts and the site alike.
 */
export function parseReasons(s: unknown, max = 8, maxLen = 160): string[] {
  const v = typeof s === 'string' ? parseJson(s) : s;
  if (!Array.isArray(v)) return [];
  return v
    .map((x) =>
      defang(cleanText(typeof x === 'string' ? x : typeof x === 'object' && x && 'reason' in x ? (x as { reason: unknown }).reason : '', maxLen)),
    )
    .filter(Boolean)
    .slice(0, max);
}

export function asVerdict(v: unknown): BuilderVerdict | null {
  return typeof v === 'string' && (BUILDER_VERDICTS as readonly string[]).includes(v) ? (v as BuilderVerdict) : null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** First numeric value under any of `keys` (case-insensitive), breadth first, up to `maxDepth`. */
export function deepFind(root: unknown, keys: string[], maxDepth = 4): unknown {
  const want = new Set(keys.map((k) => k.toLowerCase()));
  let level: unknown[] = [root];
  for (let d = 0; d <= maxDepth && level.length; d++) {
    const next: unknown[] = [];
    for (const o of level) {
      if (!isObj(o)) continue;
      for (const [k, v] of Object.entries(o)) {
        if (want.has(k.toLowerCase()) && num(v) !== null) return v;
        if (isObj(v)) next.push(v);
      }
    }
    level = next;
  }
  return undefined;
}

/** checks_json[name].value when it is a number, for the first matching check name. */
function checkValue(checks: unknown, names: string[]): number | null {
  if (!isObj(checks)) return null;
  const lower = new Map(Object.entries(checks).map(([k, v]) => [k.toLowerCase(), v]));
  for (const n of names) {
    const c = lower.get(n.toLowerCase());
    if (isObj(c)) {
      const v = num(c.value);
      if (v !== null) return v;
      if (isObj(c.value)) {
        const inner = num(deepFind(c.value, ['count', 'pct', 'value', 'usd'], 1));
        if (inner !== null) return inner;
      }
    }
  }
  return null;
}

/**
 * The market cap at scan time from the pool price the scan read on chain, or null.
 *
 * The API card's market cap can lag the pool on a fast token (seen live: the card
 * said 2.2x the launch while the pool and the last trade said 1.3x). The scan stores
 * the pool's sqrtPriceX96 next to the card's own price (raw.entry.apiPrice, quote per
 * whole token) and market cap, so the card's market cap is rescaled to the pool price:
 * same supply and USD rate, only the price replaced. Null without all three.
 */
export function poolMarketCap(raw: unknown): number | null {
  if (!isObj(raw) || !isObj(raw.entry) || !isObj(raw.card)) return null;
  const e = raw.entry;
  const cardCap = num(raw.card.marketCapUsd);
  const apiPrice = num(e.apiPrice);
  const sqrt = typeof e.sqrtPriceX96 === 'string' && /^[1-9]\d*$/.test(e.sqrtPriceX96) ? e.sqrtPriceX96 : null;
  if (cardCap === null || cardCap <= 0 || apiPrice === null || apiPrice <= 0 || sqrt === null || typeof e.quoteIsCurrency0 !== 'boolean') return null;
  // pool price = currency1 per currency0 = (sqrtPriceX96 / 2^96)^2; both sides have 18 decimals.
  const lnPool = 2 * (Math.log(Number(sqrt)) - 96 * Math.LN2);
  const lnToken = e.quoteIsCurrency0 ? -lnPool : lnPool;
  const cap = cardCap * Math.exp(lnToken - Math.log(apiPrice));
  return Number.isFinite(cap) && cap > 0 ? cap : null;
}

/**
 * Market cap in USD from the pool alone, for a launch the Montra API has not indexed yet:
 * token price in HYPE (from sqrtPriceX96) times the total supply times USD per HYPE.
 * Null without a positive input. Both sides have 18 decimals, so the raw pool price is the human one.
 */
export function marketCapFromPool(sqrtPriceX96: bigint, quoteIsCurrency0: boolean, totalSupplyWei: bigint, usdPerHype: number): number | null {
  if (sqrtPriceX96 <= 0n || totalSupplyWei <= 0n || !Number.isFinite(usdPerHype) || usdPerHype <= 0) return null;
  const lnPool = 2 * (Math.log(Number(sqrtPriceX96)) - 96 * Math.LN2);
  const priceHype = Math.exp(quoteIsCurrency0 ? -lnPool : lnPool);
  const cap = priceHype * (Number(totalSupplyWei) / 1e18) * usdPerHype;
  return Number.isFinite(cap) && cap > 0 ? cap : null;
}

export function extractNumbers(checksJson: unknown, rawJson: unknown): SignalNumbers {
  const checks = typeof checksJson === 'string' ? parseJson(checksJson) : checksJson;
  const raw = typeof rawJson === 'string' ? parseJson(rawJson) : rawJson;
  const rawHolders = isObj(raw) ? raw.holders : undefined;

  const holders =
    checkValue(checks, ['holders', 'holderCount', 'holdersCount', 'holder_count']) ??
    num(isObj(rawHolders) ? deepFind(rawHolders, ['count', 'holders'], 1) : rawHolders) ??
    num(deepFind(raw, ['holderCount', 'holdersCount', 'holder_count', 'holders_count', 'holders']));

  const top10Pct =
    checkValue(checks, ['top10', 'top10Pct', 'top10_pct', 'topHolders', 'top_holders']) ??
    num(deepFind(raw, ['top10Pct', 'top10_pct', 'top10']));

  const creatorPct =
    checkValue(checks, ['creator', 'creatorPct', 'creatorShare', 'creator_pct', 'creator_share']) ??
    num(deepFind(raw, ['creatorPct', 'creator_pct', 'creatorShare', 'creator_share']));

  const liquidityUsd = num(deepFind(raw, ['liquidityUsd', 'liquidity_usd'])) ?? num(deepFind(checks, ['liquidityUsd', 'liquidity_usd']));
  const marketCapUsd = poolMarketCap(raw) ?? num(deepFind(raw, ['marketCapUsd', 'market_cap_usd']));

  const reserve = deepFind(raw, ['quoteReserve', 'quote_reserve', 'quoteReserveWei', 'hypeReserve', 'hype_reserve']);
  let liquidityHype: string | null = null;
  if (typeof reserve === 'string' && /^\d+$/.test(reserve.trim())) liquidityHype = unitsToDecimal(reserve.trim());
  else if (typeof reserve === 'string' || typeof reserve === 'number') liquidityHype = num(reserve) === null ? null : String(reserve);
  if (liquidityHype === null) {
    const h = deepFind(raw, ['liquidityHype', 'liquidity_hype']);
    if (num(h) !== null) liquidityHype = String(h);
  }

  return { holders, top10Pct, creatorPct, liquidityUsd, marketCapUsd, liquidityHype };
}

/** The pool id a stored scan read on chain (raw_json.pool.poolId), or null when there is none. */
export function scanPoolId(rawJson: unknown): string | null {
  const raw = typeof rawJson === 'string' ? parseJson(rawJson) : rawJson;
  const pool = isObj(raw) ? raw.pool : null;
  return isObj(pool) ? safePoolId(pool.poolId) : null;
}

function onchainStatus(s: unknown): SignalView['onchain']['status'] {
  return s === 'pass' || s === 'refused' || s === 'skip' ? s : 'unknown';
}

export function signalView(row: SignalRow): SignalView {
  const verdict = asVerdict(row.builder_verdict);
  const raw = parseJson(row.raw_json);
  return {
    token: String(row.token).toLowerCase(),
    name: safeName(row.name, 60),
    symbol: safeName(typeof row.symbol === 'string' ? row.symbol.replace(/^\$+/, '') : null, 20),
    scannedAt: Number(row.scanned_at),
    onchain: {
      status: onchainStatus(row.onchain_status),
      score: num(row.onchain_score),
      reasons: parseReasons(row.onchain_reasons, 8),
    },
    numbers: extractNumbers(row.checks_json, raw),
    poolId: scanPoolId(raw),
    builder: {
      checked: verdict !== null,
      verdict,
      score: num(row.builder_score),
      reasons: parseReasons(row.builder_reasons, 6),
      githubUrl: safeGithubUrl(row.github_url),
      checkedAt: num(row.builder_checked_at),
      confirmation: confirmationOf(row.builder_facts),
      confirmedWhy: confirmedWhy(row.builder_facts),
      confirmedAt: num(row.confirmed_at ?? null),
    },
  };
}

/** The first reason the stored evidence gives for the project's confirmation, cleaned; null without one. */
function confirmedWhy(facts: unknown): string | null {
  if (confirmationOf(facts) !== 'confirmed') return null;
  const v = typeof facts === 'string' ? parseJson(facts) : facts;
  const why = isObj(v) && isObj(v.evidence) && Array.isArray(v.evidence.strongWhy) ? v.evidence.strongWhy[0] : null;
  return typeof why === 'string' ? defang(cleanText(why, 140)) || null : null;
}

/** Plain-words label for a builder verdict; an unconfirmed "ok" never reads as ok. */
export function verdictLabel(v: BuilderVerdict | null, confirmation: Confirmation = null): string {
  if (v === 'ok' && confirmation === 'unconfirmed') return 'builder not confirmed by the project';
  switch (v) {
    case 'ok':
      return 'builder ok';
    case 'weak':
      return 'builder weak';
    case 'none':
      return 'no builder evidence';
    case 'unknown':
      return 'builder unknown';
    case 'red_flag':
      return 'builder red flag';
    default:
      return 'builder check pending';
  }
}
