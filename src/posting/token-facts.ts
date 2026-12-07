/**
 * Stored facts about one token for the bot posts: the pool id (DexScreener),
 * the project's X profile, the launch time and the key on-chain numbers.
 * Read only from what the scanner already stored (signals, launches): no
 * network, nothing guessed. Anything missing is null and is left out of the post.
 *
 * Never throws: a read error gives empty facts, so a post (or the buy after a
 * call) never fails over a link or a number.
 */
import { db } from '../db.js';
import { safePoolId } from '../montra/dexscreener.js';
import { extractNumbers, parseJson, parseReasons, scanPoolId, type SignalNumbers } from './signal-view.js';
import { num, safeXUrl, xHandleUrl } from './text.js';

export interface TokenFacts {
  poolId: string | null;
  /** https://x.com/<handle> of the project, only from a valid x.com or twitter.com profile link. */
  xUrl: string | null;
  /** Unix seconds. */
  launchedAt: number | null;
  numbers: SignalNumbers;
  /** The first builder reason stored on the signal (defanged), or null. */
  builderReason: string | null;
}

const NO_NUMBERS: SignalNumbers = {
  holders: null,
  top10Pct: null,
  creatorPct: null,
  liquidityUsd: null,
  marketCapUsd: null,
  liquidityHype: null,
};

export const EMPTY_FACTS: TokenFacts = { poolId: null, xUrl: null, launchedAt: null, numbers: NO_NUMBERS, builderReason: null };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** The project's X handle the builder check stored (builder_facts.context.handle), as a profile link. */
function builderXUrl(facts: unknown): string | null {
  const v = parseJson(facts);
  const ctx = isObj(v) ? v.context : null;
  return isObj(ctx) ? xHandleUrl(ctx.handle) : null;
}

/** A positive unix time in seconds, or null. */
function unixSec(v: unknown): number | null {
  const n = num(v);
  return n !== null && n > 1_000_000_000 && n < 100_000_000_000 ? Math.floor(n) : null;
}

/** Everything the posts can show about `token` from the stored rows. */
export function storedTokenFacts(token: string): TokenFacts {
  const t = String(token ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(t)) return EMPTY_FACTS;
  try {
    const sig = db()
      .prepare('select checks_json, raw_json, builder_facts, builder_reasons from signals where token = ?')
      .get(t) as { checks_json: string | null; raw_json: string | null; builder_facts: string | null; builder_reasons: string | null } | undefined;
    const launch = db()
      .prepare(
        `select pool_id, launched_at, case when json_valid(api_json) then json_extract(api_json, '$.links.twitter') end x
         from launches where token = ?`,
      )
      .get(t) as { pool_id: string | null; launched_at: number | null; x: unknown } | undefined;

    const raw = parseJson(sig?.raw_json);
    const rawLaunch = isObj(raw) && isObj(raw.launch) ? raw.launch : null;
    return {
      poolId: scanPoolId(raw) ?? safePoolId(launch?.pool_id),
      xUrl: safeXUrl(launch?.x) ?? builderXUrl(sig?.builder_facts),
      launchedAt: unixSec(launch?.launched_at) ?? unixSec(rawLaunch?.launchedAt),
      numbers: sig ? extractNumbers(sig.checks_json, raw) : NO_NUMBERS,
      builderReason: parseReasons(sig?.builder_reasons, 1)[0] ?? null,
    };
  } catch {
    return EMPTY_FACTS;
  }
}

/** Seconds from `launchedAt` to `nowSec`, or null when either is unknown (or the clock is off). */
export function launchAgeSec(launchedAt: number | null, nowSec: number): number | null {
  if (launchedAt === null || !Number.isFinite(nowSec)) return null;
  const age = Math.floor(nowSec - launchedAt);
  return age >= 0 ? age : null;
}
