/**
 * Plain-word reasons and the Telegram messages for Hyperliquid perps (pure).
 * Clearly separate from the Elysium signals: the title says "Hyperliquid perps".
 * No em dashes or en dashes, no hype; an unknown number is left out.
 */
import type { FormatContext, Formatted } from '../posting/format.js';
import { cleanKeyboard, type InlineButton } from '../posting/telegram.js';
import { escapeHtml, fmtUsd, noDashes, truncate } from '../posting/text.js';
import type { PerpsScore } from './score.js';
import type { CallRow, PositionRow } from './store.js';

export const PERPS_FOOTER = 'Not financial advice. Public testing.';
export const PERPS_TITLE = 'Hyperliquid perps';
const BULLET = String.fromCodePoint(0x2022);
const MARK = String.fromCodePoint(0x1f4c9); // chart decreasing, perps marker
const CLOSE = String.fromCodePoint(0x1f4e4);
const e = escapeHtml;

/** Market context at the call (informational: not part of the score). Each null when unknown. */
export interface PerpsContext {
  /** USD of long and short positions liquidated in the last hour on the live streams. */
  liqLong1h: number | null;
  liqShort1h: number | null;
  /** The exchanges whose liquidation stream was live for that whole hour. */
  liqSources: string[];
  /** USD of tracked whale positions within nearLiqPct of their liquidation price. */
  whaleLongNear: number | null;
  whaleShortNear: number | null;
  /** USD of tracked positions that liquidate within nearLiqPct below (longs) and above (shorts) the mark. */
  clusterBelow: number | null;
  clusterAbove: number | null;
  nearLiqPct: number;
  /** Net taker flow of tracked whales in the last hour (USD, + bought), from their fills. Null when unknown. */
  whaleFlow1h: number | null;
}

/** "$1.2M", "$350k", "$900". */
export function compactUsd(v: number): string {
  const a = Math.abs(v);
  const s = a >= 1e9 ? `${(a / 1e9).toFixed(1)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${Math.round(a / 1e3)}k` : `${Math.round(a)}`;
  return `${v < 0 ? '-' : ''}$${s.replace(/\.0(?=[BMk])/, '')}`;
}

/** A price for people: up to 5 significant figures. */
export function fmtPx(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'unknown';
  const s = v >= 1000 ? v.toFixed(1) : v >= 1 ? v.toPrecision(5) : v.toPrecision(4);
  return `$${Number(s).toLocaleString('en-US', { maximumFractionDigits: 8 })}`;
}

function signedPct(v: number, digits = 2): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

/** The reasons of a call in plain words, from the score inputs (Glint's two parts). */
export function scoreReasons(s: PerpsScore): string[] {
  const r = s.raw;
  const out: string[] = [];
  const move = r.movePct24h;
  if (s.direction === 'short' && move < -0.3) out.push(`Price down ${Math.abs(move).toFixed(1)}% over 24 h`);
  else if (s.direction === 'long' && move > 0.3) out.push(`Price up ${move.toFixed(1)}% over 24 h`);
  else if (s.direction) out.push(`Price about flat over 24 h (${signedPct(move, 1)}), funding sets the side`);
  out.push(`${r.trades1h.toLocaleString('en-US')} trades in the last hour, ${r.ratio.toFixed(1)}x the hourly average of the last 24 h`);
  const f = r.currentFunding * 100;
  const payer = r.currentFunding > 0 ? 'longs pay shorts' : r.currentFunding < 0 ? 'shorts pay longs' : 'nobody pays';
  out.push(`Funding ${signedPct(f, 4)} an hour (${payer})${r.flips24h ? `, flipped sign ${r.flips24h} ${r.flips24h === 1 ? 'time' : 'times'} in 24 h` : ''}`);
  return out;
}

/** Context lines (informational, not scored). Unknown parts are left out. */
export function contextLines(c: PerpsContext | null): string[] {
  if (!c) return [];
  const out: string[] = [];
  if (c.liqLong1h !== null && c.liqShort1h !== null && c.liqSources.length) {
    out.push(`Liquidated in the last hour (${c.liqSources.join(', ')}): ${compactUsd(c.liqLong1h)} longs, ${compactUsd(c.liqShort1h)} shorts`);
  }
  if (c.clusterBelow !== null && c.clusterAbove !== null) {
    out.push(`Tracked Hyperliquid positions that liquidate within ${c.nearLiqPct}%: ${compactUsd(c.clusterBelow)} below the price (longs), ${compactUsd(c.clusterAbove)} above (shorts)`);
  }
  if (c.whaleFlow1h !== null && Math.abs(c.whaleFlow1h) >= 1) {
    out.push(`Tracked whales in the last hour: ${c.whaleFlow1h > 0 ? 'bought' : 'sold'} ${compactUsd(Math.abs(c.whaleFlow1h))} net`);
  }
  return out;
}

