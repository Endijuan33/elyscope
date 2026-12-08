/**
 * Message formatters. Pure functions: same input, same text. Every message is
 * built only from a stored signals row (SignalView) or a typed payload.
 *
 * Telegram gets HTML (parse_mode HTML, every dynamic value escaped) and, for
 * every message about a token, URL buttons under it (reply_markup): DexScreener
 * and Montra, GitHub and the project's X when known, and the live terminal. The
 * links live in the buttons, not in the text. X gets a short plain-text main
 * post with no links at all, and a reply that carries the links. No em dashes
 * or en dashes anywhere, no hype words, no "buy now", no price talk. A number
 * that is not known is left out (or shown as "unknown"), never guessed.
 */
import { montraTokenUrl, txUrl } from '../chain.js';
import { dexscreenerPoolUrl } from '../montra/dexscreener.js';
import { verdictLabel, type BuilderVerdict, type SignalView } from './signal-view.js';
import { cleanKeyboard, type InlineButton, type InlineKeyboard } from './telegram.js';
import {
  cleanLines,
  cleanText,
  defang,
  escapeHtml,
  fmtAge,
  fmtDecimal,
  fmtInt,
  fmtMultiple,
  fmtPct,
  fmtUsd,
  isAddress,
  isTxHash,
  noDashes,
  num,
  safeGithubUrl,
  safeXUrl,
  shortHex,
  stripLinks,
  tokenLabel,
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

/** X footer (signal, call). */
export const FOOTER = 'Not financial advice. Automated checks, not a guarantee.';
export const SHORT_FOOTER = 'Not financial advice.';
/** The short line at the bottom of every public Telegram message. */
export const TG_FOOTER = 'Public testing. Not financial advice.';
export const PROJECT_TICKER = '$ESCOPE';
const TELEGRAM_MAX = 4000;
const BULLET = String.fromCodePoint(0x2022);
const WARN = String.fromCodePoint(0x26a0, 0xfe0f);
const CHECK = String.fromCodePoint(0x2705);
/** One small marker in front of each title. */
const MARK = {
  signal: String.fromCodePoint(0x1f4e1), // satellite antenna
  call: String.fromCodePoint(0x1f3af), // direct hit
  takeProfit: String.fromCodePoint(0x1f4b0), // money bag
  exit: String.fromCodePoint(0x1f4e4), // outbox tray
  buyback: String.fromCodePoint(0x1f525), // fire
  settlement: String.fromCodePoint(0x1f4c5), // calendar
  recap: String.fromCodePoint(0x1f4ca), // bar chart
} as const;
/** Button labels. */
export const BUTTON = {
  dexscreener: `${String.fromCodePoint(0x1f4c8)} DexScreener`,
  montra: 'Montra',
  github: 'GitHub',
  x: 'Project on X',
  terminal: 'Elyscope live terminal',
} as const;

export interface Formatted {
  /** Telegram HTML (parse_mode HTML). */
  telegram: string;
  /** X main post: plain text, no links, at most 280 weighted characters. Null when this kind has no X post. */
  x: string | null;
  /** X reply that carries the links. Null when there is nothing to link. */
  xReply: string | null;
  /** Telegram URL buttons under the message (reply_markup). Null when there are none. */
  buttons: InlineKeyboard | null;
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
// shared token parts: buttons, facts, builder

/** "owner/repo" of a safe GitHub link, shown as tap-to-copy text (the button carries the link). */
function repoLine(githubUrl: string | null): string | null {
  return githubUrl ? `Repo: <code>${e(githubLabel(githubUrl).replace(/^github\.com\//, ''))}</code>` : null;
}

/** The live terminal page, e.g. https://elyscope.fun/terminal. */
export function terminalUrl(ctx: FormatContext): string {
  return `${ctx.siteUrl.replace(/\/+$/, '')}/terminal`;
}

/** Only https links become buttons; empty rows are dropped. Null when nothing is left. */
function keyboard(rows: Array<Array<InlineButton | null>>): InlineKeyboard | null {
  return cleanKeyboard({ inline_keyboard: rows.map((r) => r.filter((b): b is InlineButton => b !== null)) });
}

const button = (text: string, url: string | null): InlineButton | null => (url ? { text, url } : null);

export interface TokenLinks {
  token: string;
  poolId?: string | null;
  githubUrl?: string | null;
  xUrl?: string | null;
}

/**
 * The URL buttons under every message about a token:
 * row 1 DexScreener, Montra; row 2 GitHub, X (each only when known); row 3 the live terminal.
 */
export function tokenButtons(l: TokenLinks, ctx: FormatContext): InlineKeyboard | null {
  const token = l.token.toLowerCase();
  return keyboard([
    [button(BUTTON.dexscreener, dexscreenerPoolUrl(l.poolId)), button(BUTTON.montra, isAddress(token) ? montraTokenUrl(token) : null)],
    [button(BUTTON.github, safeGithubUrl(l.githubUrl)), button(BUTTON.x, safeXUrl(l.xUrl))],
    [button(BUTTON.terminal, terminalUrl(ctx))],
  ]);
}

/** Only the live terminal button. */
function terminalButtons(ctx: FormatContext | undefined): InlineKeyboard | null {
  return ctx ? keyboard([[button(BUTTON.terminal, terminalUrl(ctx))]]) : null;
}

interface FactNumbers {
  holders: number | null;
  top10Pct: number | null;
  creatorPct: number | null;
  liquidityUsd: number | null;
  liquidityHype: string | null;
}

/** Telegram lines with the known on-chain facts only; nothing for an unknown value. */
function factLines(n: FactNumbers | null | undefined): string[] {
  if (!n) return [];
  const holders: string[] = [];
  if (num(n.holders) !== null) holders.push(`Holders ${fmtInt(n.holders)}`);
  if (num(n.top10Pct) !== null) holders.push(`Top 10 ${fmtPct(n.top10Pct)}`);
  if (num(n.creatorPct) !== null) holders.push(`Creator ${fmtPct(n.creatorPct)}`);
  const out: string[] = [];
  if (holders.length) out.push(e(holders.join(' | ')));
  if (num(n.liquidityUsd) !== null) out.push(`Liquidity ${e(fmtUsd(n.liquidityUsd))}`);
  else if (num(n.liquidityHype) !== null) out.push(`Liquidity ${e(fmtDecimal(n.liquidityHype, 2))} HYPE`);
  return out;
}

const launchLine = (ageSec: number | null | undefined): string | null =>
  num(ageSec) === null || (ageSec as number) < 0 ? null : `Launch age: ${e(fmtAge(ageSec))}`;

/** Blocks of lines joined by one empty line; empty blocks are skipped. */
function blocks(...bs: Array<Array<string | null | undefined>>): string {
  return bs
    .map((b) => b.filter((l): l is string => typeof l === 'string' && l.length > 0))
    .filter((b) => b.length > 0)
    .map((b) => b.join('\n'))
    .join('\n\n');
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

/** The builder line every message shows for a token the project has not confirmed (never a plain "ok"). */
export const UNCONFIRMED_TITLE = 'Builder: not confirmed by the project yet';
export const UNCONFIRMED_NOTE = 'The repo looks fine, but neither the repo nor its website names this token yet. Anyone can launch a token that points at a real project.';
/** The stored reason that says the same (src/builder/score.ts UNCONFIRMED_REASON), left out next to the line above. */
const isUnconfirmedReason = (r: string): boolean => /^not confirmed:/i.test(r);

function builderTelegram(b: SignalView['builder']): string[] {
  const out: string[] = [];
  const unconfirmed = b.verdict === 'ok' && b.confirmation === 'unconfirmed';
  const reasons = b.reasons.filter((r) => !isUnconfirmedReason(r)).slice(0, 2);
  if (unconfirmed) {
    out.push(`${WARN} <b>${e(UNCONFIRMED_TITLE)}${e(builderScore(b.score))}</b>`);
    out.push(e(UNCONFIRMED_NOTE));
    for (const r of reasons) out.push(`${BULLET} ${t(r)}`);
    const repo = repoLine(b.githubUrl);
    if (repo) out.push(repo);
    return out;
  }
  if (b.confirmation === 'confirmed' && (b.verdict === 'ok' || b.verdict === 'weak')) {
    out.push(`<b>Builder: ${b.verdict}${e(builderScore(b.score))}</b>`);
    out.push(`${CHECK} Confirmed by the project${b.confirmedWhy ? `: ${t(b.confirmedWhy)}` : ''}`);
    for (const r of reasons.filter((x) => x !== b.confirmedWhy)) out.push(`${BULLET} ${t(r)}`);
    const repo = repoLine(b.githubUrl);
    if (repo) out.push(repo);
    return out;
  }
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
  const repo = repoLine(b.githubUrl);
  if (repo) out.push(repo);
  return out;
}

/** What the poster adds to a stored signal row: the project's X profile and the launch age. */
export interface SignalExtras {
  xUrl?: string | null;
  launchAgeSec?: number | null;
  /** What the repo contains (src/builder/snapshot.ts repoLines): untrusted repo text, escaped here. */
  repoLines?: string[] | null;
  /**
   * A late confirmation post ('confirmed'): seconds from the launch to the
   * project's confirmation (null when the launch time is unknown). Undefined for
   * a plain signal.
   */
  confirmedAfterSec?: number | null;
}

/** The repo snapshot lines (untrusted repo text): cleaned, defanged, escaped, at most 3. */
function repoSnapshotLines(lines: string[] | null | undefined): string[] {
  return (Array.isArray(lines) ? lines : [])
    .filter((l): l is string => typeof l === 'string')
    .map((l) => cleanText(l, 200))
    .filter(Boolean)
    .slice(0, 3)
    .map((l) => `<i>${t(l)}</i>`);
}

export function formatSignal(v: SignalView, ctx: FormatContext, extra: SignalExtras = {}): Formatted {
  const label = tokenLabel(v.name, v.symbol, v.token);
  const score = v.onchain.score === null ? UNKNOWN : `${v.onchain.score}/100`;
  const n = v.numbers;
  // A reason that only repeats a number the facts lines already show is left out.
  const repeats = (r: string): boolean =>
    (n.holders !== null && /^\d[\d,]* holders$/i.test(r)) ||
    (n.top10Pct !== null && /^top 10 hold [\d.]+%$/i.test(r)) ||
    (n.creatorPct !== null && /^creator holds [\d.]+%$/i.test(r));
  const onchainReasons = v.onchain.reasons.filter((r) => !repeats(r)).slice(0, 5);
  const dexscreener = dexscreenerPoolUrl(v.poolId);
  const mcap = num(v.numbers.marketCapUsd) === null ? null : `Market cap at scan: ${e(fmtUsd(v.numbers.marketCapUsd))}`;

  const late = extra.confirmedAfterSec !== undefined;
  const after = late && num(extra.confirmedAfterSec) !== null && (extra.confirmedAfterSec as number) >= 0 ? ` ${fmtAge(extra.confirmedAfterSec)} after launch` : '';
  const head = late
    ? [
        `${CHECK} <b>Confirmed by the project: ${e(label)}</b>`,
        `<code>${e(v.token)}</code>`,
        e(`The project confirmed this token${after}. On-chain checks run again at the confirmation: passed.`),
      ]
    : [`${MARK.signal} <b>Signal: ${e(label)}</b>`, `<code>${e(v.token)}</code>`];
  const tg = blocks(
    head,
    [mcap, launchLine(extra.launchAgeSec), ...factLines(v.numbers)],
    [`<b>On-chain: ${e(v.onchain.status)}, score ${e(score)}</b>`, ...onchainReasons.map((r) => `${BULLET} ${t(r)}`)],
    builderTelegram(v.builder),
    repoSnapshotLines(extra.repoLines),
    [`<i>${TG_FOOTER}</i>`],
  );

  const b = v.builder;
  const unconfirmed = b.verdict === 'ok' && b.confirmation === 'unconfirmed';
  const shownReason = b.reasons.find((r) => !isUnconfirmedReason(r));
  const firstReason = shownReason ? cleanText(shownReason, 90) : null;
  let builderLine: string;
  if (unconfirmed) builderLine = `Builder not confirmed by the project yet${builderScore(b.score)}`;
  else if (b.verdict === 'none') builderLine = 'No builder evidence (no GitHub found)';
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

  return {
    telegram: finish(tg),
    x,
    xReply: noDashes(reply.join('\n')),
    buttons: tokenButtons({ token: v.token, poolId: v.poolId, githubUrl: b.githubUrl, xUrl: extra.xUrl }, ctx),
  };
}

// ---------------------------------------------------------------------------
// call

/** "Copy buy: following 2 top wallets" for a copy buy, null for a signal buy. */
function copyLine(n: number | null | undefined): string | null {
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? `Copy buy: following ${n} top wallet${n === 1 ? '' : 's'}` : null;
}

export function formatCall(p: CallPayload, ctx: FormatContext): Formatted {
  const token = p.token.toLowerCase();
  const label = tokenLabel(p.name, p.symbol, token);
  const usd = num(p.sizeUsd) === null ? '' : ` (about ${fmtUsd(p.sizeUsd)})`;
  const github = safeGithubUrl(p.githubUrl);
  const verdict = p.builderVerdict;
  const entry = num(p.entryMcapUsd ?? null) === null ? null : fmtUsd(p.entryMcapUsd as number);
  const dexscreener = dexscreenerPoolUrl(p.poolId);
  const reason = verdict === 'none' ? '' : cleanText(p.builderReason ?? '', 160);

  let builderHead: string;
  if (verdict === 'none') builderHead = '<b>Builder: no builder evidence</b>';
  else if (verdict === 'red_flag') builderHead = `${WARN} <b>Builder red flag${e(builderScore(p.builderScore))}</b>`;
  else builderHead = `<b>Builder: ${e(verdict)}${e(builderScore(p.builderScore))}</b>`;

  const copied = copyLine(p.copyWallets);
  const tg = blocks(
    [`${MARK.call} <b>Call: the agent is buying ${e(label)}</b>`, `<code>${e(token)}</code>`],
    [copied ? `<b>${e(copied)}</b>` : null, `Size: ${e(hype(p.sizeHype))} HYPE${e(usd)}`, entry ? `Entry market cap: ${e(entry)}` : null, launchLine(p.launchAgeSec)],
    [`<b>On-chain score: ${e(String(p.onchainScore))}/100</b>`, ...factLines(p.facts)],
    [builderHead, reason ? `${BULLET} ${t(reason)}` : null, repoLine(github), ...repoSnapshotLines(p.repoLines)],
    [p.dryRun ? '<i>Dry run: simulated trade, no transaction is sent.</i>' : null],
    [`<i>${TG_FOOTER}</i>`],
  );

  const x = fitX([
    { text: `Call: the agent is buying ${label}`, drop: 0 },
    { text: copied ?? '', drop: 0 },
    { text: `Size: ${hype(p.sizeHype)} HYPE${usd}`, drop: 0 },
    { text: entry ? `Entry market cap: ${entry}` : '', drop: 1 },
    { text: `On-chain ${p.onchainScore}/100, ${builderShort(verdict, p.builderScore)}`, drop: 0 },
    { text: `CA: ${token}`, drop: 0 },
    { text: p.dryRun ? 'Dry run: simulated trade, no transaction.' : '', drop: 0 },
    { text: FOOTER, drop: 0 },
  ]);

  const reply = [`Montra: ${montraTokenUrl(token)}`];
  if (dexscreener) reply.push(`DexScreener: ${dexscreener}`);
  if (github) reply.push(`GitHub: ${github}`);
  reply.push(`Live terminal: ${ctx.siteUrl}`);

  return {
    telegram: finish(tg),
    x,
    xReply: noDashes(reply.join('\n')),
    buttons: tokenButtons({ token, poolId: p.poolId, githubUrl: github, xUrl: p.xUrl }, ctx),
  };
}

// ---------------------------------------------------------------------------
// exit

const isTakeProfit = (p: ExitPayload): boolean => p.exitKind === 'take_profit' || (!p.exitKind && /^take profit\b/i.test(p.reason));

/** "Took profit at 3.12x: sold the initial + 10%, moonbag kept" from the rule label and the numbers. */
function takeProfitLine(p: ExitPayload, reason: string): string {
  const what = /^take profit [\d.]+x \(([^()]+)\)/i.exec(reason)?.[1]?.trim();
  const at = num(p.multiple ?? null) === null ? '' : ` at ${fmtMultiple(p.multiple)}`;
  const sold = what ? `sold ${/^\d/.test(what) ? `${what} of the tokens` : what}` : reason;
  return `Took profit${at}: ${sold}${p.moonbag === true ? ', moonbag kept' : ''}`;
}

/** "+$0.50" / "-$0.12" from a HYPE decimal string and a USD rate, null when either is unknown. */
function usdOf(hypeAmount: string | null | undefined, usdPerHype: number | null | undefined): string | null {
  const h = num(hypeAmount ?? null);
  const r = num(usdPerHype ?? null);
  if (h === null || r === null || r <= 0) return null;
  const v = h * r;
  // Cents, unless the amount is smaller than a cent.
  const abs = Math.abs(v);
  const f = abs >= 1 || abs < 0.01 ? fmtUsd(abs) : `$${abs.toFixed(2)}`;
  if (f === '$0.00') return f;
  return `${v > 0 ? '+' : '-'}${f}`;
}

export function formatExit(p: ExitPayload, ctx?: FormatContext): Formatted {
  const token = p.token.toLowerCase();
  const label = tokenLabel(p.name, p.symbol, token);
  const reason = cleanText(p.reason, 120) || 'exit';
  const tp = isTakeProfit(p);
  const closed = p.closed === true || p.pnlHype !== null;

  const head = tp
    ? [`${MARK.takeProfit} <b>Took profit: ${e(label)}</b>`, `<code>${e(token)}</code>`, t(takeProfitLine(p, reason))]
    : [`${MARK.exit} <b>Exit: ${e(label)}, ${t(reason)}</b>`, `<code>${e(token)}</code>`];

  const trade: Array<string | null> = [];
  if (num(p.multiple ?? null) !== null) trade.push(`Multiple vs entry: ${e(fmtMultiple(p.multiple))}`);
  trade.push(`Sold ${e(tokens(p.soldTokens))} tokens for ${e(hype(p.proceedsHype))} HYPE`);
  if (p.costHype != null && p.proceedsTotalHype != null) {
    trade.push(`HYPE in: ${e(hype(p.costHype))} | HYPE out${closed ? '' : ' so far'}: ${e(hype(p.proceedsTotalHype))}`);
  }
  if (p.pnlHype !== null) {
    const pct = num(p.pnlPct) === null ? '' : ` (${fmtPct(p.pnlPct, 1, true)})`;
    const usd = usdOf(p.pnlHype, p.usdPerHype);
    trade.push(`Realized PnL: ${e(signed(p.pnlHype))} HYPE${e(pct)}${usd ? `, about ${e(usd)}` : ''}`);
  }
  if (num(p.mcapUsd ?? null) !== null) trade.push(`Market cap: ${e(fmtUsd(p.mcapUsd))}`);
  const left = num(p.tokensLeft ?? null);
  if (left !== null && left > 0) {
    trade.push(p.moonbag === true ? `Moonbag kept: ${e(tokens(p.tokensLeft))} tokens` : `Tokens left: ${e(tokens(p.tokensLeft))}`);
  } else if (closed) trade.push('Position closed.');

  const tx = txLink(p.txHash);
  const tg = blocks(
    head,
    trade,
    [`Position #${e(String(p.positionId))}${tx ? ` | Transaction: ${tx}` : ''}`, p.dryRun ? '<i>Dry run: simulated, no transaction was sent.</i>' : null],
    [`<i>${TG_FOOTER}</i>`],
  );
  return {
    telegram: finish(tg),
    x: null,
    xReply: null,
    buttons: ctx ? tokenButtons({ token, poolId: p.poolId, githubUrl: p.githubUrl, xUrl: p.xUrl }, ctx) : null,
  };
}

// ---------------------------------------------------------------------------
// buyback

export function formatBuyback(p: BuybackPayload, ctx?: FormatContext): Formatted {
  const title = p.source === 'settlement' ? 'Settlement buyback and burn' : 'Buyback and burn';
  const tg: string[] = [
    `${MARK.buyback} <b>${title}</b>`,
    `Spent ${e(hype(p.hypeIn))} HYPE, burned ${e(tokens(p.tokensBurned))} ${PROJECT_TICKER}`,
  ];
  const swap = txLink(p.swapTx);
  const burn = txLink(p.burnTx);
  tg.push(`Swap: ${swap ?? (p.dryRun ? 'not sent (dry run)' : UNKNOWN)}`);
  tg.push(`Burn: ${burn ?? (p.dryRun ? 'not sent (dry run)' : UNKNOWN)}`);
  if (p.dryRun) tg.push('Dry run: simulated, no transaction was sent.');
  tg.push('', `<i>${TG_FOOTER}</i>`);
  return { telegram: finish(tg.join('\n')), x: null, xReply: null, buttons: terminalButtons(ctx) };
}

// ---------------------------------------------------------------------------
// settlement

export function formatSettlement(p: SettlementPayload, split: SettlementContext, ctx?: FormatContext): Formatted {
  const week = cleanText(p.week, 32) || UNKNOWN;
  const reason = cleanText(p.reason, 300);
  const tg: string[] = [];
  if (p.action === 'settle') {
    tg.push(
      `${MARK.settlement} <b>Weekly settlement, week ${e(week)}</b>`,
      `Profit above the high-water mark: ${e(hype(p.profitHype))} HYPE`,
      `${split.buybackPct}% buyback and burn: ${e(hype(p.buybackHype))} HYPE`,
      `${split.costsPct}% running costs: ${e(hype(p.costsHype))} HYPE`,
      `${split.staysPct}% stays in the agent wallet: ${e(hype(p.staysHype))} HYPE`,
    );
    if (reason) tg.push(t(reason));
  } else if (p.action === 'roll') {
    tg.push(`${MARK.settlement} <b>Weekly settlement, week ${e(week)}</b>`, 'No payout this week, the profit rolls over to next week.');
    if (reason) tg.push(t(reason));
    if (p.profitHype !== null) tg.push(`Profit above the high-water mark so far: ${e(hype(p.profitHype))} HYPE`);
  } else {
    tg.push(`${MARK.settlement} <b>Weekly settlement, week ${e(week)}: skipped</b>`);
    if (reason) tg.push(t(reason));
  }
  const links = p.txs.map((t) => txLink(t)).filter((x): x is string => x !== null);
  if (links.length) tg.push(`Transactions: ${links.join(', ')}`);
  if (p.dryRun) tg.push('Dry run: simulated, nothing was moved.');
  tg.push('', `<i>${TG_FOOTER}</i>`);
  return { telegram: finish(tg.join('\n')), x: null, xReply: null, buttons: terminalButtons(ctx) };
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
    `${MARK.recap} <b>Weekly recap, week ${e(week)}</b>`,
    `Trades: ${e(fmtInt(p.trades))}, win rate ${e(win)}`,
    `Realized profit: ${e(signed(p.realizedHype))} HYPE${e(usd)}`,
    `Fees in: ${e(hype(p.feesInHype))} HYPE`,
    `${PROJECT_TICKER} burned: ${e(burned)}`,
    `Wallet value: ${e(hype(p.walletValueHype))} HYPE`,
    `Next settlement: ${e(next)}`,
    '',
    `<i>${TG_FOOTER}</i>`,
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

  return { telegram: finish(tg.join('\n')), x, xReply: `Live terminal: ${ctx.siteUrl}`, buttons: terminalButtons(ctx) };
}

// ---------------------------------------------------------------------------
// alert (owner chat only)

export function formatAlert(p: AlertPayload): Formatted {
  const level = p.level === 'warn' ? 'warning' : p.level === 'error' ? 'error' : 'info';
  const msg = cleanLines(p.message, 1500, 20) || '(empty alert)';
  const mark = p.level === 'error' ? `${WARN} ` : '';
  return { telegram: finish(`${mark}<b>Elyscope alert (${level})</b>\n${e(msg)}`), x: null, xReply: null, buttons: null };
}

/** The buttons as one plain line per row, for console prints. */
export function buttonsToPlain(m: InlineKeyboard | null): string {
  if (!m) return '';
  return m.inline_keyboard.map((row) => `[ ${row.map((b) => `${b.text} (${b.url})`).join(' | ')} ]`).join('\n');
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
