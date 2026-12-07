/**
 * Message formatters. Pure functions: same input, same text. Every message is
 * built only from a stored signals row (SignalView) or a typed payload.
 *
 * Telegram gets HTML (parse_mode HTML, every dynamic value escaped). X gets a
 * short plain-text main post with no links at all, and a reply that carries
 * the links. No em dashes or en dashes anywhere, no hype words, no "buy now",
 * no price talk.
 */
import { montraTokenUrl, txUrl } from '../chain.js';
import { dexscreenerPoolUrl } from '../montra/dexscreener.js';
import { verdictLabel, type BuilderVerdict, type SignalView } from './signal-view.js';
import {
  cleanLines,
  cleanText,
  defang,
  escapeHtml,
  fmtDecimal,
  fmtInt,
  fmtPct,
  fmtUsd,
  isTxHash,
  noDashes,
  num,
  safeGithubUrl,
  shortHex,
  stripLinks,
  tokenLabel,
  tokenTicker,
  truncate,
  UNKNOWN,
  X_MAX,
  xLength,
} from './text.js';
import type {
  AlertPayload,
  BuybackPayload,
  CallPayload,
  ExitPayload,
  RecapPayload,
  SettlementPayload,
} from './types.js';

export const FOOTER = 'Not financial advice. Automated checks, not a guarantee.';
export const SHORT_FOOTER = 'Not financial advice.';
export const PROJECT_TICKER = '$ESCOPE';
const TELEGRAM_MAX = 4000;
const BULLET = String.fromCodePoint(0x2022);
const WARN = String.fromCodePoint(0x26a0, 0xfe0f);

export interface Formatted {
  /** Telegram HTML (parse_mode HTML). */
  telegram: string;
  /** X main post: plain text, no links, at most 280 weighted characters. Null when this kind has no X post. */
  x: string | null;
  /** X reply that carries the links. Null when there is nothing to link. */
  xReply: string | null;
}

export interface FormatContext {
  /** Public site, e.g. https://elyscope.fun (no trailing slash). */
  siteUrl: string;
}

export interface SettlementContext {
  buybackPct: number;
  costsPct: number;
  staysPct: number;
}

// ---------------------------------------------------------------------------
// helpers

