/**
 * Context for the exit post: the numbers a reader needs to follow the trade
 * (multiple vs entry, HYPE in and out, tokens left or the moonbag, market cap)
 * and the links (DexScreener, GitHub, X). Read only from the position row
 * after the sale and the stored signal and launch rows.
 *
 * Post only: nothing here decides or changes an exit. Never throws; anything
 * it cannot work out is null and is left out of the post.
 */
import { formatEther } from 'viem';
import { storedTokenFacts } from '../posting/token-facts.js';
import type { ExitPayload } from '../posting/types.js';
import { spotMarketCapUsd } from './buy.js';
import { priceMultiple } from './exits.js';
import { big, type PositionRow } from './journal.js';
import { signalByToken } from './signals.js';

export type ExitContext = Pick<
  ExitPayload,
  | 'name'
  | 'exitKind'
  | 'poolId'
  | 'githubUrl'
  | 'xUrl'
  | 'multiple'
  | 'costHype'
  | 'proceedsTotalHype'
  | 'tokensLeft'
  | 'closed'
  | 'moonbag'
  | 'mcapUsd'
  | 'usdPerHype'
>;

export interface ExitContextInput {
  token: string;
  /** The position row as it is after this sale. */
  position: PositionRow;
  closed: boolean;
  tokensSold: bigint;
  /** HYPE received for this sale, null when unknown. */
  amountOut: bigint | null;
  exitKind: string | null;
  usdPerHype: number | null;
  /** The pool id read for this exit, when there was a read. */
  poolId?: string | null;
  /** The pool's spot price read for this exit (before the sale), for the market cap. */
  sqrtPriceX96?: bigint | null;
}

const safe = <T>(f: () => T, fallback: T): T => {
  try {
    return f();
  } catch {
    return fallback;
  }
};

export function exitContext(i: ExitContextInput): ExitContext {
  return safe((): ExitContext => {
    const token = i.token.toLowerCase();
    const p = i.position;
    const sig = safe(() => signalByToken(token), undefined);
    const facts = storedTokenFacts(token);
    const cost = big(p.cost_wei);
    const left = big(p.tokens_left);
    const usd = i.usdPerHype !== null && Number.isFinite(i.usdPerHype) && i.usdPerHype > 0 ? i.usdPerHype : null;
    return {
      name: sig?.name ?? null,
      exitKind: i.exitKind,
      poolId: i.poolId ?? facts.poolId,
      githubUrl: sig?.github_url ?? null,
      xUrl: facts.xUrl,
      multiple: i.amountOut === null ? null : priceMultiple(i.amountOut, i.tokensSold, cost, big(p.tokens_bought)),
      costHype: cost > 0n ? formatEther(cost) : null,
      // Unknown proceeds for this sale make the total unknown too.
      proceedsTotalHype: i.amountOut === null ? null : formatEther(big(p.proceeds_wei)),
      tokensLeft: formatEther(left),
      closed: i.closed,
      moonbag: i.closed && left > 0n,
      mcapUsd: safe(() => spotMarketCapUsd(token, i.sqrtPriceX96, usd), null),
      usdPerHype: usd,
    };
  }, {});
}