function hlTradeUrl(coin: string): string | null {
  return /^[A-Za-z0-9]{1,20}$/.test(coin) ? `https://app.hyperliquid.xyz/trade/${coin}` : null;
}

function buttons(coin: string, ctx: FormatContext) {
  const btn = (text: string, url: string | null): InlineButton | null => (url ? { text, url } : null);
  const rows = [[btn('Chart on Hyperliquid', hlTradeUrl(coin))], [btn('Elyscope perps page', `${ctx.siteUrl.replace(/\/+$/, '')}/terminal#perps`)]].map((r) =>
    r.filter((b): b is InlineButton => b !== null),
  );
  return cleanKeyboard({ inline_keyboard: rows });
}

export interface CallExtras {
  /** The position the account opens for it: margin and leverage, or null (signal only). */
  trade: { marginUsd: number; leverage: number; stopPx: number; takePx: number; dryRun: boolean } | null;
}

export function formatPerpsCall(call: Pick<CallRow, 'coin' | 'direction' | 'score' | 'entry_px' | 'reasons' | 'context_json'>, extras: CallExtras, ctx: FormatContext): Formatted {
  let reasons: string[] = [];
  try {
    const r = JSON.parse(call.reasons) as unknown;
    if (Array.isArray(r)) reasons = r.filter((x): x is string => typeof x === 'string').slice(0, 8);
  } catch {
    reasons = [];
  }
  const side = call.direction === 'long' ? 'LONG' : 'SHORT';
  const t = extras.trade;
  const blocks: string[][] = [
    [`${MARK} <b>${PERPS_TITLE}: ${e(call.coin)} ${side}</b>`, `Entry ${e(fmtPx(call.entry_px))} (mark price) | score ${call.score}/100`],
    [`<b>Why</b>`, ...reasons.map((r) => `${BULLET} ${e(r)}`)],
    t
      ? [
          `<b>${t.dryRun ? 'Simulated position (no real order)' : 'The perps account opens this position'}</b>`,
          `${e(fmtUsd(t.marginUsd))} margin at ${t.leverage}x isolated, stop ${e(fmtPx(t.stopPx))}, take profit ${e(fmtPx(t.takePx))}`,
        ]
      : ['<i>Signal only: no position is opened for this one.</i>'],
    [`<i>${PERPS_FOOTER}</i>`],
  ];
  const telegram = truncate(noDashes(blocks.filter((b) => b.length).map((b) => b.join('\n')).join('\n\n')), 4000);
  return { telegram, x: null, xReply: null, buttons: buttons(call.coin, ctx) };
}

const EXIT_LABEL: Record<string, string> = {
  stop_loss: 'stop loss',
  take_profit: 'take profit',
  time: 'time limit reached',
  manual: 'closed by hand',
  stop_missed: 'closed by the watcher (stop not seen on the exchange)',
};

export function formatPerpsClose(p: PositionRow, ctx: FormatContext): Formatted {
  const side = p.direction === 'long' ? 'LONG' : 'SHORT';
  const pnl = p.pnl_usd;
  const lines = [
    `${CLOSE} <b>${PERPS_TITLE}: ${e(p.coin)} ${side} closed${p.dry_run ? ' (simulated)' : ''}</b>`,
    `Reason: ${e(EXIT_LABEL[p.exit_reason ?? ''] ?? 'unknown')}`,
    `Entry ${e(fmtPx(p.entry_px))}, exit ${e(fmtPx(p.exit_px))}`,
    `Result: ${pnl === null ? 'unknown' : e(fmtUsd(pnl))} after fees and funding on ${e(fmtUsd(p.margin_usd))} margin${pnl === null ? '' : ` (${signedPct((pnl / p.margin_usd) * 100, 1)})`}`,
  ];
  const telegram = truncate(noDashes([lines.join('\n'), `<i>${PERPS_FOOTER}</i>`].join('\n\n')), 4000);
  return { telegram, x: null, xReply: null, buttons: buttons(p.coin, ctx) };
}
