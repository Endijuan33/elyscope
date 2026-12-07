/**
 * The Telegram message of a Hyperliquid signal, built only from a stored
 * hl_signals row. Pure. Clearly labelled with its chain and "Signal only, the
 * agent does not trade this". URL buttons like a Montra signal: DexScreener,
 * GitHub, the project's X and the live terminal. No em dashes or en dashes,
 * no hype words, an unknown number is left out.
 */
import { BUTTON, TG_FOOTER, terminalUrl, type FormatContext, type Formatted } from '../posting/format.js';
import { cleanKeyboard, type InlineButton } from '../posting/telegram.js';
import { cleanText, defang, escapeHtml, fmtAge, fmtInt, fmtPct, fmtUsd, noDashes, safeGithubUrl, safeXUrl, tokenLabel, truncate } from '../posting/text.js';
import { HL_CHAIN_LABEL } from './rules.js';
import { hlDexscreenerUrl } from './links.js';
import { parseJson, type HlRow } from './store.js';
import type { HlLinks, HlMarket } from './types.js';

export const HL_SIGNAL_ONLY = 'Signal only, the agent does not trade this.';
const MARK = String.fromCodePoint(0x1f4e1);
const BULLET = String.fromCodePoint(0x2022);
export { hlDexscreenerUrl, hlPostRef } from './links.js';

const e = escapeHtml;
const t = (s: string): string => e(defang(s));

export function formatHlSignal(row: HlRow, ctx: FormatContext, nowSec: number): Formatted {
  const market = parseJson<HlMarket>(row.market_json);
  const links = parseJson<HlLinks>(row.links_json);
  const reasons = (parseJson<string[]>(row.reasons) ?? []).filter((r) => typeof r === 'string').slice(0, 5);
  const builderReasons = (parseJson<string[]>(row.builder_reasons) ?? []).filter((r) => typeof r === 'string').slice(0, 2);
  const label = tokenLabel(row.name, row.symbol, row.address);
  const github = safeGithubUrl(row.github_url);
  const xUrl = safeXUrl(links?.twitter);
  const dex = hlDexscreenerUrl(row.chain, row.address, market);
  const verdict = row.builder_verdict ?? 'pending';
  const builderScore = row.builder_score === null ? '' : `, score ${row.builder_score}/100`;
  const age = row.created_at === null ? null : nowSec - row.created_at;

  const numbers = [
    market?.marketCapUsd != null ? `Market cap at scan: ${e(fmtUsd(market.marketCapUsd))}` : null,
    market?.liquidityUsd != null ? `Liquidity ${e(fmtUsd(market.liquidityUsd))}` : null,
    market?.bidDepthUsd != null ? `Bids within 2%: ${e(fmtUsd(market.bidDepthUsd))}` : null,
    market?.volume24hUsd != null ? `Volume 24h ${e(fmtUsd(market.volume24hUsd))}` : null,
    age !== null && age >= 0 ? `Launch age: ${e(fmtAge(age))}` : null,
  ];
  const holders = parseJson<{ info?: { holders?: number | null; top10Pct?: number | null } }>(row.raw_json)?.info;
  const holderLine = [holders?.holders != null ? `Holders ${fmtInt(holders.holders)}` : null, holders?.top10Pct != null ? `Top 10 ${fmtPct(holders.top10Pct)}` : null]
    .filter(Boolean)
    .join(' | ');

  const blocks: string[][] = [
    [`${MARK} <b>Signal: ${e(label)}</b>`, `<b>${e(HL_CHAIN_LABEL[row.chain])}</b>`, `<code>${e(row.address)}</code>`],
    [...numbers, holderLine ? e(holderLine) : null].filter((l): l is string => !!l),
    [`<b>Checks: ${e(row.status)}, score ${row.score ?? 'unknown'}/100</b>`, ...reasons.map((r) => `${BULLET} ${t(r)}`)],
    [
      `<b>Builder: ${e(verdict === 'red_flag' ? 'red flag' : verdict)}${e(builderScore)}</b>`,
      ...builderReasons.map((r) => `${BULLET} ${t(cleanText(r, 160))}`),
      github ? `Repo: <code>${e(github.replace(/^https:\/\/github\.com\//, ''))}</code>` : null,
    ].filter((l): l is string => !!l),
    [`<i>${HL_SIGNAL_ONLY}</i>`],
    [`<i>${TG_FOOTER}</i>`],
  ];
  const telegram = truncate(noDashes(blocks.filter((b) => b.length).map((b) => b.join('\n')).join('\n\n')), 4000);

  const btn = (text: string, url: string | null): InlineButton | null => (url ? { text, url } : null);
  const rows = [
    [btn(BUTTON.dexscreener, dex)],
    [btn(BUTTON.github, github), btn(BUTTON.x, xUrl)],
    [btn(BUTTON.terminal, terminalUrl(ctx))],
  ].map((r) => r.filter((b): b is InlineButton => b !== null));
  return { telegram, x: null, xReply: null, buttons: cleanKeyboard({ inline_keyboard: rows }) };
}
