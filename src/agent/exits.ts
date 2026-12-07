/**
 * Exit rules (phase 3a step 3). Pure: no I/O. Everything is measured on SELL
 * quotes (what the pool would pay out after every fee), never on a mid price.
 *
 * price multiple = (quote HYPE out / tokens quoted) / (cost / tokens bought)
 *
 * With a sell quote, checked in this order; the first that fires decides:
 *   1. liquidity break: the sell quote per token fell more than
 *      exits.liquidityBreakPct since the last good quote (the previous loop). Off when null.
 *   2. stop loss: multiple at or under 1 + exits.stopLossPct / 100 (off when stopLossPct is null).
 *   3. trailing stop: once armed, multiple at or under the peak multiple x
 *      (1 - exits.trailingStopPct / 100). It arms after the first take-profit,
 *      or once the peak is high enough that the trail level is at or above
 *      entry (peak >= 1 / (1 - trail)), so the stop loss rules before that.
 *   4. time stop: open for exits.timeStopHours. Off when null. The trailing stop is off when null.
 *   5. take-profit ladder: each rung sells once, either { atMultiple, sellPct }:
 *      sellPct% of the tokens bought, or { atMultiple, sellCostMultiple }: enough
 *      tokens to take out cost x sellCostMultiple (1.1 = initial + 10%).
 * Moonbag (exits.moonbagPct > 0): no sale ever takes the last moonbagPct% of the
 * tokens left. When the last take-profit rung is done, the position closes with
 * the rest kept in the wallet as a moonbag (keepMoonbag), so it frees its slot
 * and counts as a closed trade (proceeds - cost) for the settlement.
 *
 * Without a sell quote, by why there is none:
 *   refused       the pool or hook refused this sale (it cannot absorb it): a
 *                 liquidity break, sell everything it can take.
 *   unknown       the quote could not be read (RPC failure): hold, no exit
 *                 decision from an unknown value, except the time stop (it needs
 *                 no price; the sale is quoted fresh before it is sent).
 *   not_sellable  nothing at all is sellable yet: hold.
 * An unknown value never becomes 0: the peak and the last good quote stay as they were.
 */
import type { Risk } from '../risk.js';

export type ExitRules = Risk['exits'];
export type ExitKind = 'liquidity_break' | 'stop_loss' | 'trailing_stop' | 'time_stop' | 'take_profit';
export type NoQuoteKind = 'refused' | 'unknown' | 'not_sellable';

export interface SellQuote {
  tokensIn: bigint;
  hypeOut: bigint;
}

export interface ExitInput {
  /** Unix seconds. */
  now: number;
  openedAt: number;
  /** HYPE spent on the position (fees included). */
  costWei: bigint;
  tokensBought: bigint;
  tokensLeft: bigint;
  /** Highest sell value of tokensLeft seen so far, null before the first quote. */
  peakValueWei: bigint | null;
  /** atMultiple of every take-profit rung already taken. */
  tpDone: readonly number[];
  /** Sell quote for tokensLeft right now, null when there is none. */
  quote: SellQuote | null;
  /** Why there is no quote (read only when quote is null; missing means unknown). */
  noQuote?: { kind: NoQuoteKind; reason: string } | null;
  lastGoodQuote: SellQuote | null;
}

export interface ExitDecision {
  action: 'hold' | 'sell';
  kind: ExitKind | null;
  /** Why, with the numbers. */
  reason: string;
  /** Short label for the exit post, e.g. "stop loss -35%". Null on hold. */
  label: string | null;
  sellTokens: bigint;
  /** Sell everything left and close (the executor may have to do it in parts). */
  full: boolean;
  /** Take-profit rungs this sale completes. */
  tpHit: number[];
  /** Close the position after this sale and keep the tokens left as a moonbag. */
  keepMoonbag: boolean;
  multiple: number | null;
  peakMultiple: number | null;
  /** Peak to store (value of tokensLeft at the best price seen). */
  peakValueWei: bigint | null;
  /** Last good quote to store (unchanged on a liquidity break, so it fires again if the sale fails). */
  lastGoodQuote: SellQuote | null;
}

const E6 = 1_000_000n;