const e = escapeHtml;
/** Stored free text (reasons): escaped and defanged so no client turns it into a link. */
const t = (s: string): string => e(defang(s));
const a = (url: string, label: string): string => `<a href="${e(url)}">${e(label)}</a>`;
const githubLabel = (url: string): string => url.replace(/^https:\/\//, '');

function txLink(hash: string | null | undefined): string | null {
  return isTxHash(hash) ? a(txUrl(hash), shortHex(hash, 8, 6)) : null;
}

/** HYPE amount from a payload decimal string. */
const hype = (v: string | null | undefined): string => (v === null || v === undefined ? UNKNOWN : fmtDecimal(v, 4));
const tokens = (v: string | null | undefined): string => (v === null || v === undefined ? UNKNOWN : fmtDecimal(v, 2));

/** "+0.12" / "-0.05" from a decimal string, "unknown" otherwise. */
function signed(v: string | null | undefined): string {
  const f = hype(v);
  if (f === UNKNOWN || f.startsWith('-') || !/[1-9]/.test(f)) return f;
  return `+${f}`;
}

function finish(text: string): string {
  return truncate(noDashes(text), TELEGRAM_MAX);
}

interface XLine {
  text: string;
  /** 0 = keep; higher numbers are dropped first when the post is too long. */
  drop: number;
}

/** Joins lines into an X post of at most 280 weighted characters, with no links. */
export function fitX(lines: XLine[]): string {
  const cleaned = lines
    .map((l) => ({ ...l, text: stripLinks(noDashes(l.text)) }))
    .filter((l) => l.text.length > 0);
  const join = (ls: XLine[]): string => ls.map((l) => l.text).join('\n');
  let cur = [...cleaned];
  while (xLength(join(cur)) > X_MAX) {
    const maxDrop = Math.max(...cur.map((l) => l.drop));
    if (maxDrop <= 0) break;
    const idx = cur.map((l) => l.drop).lastIndexOf(maxDrop);
    cur = cur.filter((_, i) => i !== idx);
  }
  let out = join(cur);
  if (xLength(out) > X_MAX && cur.length > 0) {
    // Only required lines left: shorten the first line (the title).
    const rest = join(cur.slice(1));
    const room = X_MAX - xLength(rest) - 1;
    out = room > 8 ? `${truncate(cur[0]!.text, room)}\n${rest}` : truncate(out, X_MAX);
    while (xLength(out) > X_MAX) out = truncate(out, [...out].length - 1);
  }
  return out;
}

function builderScore(score: number | null): string {
  return score === null ? '' : `, score ${score}/100`;
}

/** Short builder words for one line: "builder ok 72/100", "no builder evidence". */
export function builderShort(verdict: BuilderVerdict | null, score: number | null): string {
  const s = score === null ? '' : ` ${score}/100`;
  switch (verdict) {
    case 'ok':
    case 'weak':
      return `builder ${verdict}${s}`;
    case 'red_flag':
      return `builder red flag${s}`;
    default:
      return verdictLabel(verdict);
  }
}

// ---------------------------------------------------------------------------
// signal

function numbersLine(v: SignalView, html: boolean): string {
  const n = v.numbers;
  let liq = UNKNOWN;
  if (n.liquidityUsd !== null) liq = fmtUsd(n.liquidityUsd);
  else if (n.liquidityHype !== null) liq = `${fmtDecimal(n.liquidityHype, 2)} HYPE`;
  const parts = [
    `holders ${fmtInt(n.holders)}`,
    `top 10 ${fmtPct(n.top10Pct)}`,
    `creator ${fmtPct(n.creatorPct)}`,
    `liquidity ${liq}`,
  ];
  return html ? `<b>Key numbers:</b> ${e(parts.join(', '))}` : parts.join(', ');
}

function builderTelegram(b: SignalView['builder']): string[] {
  const out: string[] = [];
  const reasons = b.reasons.slice(0, 2);
  switch (b.verdict) {
    case 'red_flag':
      out.push(`${WARN} <b>Builder red flag${e(builderScore(b.score))}</b>`);
      break;
    case 'none':
      out.push('<b>Builder: no builder evidence</b>');
      out.push('No GitHub link was found for this project.');
      break;
    case 'unknown':
      out.push(`<b>Builder: unknown${e(builderScore(b.score))}</b>`);
      if (!reasons.length) out.push('The GitHub check could not complete.');
      break;
    case 'ok':
    case 'weak':
      out.push(`<b>Builder: ${b.verdict}${e(builderScore(b.score))}</b>`);
      break;
    default:
      out.push('<b>Builder: check pending</b>');
  }
  if (b.verdict !== 'none') for (const r of reasons) out.push(`${BULLET} ${t(r)}`);
  if (b.githubUrl) out.push(`GitHub: ${a(b.githubUrl, githubLabel(b.githubUrl))}`);
  return out;
}

export function formatSignal(v: SignalView, ctx: FormatContext): Formatted {
  const label = tokenLabel(v.name, v.symbol, v.token);
  const score = v.onchain.score === null ? UNKNOWN : `${v.onchain.score}/100`;
  const onchainReasons = v.onchain.reasons.slice(0, 5);
  const dexscreener = dexscreenerPoolUrl(v.poolId);

  const tg: string[] = [
    `<b>Signal: ${e(label)}</b>`,
    `<code>${e(v.token)}</code>`,
    '',
    `<b>On-chain: ${e(v.onchain.status)}, score ${e(score)}</b>`,
    ...onchainReasons.map((r) => `${BULLET} ${t(r)}`),
    '',
    ...builderTelegram(v.builder),
    '',
    numbersLine(v, true),
    '',
    a(montraTokenUrl(v.token), 'View on Montra'),
    ...(dexscreener ? [a(dexscreener, 'View on DexScreener')] : []),
    '',
    `<i>${FOOTER}</i>`,
  ];

  const b = v.builder;
  const firstReason = b.reasons[0] ? cleanText(b.reasons[0], 90) : null;
  let builderLine: string;
  if (b.verdict === 'none') builderLine = 'No builder evidence (no GitHub found)';
  else if (b.verdict === 'red_flag') builderLine = `Builder red flag${builderScore(b.score)}`;
  else if (b.verdict === null) builderLine = 'Builder check pending';
  else builderLine = `Builder ${b.verdict}${builderScore(b.score)}`;

  const x = fitX([
    { text: `Signal: ${label}`, drop: 0 },
    { text: `On-chain ${v.onchain.status}, score ${score}`, drop: 0 },
    { text: builderLine, drop: 0 },
    // A red flag keeps its reason longer than the numbers; otherwise the numbers stay longer.
    { text: firstReason && b.verdict !== 'none' ? `Builder note: ${firstReason}` : '', drop: b.verdict === 'red_flag' ? 1 : 3 },
    { text: numbersLine(v, false), drop: 2 },
    { text: `CA: ${v.token}`, drop: 0 },
    { text: FOOTER, drop: 0 },
  ]);

  const reply = [`Montra: ${montraTokenUrl(v.token)}`];
  if (dexscreener) reply.push(`DexScreener: ${dexscreener}`);
  if (b.githubUrl) reply.push(`GitHub: ${b.githubUrl}`);
  reply.push(`All signals: ${ctx.siteUrl}/signals`);

  return { telegram: finish(tg.join('\n')), x, xReply: noDashes(reply.join('\n')) };
}

// ---------------------------------------------------------------------------
// call

export function formatCall(p: CallPayload, ctx: FormatContext): Formatted {
  const token = p.token.toLowerCase();
  const label = tokenLabel(p.name, p.symbol, token);
  const usd = num(p.sizeUsd) === null ? '' : ` (about ${fmtUsd(p.sizeUsd)})`;
  const github = safeGithubUrl(p.githubUrl);
  const verdict = p.builderVerdict;
  const entry = num(p.entryMcapUsd ?? null) === null ? null : fmtUsd(p.entryMcapUsd as number);

  const tg: string[] = [
    `<b>Call: the agent is buying ${e(label)}</b>`,
    `<code>${e(token)}</code>`,
    '',
    `Size: ${e(hype(p.sizeHype))} HYPE${e(usd)}`,
  ];
  if (entry) tg.push(`Entry market cap: ${e(entry)}`);
  tg.push(`On-chain score: ${e(String(p.onchainScore))}/100`);
  if (verdict === 'none') tg.push('Builder: no builder evidence');
  else if (verdict === 'red_flag') tg.push(`${WARN} <b>Builder red flag${e(builderScore(p.builderScore))}</b>`);
  else tg.push(`Builder: ${e(verdict)}${e(builderScore(p.builderScore))}`);
  if (github) tg.push(`GitHub: ${a(github, githubLabel(github))}`);
  tg.push('', a(montraTokenUrl(token), 'View on Montra'));
  if (p.dryRun) tg.push('', 'Dry run: simulated trade, no transaction is sent.');
  tg.push('', `<i>${FOOTER}</i>`);

  const x = fitX([
    { text: `Call: the agent is buying ${label}`, drop: 0 },
    { text: `Size: ${hype(p.sizeHype)} HYPE${usd}`, drop: 0 },
    { text: entry ? `Entry market cap: ${entry}` : '', drop: 1 },
    { text: `On-chain ${p.onchainScore}/100, ${builderShort(verdict, p.builderScore)}`, drop: 0 },
    { text: `CA: ${token}`, drop: 0 },
    { text: p.dryRun ? 'Dry run: simulated trade, no transaction.' : '', drop: 0 },
    { text: FOOTER, drop: 0 },
  ]);

  const reply = [`Montra: ${montraTokenUrl(token)}`];
  if (github) reply.push(`GitHub: ${github}`);
  reply.push(`Live terminal: ${ctx.siteUrl}`);

  return { telegram: finish(tg.join('\n')), x, xReply: noDashes(reply.join('\n')) };
}

// ---------------------------------------------------------------------------
// exit

export function formatExit(p: ExitPayload): Formatted {
  const ticker = tokenTicker(p.symbol, p.token.toLowerCase());
  const reason = cleanText(p.reason, 80) || 'exit';
  const tg: string[] = [
    `<b>Exit: ${e(ticker)}, ${t(reason)}</b>`,
    `Sold ${e(tokens(p.soldTokens))} tokens for ${e(hype(p.proceedsHype))} HYPE`,
  ];
  if (p.pnlHype !== null) {
    const pct = num(p.pnlPct) === null ? '' : ` (${fmtPct(p.pnlPct, 1, true)})`;
    tg.push(`Realized PnL: ${e(signed(p.pnlHype))} HYPE${e(pct)}`);
  }
  tg.push(`Position #${e(String(p.positionId))}`);
  const tx = txLink(p.txHash);
  if (tx) tg.push(`Transaction: ${tx}`);
  if (p.dryRun) tg.push('Dry run: simulated, no transaction was sent.');
  return { telegram: finish(tg.join('\n')), x: null, xReply: null };
}

// ---------------------------------------------------------------------------
// buyback

export function formatBuyback(p: BuybackPayload): Formatted {
  const title = p.source === 'settlement' ? 'Settlement buyback and burn' : 'Buyback and burn';
  const tg: string[] = [
    `<b>${title}</b>`,
    `Spent ${e(hype(p.hypeIn))} HYPE, burned ${e(tokens(p.tokensBurned))} ${PROJECT_TICKER}`,
  ];
  const swap = txLink(p.swapTx);
  const burn = txLink(p.burnTx);
  tg.push(`Swap: ${swap ?? (p.dryRun ? 'not sent (dry run)' : UNKNOWN)}`);
  tg.push(`Burn: ${burn ?? (p.dryRun ? 'not sent (dry run)' : UNKNOWN)}`);
  if (p.dryRun) tg.push('Dry run: simulated, no transaction was sent.');
  return { telegram: finish(tg.join('\n')), x: null, xReply: null };
}

// ---------------------------------------------------------------------------
// settlement

export function formatSettlement(p: SettlementPayload, split: SettlementContext): Formatted {
  const week = cleanText(p.week, 32) || UNKNOWN;
  const reason = cleanText(p.reason, 300);
  const tg: string[] = [];
  if (p.action === 'settle') {
    tg.push(
      `<b>Weekly settlement, week ${e(week)}</b>`,
      `Profit above the high-water mark: ${e(hype(p.profitHype))} HYPE`,
      `${split.buybackPct}% buyback and burn: ${e(hype(p.buybackHype))} HYPE`,
      `${split.costsPct}% running costs: ${e(hype(p.costsHype))} HYPE`,
      `${split.staysPct}% stays in the agent wallet: ${e(hype(p.staysHype))} HYPE`,
    );
    if (reason) tg.push(t(reason));
  } else if (p.action === 'roll') {
    tg.push(`<b>Weekly settlement, week ${e(week)}</b>`, 'No payout this week, the profit rolls over to next week.');
    if (reason) tg.push(t(reason));
    if (p.profitHype !== null) tg.push(`Profit above the high-water mark so far: ${e(hype(p.profitHype))} HYPE`);
  } else {
    tg.push(`<b>Weekly settlement, week ${e(week)}: skipped</b>`);
    if (reason) tg.push(t(reason));
  }
  const links = p.txs.map((t) => txLink(t)).filter((x): x is string => x !== null);
  if (links.length) tg.push(`Transactions: ${links.join(', ')}`);
  if (p.dryRun) tg.push('Dry run: simulated, nothing was moved.');
  return { telegram: finish(tg.join('\n')), x: null, xReply: null };
}

// ---------------------------------------------------------------------------
// recap

export function formatRecap(p: RecapPayload, ctx: FormatContext): Formatted {
  const week = cleanText(p.week, 32) || UNKNOWN;
  const win = p.winRatePct === null ? UNKNOWN : fmtPct(p.winRatePct, 0);
  const usd = num(p.realizedUsd) === null ? '' : ` (${fmtUsd(p.realizedUsd)})`;
  const next = cleanText(p.nextSettlement, 60) || UNKNOWN;
  const burned = `${tokens(p.burnedWeek)} this week, ${tokens(p.burnedTotal)} in total`;

  const tg: string[] = [
    `<b>Weekly recap, week ${e(week)}</b>`,
    `Trades: ${e(fmtInt(p.trades))}, win rate ${e(win)}`,
    `Realized profit: ${e(signed(p.realizedHype))} HYPE${e(usd)}`,
    `Fees in: ${e(hype(p.feesInHype))} HYPE`,
    `${PROJECT_TICKER} burned: ${e(burned)}`,
    `Wallet value: ${e(hype(p.walletValueHype))} HYPE`,
    `Next settlement: ${e(next)}`,
    '',
    a(ctx.siteUrl, 'Live terminal'),
    '',
    `<i>${SHORT_FOOTER}</i>`,
  ];

  const x = fitX([
    { text: `Weekly recap, week ${week}`, drop: 0 },
    { text: `Trades: ${fmtInt(p.trades)}, win rate ${win}`, drop: 0 },
    { text: `Realized profit: ${signed(p.realizedHype)} HYPE${usd}`, drop: 0 },
    { text: `Fees in: ${hype(p.feesInHype)} HYPE`, drop: 1 },
    { text: `${PROJECT_TICKER} burned: ${burned}`, drop: 0 },
    { text: `Wallet value: ${hype(p.walletValueHype)} HYPE`, drop: 1 },
    { text: `Next settlement: ${next}`, drop: 2 },
    { text: SHORT_FOOTER, drop: 0 },
  ]);

  return { telegram: finish(tg.join('\n')), x, xReply: `Live terminal: ${ctx.siteUrl}` };
}

// ---------------------------------------------------------------------------
// alert (owner chat only)

export function formatAlert(p: AlertPayload): Formatted {
  const level = p.level === 'warn' ? 'warning' : p.level === 'error' ? 'error' : 'info';
  const msg = cleanLines(p.message, 1500, 20) || '(empty alert)';
  const mark = p.level === 'error' ? `${WARN} ` : '';
  return { telegram: finish(`${mark}<b>Elyscope alert (${level})</b>\n${e(msg)}`), x: null, xReply: null };
}

/** Plain text of a Telegram HTML message, for console prints. */
export function htmlToPlain(html: string): string {
  return html
    .replace(/<a href="([^"]*)">([^<]*)<\/a>/g, (_m, href: string, label: string) => `${label} (${href})`)
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}