/** Price multiple vs entry, or null when it cannot be computed. */
export function priceMultiple(hypeOut: bigint, tokensIn: bigint, costWei: bigint, tokensBought: bigint): number | null {
  if (tokensIn <= 0n || costWei <= 0n || tokensBought <= 0n || hypeOut < 0n) return null;
  return Number((hypeOut * tokensBought * E6) / (tokensIn * costWei)) / 1e6;
}

const x = (m: number | null): string => (m === null ? 'unknown' : `${m.toFixed(3)}x`);

export function decideExit(i: ExitInput, rules: ExitRules): ExitDecision {
  const ageSec = i.now - i.openedAt;
  const timeDue = rules.timeStopHours !== null && ageSec >= rules.timeStopHours * 3600;
  const timeLabel = `time stop ${rules.timeStopHours}h`;
  const moonbagPct = rules.moonbagPct ?? 0;
  // The most any single sale may take: everything, or everything but the moonbag.
  const maxSell = moonbagPct > 0 ? i.tokensLeft - (i.tokensLeft * BigInt(Math.round(moonbagPct * 100))) / 10_000n : i.tokensLeft;
  const hours = `${(ageSec / 3600).toFixed(1)} h`;

  const decision = (
    action: 'hold' | 'sell',
    kind: ExitKind | null,
    label: string | null,
    reason: string,
    v: Pick<ExitDecision, 'multiple' | 'peakMultiple' | 'peakValueWei' | 'lastGoodQuote'>,
    sale: { tokens: bigint; full: boolean; tpHit?: number[]; keepMoonbag?: boolean } = { tokens: 0n, full: false },
  ): ExitDecision => ({ action, kind, label, reason, sellTokens: sale.tokens, full: sale.full, tpHit: sale.tpHit ?? [], keepMoonbag: sale.keepMoonbag ?? false, ...v });
  const all = moonbagPct > 0 ? { tokens: maxSell, full: false, keepMoonbag: true } : { tokens: i.tokensLeft, full: true };

  if (i.tokensLeft <= 0n) {
    return decision('hold', null, null, 'nothing left to sell', {
      multiple: null,
      peakMultiple: null,
      peakValueWei: i.peakValueWei,
      lastGoodQuote: i.lastGoodQuote,
    });
  }

  const q = i.quote;
  if (!q || q.tokensIn <= 0n) {
    // No quote: nothing about the price is known. Keep the peak and the last good quote as they are.
    const kept = {
      multiple: null,
      peakMultiple: i.peakValueWei === null ? null : priceMultiple(i.peakValueWei, i.tokensLeft, i.costWei, i.tokensBought),
      peakValueWei: i.peakValueWei,
      lastGoodQuote: i.lastGoodQuote,
    };
    const why = i.noQuote ?? { kind: 'unknown' as const, reason: 'no quote' };
    if (why.kind === 'refused' && rules.liquidityBreakPct !== null) {
      return decision('sell', 'liquidity_break', 'liquidity break', `the pool refuses this sale (${why.reason}): sell what it can absorb`, kept, all);
    }
    if (why.kind === 'unknown' && timeDue) {
      return decision(
        'sell',
        'time_stop',
        timeLabel,
        `open ${hours}, limit ${rules.timeStopHours} h; sell quote unknown (${why.reason}), the sale is quoted fresh before it is sent`,
        kept,
        all,
      );
    }
    return decision(
      'hold',
      null,
      null,
      why.kind === 'not_sellable'
        ? `nothing is sellable yet (${why.reason}): holding${timeDue ? ', the time stop is due' : ''}`
        : `sell quote unknown (${why.reason}): holding, no exit decision from an unknown value`,
      kept,
    );
  }

  const multiple = priceMultiple(q.hypeOut, q.tokensIn, i.costWei, i.tokensBought);
  const valueNow = q.tokensIn === i.tokensLeft ? q.hypeOut : (q.hypeOut * i.tokensLeft) / q.tokensIn;
  const peak = i.peakValueWei === null || valueNow > i.peakValueWei ? valueNow : i.peakValueWei;
  const peakMultiple = priceMultiple(peak, i.tokensLeft, i.costWei, i.tokensBought);

  let dropPct: number | null = null;
  const lg = i.lastGoodQuote;
  if (lg && lg.hypeOut > 0n && lg.tokensIn > 0n) {
    const ratioE6 = (q.hypeOut * lg.tokensIn * E6) / (lg.hypeOut * q.tokensIn);
    dropPct = (1 - Number(ratioE6) / 1e6) * 100;
  }
  const liquidityBreak = rules.liquidityBreakPct !== null && dropPct !== null && dropPct > rules.liquidityBreakPct;
  const v = { multiple, peakMultiple, peakValueWei: peak, lastGoodQuote: liquidityBreak ? i.lastGoodQuote : q };

  if (liquidityBreak) {
    return decision(
      'sell',
      'liquidity_break',
      'liquidity break',
      `sell quote per token fell ${dropPct!.toFixed(1)}% since the last good quote (limit ${rules.liquidityBreakPct}%)`,
      v,
      all,
    );
  }
  if (rules.stopLossPct !== null && multiple !== null && multiple <= 1 + rules.stopLossPct / 100) {
    return decision('sell', 'stop_loss', `stop loss ${rules.stopLossPct}%`, `price ${x(multiple)} of entry, at or under the ${rules.stopLossPct}% stop`, v, all);
  }
  const trailFactor = rules.trailingStopPct === null ? 0 : 1 - rules.trailingStopPct / 100;
  const armAt = trailFactor > 0 ? 1 / trailFactor : Number.POSITIVE_INFINITY;
  const armed = rules.trailingStopPct !== null && (i.tpDone.length > 0 || (peakMultiple !== null && peakMultiple >= armAt));
  if (armed && multiple !== null && peakMultiple !== null && multiple <= peakMultiple * trailFactor) {
    return decision(
      'sell',
      'trailing_stop',
      'trailing stop',
      `price ${x(multiple)} is ${rules.trailingStopPct}% or more under the peak ${x(peakMultiple)}`,
      v,
      all,
    );
  }
  if (timeDue) {
    return decision('sell', 'time_stop', timeLabel, `open ${hours}, limit ${rules.timeStopHours} h, price ${x(multiple)}`, v, all);
  }
  if (multiple !== null) {
    const done = new Set(i.tpDone);
    const hit = [...rules.takeProfit]
      .sort((a, b) => a.atMultiple - b.atMultiple)
      .filter((r) => !done.has(r.atMultiple) && multiple >= r.atMultiple);
    if (hit.length > 0) {
      // Tokens per rung: a share of the tokens bought, or enough to take out cost x m.
      let sell = 0n;
      const parts: string[] = [];
      for (const r of hit) {
        if (r.sellCostMultiple !== undefined) {
          const target = (i.costWei * BigInt(Math.round(r.sellCostMultiple * 10_000))) / 10_000n;
          // The full-position quote is the worst average price, so this takes out at least the target.
          sell += q.hypeOut > 0n ? (target * q.tokensIn + q.hypeOut - 1n) / q.hypeOut : 0n;
          parts.push(r.sellCostMultiple === 1 ? 'the initial' : `the initial + ${Math.round((r.sellCostMultiple - 1) * 100)}%`);
        } else {
          sell += (i.tokensBought * BigInt(Math.round((r.sellPct ?? 0) * 100))) / 10_000n;
          parts.push(`${r.sellPct}% of the tokens bought`);
        }
      }
      if (sell > maxSell) sell = maxSell;
      if (sell > 0n) {
        const top = hit[hit.length - 1]!;
        const rungsLeft = rules.takeProfit.filter((r) => !done.has(r.atMultiple) && !hit.includes(r)).length;
        const keepMoonbag = moonbagPct > 0 && rungsLeft === 0;
        const what = parts.join(' and ');
        return decision(
          'sell',
          'take_profit',
          hit.every((r) => r.sellCostMultiple === undefined)
            ? `take profit ${top.atMultiple}x (${Math.min(100, hit.reduce((a, r) => a + (r.sellPct ?? 0), 0))}%)`
            : `take profit ${top.atMultiple}x (${what})`,
          `price ${x(multiple)} reached ${hit.map((r) => `${r.atMultiple}x`).join(', ')}: sell ${what}${keepMoonbag ? ', keep the rest as a moonbag' : ''}`,
          v,
          { tokens: sell, full: moonbagPct === 0 && sell >= i.tokensLeft, tpHit: hit.map((r) => r.atMultiple), keepMoonbag },
        );
      }
    }
  }
  return decision('hold', null, null, `holding at ${x(multiple)}, peak ${x(peakMultiple)}`, v);
}
