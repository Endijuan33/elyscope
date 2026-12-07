/**
 * Pure text helpers for everything Elyscope shows to people: Telegram, X and
 * the web JSON. No config, no secrets, no I/O.
 *
 * House rules enforced here:
 * - No em dashes or en dashes in any outgoing text (noDashes).
 * - Text that comes from outside (token names, symbols) is cleaned: no control
 *   or bidi characters, no mentions, no clickable domains, length capped.
 * - Amounts are formatted from decimal strings (never through floats), and a
 *   value that is not known prints as "unknown", never as 0.
 */
import { formatUnits } from 'viem';

export const UNKNOWN = 'unknown';

// En dash, em dash, horizontal bar, small em dash, two and three em dash.
const DASH_CLASS = '[\\u2013\\u2014\\u2015\\uFE58\\u2E3A\\u2E3B]';
// Figure dash, minus sign, small and fullwidth hyphen-minus.
const MINUS_LIKE = new RegExp('[\\u2012\\u2212\\uFE63\\uFF0D]', 'g');
const DASHES_ANY = new RegExp('[\\u2012-\\u2015\\u2212\\uFE58\\uFE63\\uFF0D\\u2E3A\\u2E3B]');
const CONTROL = new RegExp('[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cn}\\u2028\\u2029]', 'gu');
const DIGIT_RANGE = new RegExp(`(\\d)\\s*${DASH_CLASS}\\s*(?=\\d)`, 'g');
const ANY_DASH = new RegExp(`\\s*${DASH_CLASS}+\\s*`, 'g');

/** Removes em dashes and en dashes: a dash between digits becomes "-", any other one becomes ", ". */
export function noDashes(s: string): string {
  return s
    .replace(DIGIT_RANGE, '$1-')
    .replace(ANY_DASH, ', ')
    .replace(MINUS_LIKE, '-')
    .replace(/,(\s*,)+/g, ',')
    .replace(/:\s*,\s*/g, ': ')
    .replace(/^\s*,\s*/, '')
    .replace(/\s*,\s*$/, '');
}

/** True when `s` contains an em dash, an en dash or a lookalike. */
export function hasDashes(s: string): boolean {
  return DASHES_ANY.test(s);
}

/** Escapes text for Telegram's HTML parse mode (and HTML attributes). */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function truncate(s: string, max: number): string {
  const chars = [...s];
  if (chars.length <= max) return s;
  return `${chars
    .slice(0, Math.max(1, max - 3))
    .join('')
    .trimEnd()}...`;
}

/**
 * One line of plain text: no control, format, private or bidi characters,
 * single spaces, no dashes, at most `max` characters. Non-strings give "".
 */
export function cleanText(s: unknown, max = 200): string {
  if (typeof s !== 'string') return '';
  const flat = s
    .normalize('NFC')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(noDashes(flat).trim(), max);
}

/** Like cleanText, but keeps up to `maxLines` lines. */
export function cleanLines(s: unknown, max = 1500, maxLines = 20): string {
  if (typeof s !== 'string') return '';
  const lines = s
    .split(/\r?\n/)
    .map((l) => cleanText(l, max))
    .filter(Boolean)
    .slice(0, maxLines);
  return truncate(lines.join('\n'), max);
}

const DOMAIN = /\b([a-z0-9-]+)\.([a-z]{2,})\b/gi;

function defangDomains(s: string): string {
  let out = s;
  for (let i = 0; i < 6 && DOMAIN.test(out); i++) {
    DOMAIN.lastIndex = 0;
    out = out.replace(DOMAIN, '$1[.]$2');
  }
  DOMAIN.lastIndex = 0;
  return out;
}

/** Defangs anything a client could turn into a link: schemes, domains, mentions. */
export function defang(s: string): string {
  return defangDomains(s.replace(/\b[a-z][a-z0-9+.-]*:\/\//gi, '').replace(/@/g, ''));
}

/** A token name or symbol from launch metadata: cleaned, defanged, capped. Null when empty. */
export function safeName(s: unknown, max = 48): string | null {
  const v = defang(cleanText(s, max * 2)).trim();
  return v ? truncate(v, max) : null;
}

export function shortHex(h: string, head = 6, tail = 4): string {
  return h.length > head + tail + 2 ? `${h.slice(0, head)}...${h.slice(-tail)}` : h;
}

/** "Name ($SYMBOL)", "$SYMBOL", "Name" or the short address. */
export function tokenLabel(name: string | null | undefined, symbol: string | null | undefined, token: string): string {
  const n = safeName(name, 40);
  const sym = safeName(typeof symbol === 'string' ? symbol.replace(/^\$+/, '') : null, 16);
  if (n && sym && n !== sym) return `${n} ($${sym})`;
  if (sym) return `$${sym}`;
  if (n) return n;
  return shortHex(token);
}

/** "$SYMBOL" or the short address. */
export function tokenTicker(symbol: string | null | undefined, token: string): string {
  const sym = safeName(typeof symbol === 'string' ? symbol.replace(/^\$+/, '') : null, 16);
  return sym ? `$${sym}` : shortHex(token);
}

export const isAddress = (s: unknown): s is `0x${string}` => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);
export const isTxHash = (s: unknown): s is `0x${string}` => typeof s === 'string' && /^0x[0-9a-fA-F]{64}$/.test(s);

/** Only github.com repositories are ever linked, always as https://github.com/<owner>/<repo>. */
export function safeGithubUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null;
  const m = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})(?:[/?#].*)?$/i.exec(
    u.trim(),
  );
  if (!m) return null;
  const repo = m[2]!.replace(/\.git$/i, '');
  if (!repo || repo === '.' || repo === '..') return null;
  return `https://github.com/${m[1]}/${repo}`;
}

const X_RESERVED = new Set([
  'i', 'intent', 'home', 'search', 'hashtag', 'share', 'explore', 'settings', 'messages', 'notifications', 'compose', 'login', 'signup', 'tos', 'privacy',
]);
const X_HOSTS = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);

/** https://x.com/<handle> for a well-formed X handle that is not a reserved path, else null. */
export function xHandleUrl(handle: unknown): string | null {
  if (typeof handle !== 'string') return null;
  const h = handle.replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(h) || X_RESERVED.has(h.toLowerCase())) return null;
  return `https://x.com/${h}`;
}

/**
 * A project's X profile link: only a well-formed https link to x.com or
 * twitter.com naming one profile ("https://x.com/name", a query or a trailing
 * slash is fine), normalized to https://x.com/name. Anything else is null.
 */
export function safeXUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 200 || !/^https:\/\//i.test(s)) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (!X_HOSTS.has(u.hostname.toLowerCase())) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length !== 1) return null;
  return xHandleUrl(parts[0]);
}

// ---------------------------------------------------------------------------
// Numbers

/** A finite number, or a numeric string as a number; null otherwise. */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** A float as a plain decimal string, rounded to what the float actually knows. */
function plain(n: number, maxFrac: number): string {
  if (!Number.isFinite(n)) return '';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e21) return BigInt(Math.round(n)).toString();
  if (abs >= 1) return n.toFixed(maxFrac);
  return Number(n.toPrecision(3)).toFixed(18);
}

/**
 * Formats a decimal string (or number) for people: thousands separators,
 * at most `maxFrac` decimals (small values keep 3 significant digits),
 * truncated, never in exponent form. "unknown" for anything else.
 */
export function fmtDecimal(v: unknown, maxFrac = 4): string {
  if (v === null || v === undefined) return UNKNOWN;
  const s = typeof v === 'number' ? plain(v, maxFrac) : typeof v === 'string' ? v.trim() : '';
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return UNKNOWN;
  const int = m[2]!.replace(/^0+(?=\d)/, '');
  let frac = m[3] ?? '';
  if (int === '0' && frac) {
    const lead = /^0*/.exec(frac)![0].length;
    frac = frac.slice(0, Math.max(maxFrac, lead + 3));
  } else {
    frac = frac.slice(0, maxFrac);
  }
  frac = frac.replace(/0+$/, '');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const out = frac ? `${grouped}.${frac}` : grouped;
  return m[1] && /[1-9]/.test(out) ? `-${out}` : out;
}

/** Base units (wei, token units) as an exact decimal string with `decimals`, or null. */
export function unitsToDecimal(v: unknown, decimals = 18): string | null {
  try {
    if (typeof v === 'bigint') return formatUnits(v, decimals);
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return formatUnits(BigInt(v.trim()), decimals);
    if (typeof v === 'number' && Number.isSafeInteger(v)) return formatUnits(BigInt(v), decimals);
  } catch {
    return null;
  }
  return null;
}

/** Base units formatted for people, "unknown" when not known. */
export function fmtUnits(v: unknown, maxFrac = 4, decimals = 18): string {
  const d = unitsToDecimal(v, decimals);
  return d === null ? UNKNOWN : fmtDecimal(d, maxFrac);
}

/** "31.2%", "+12.5%" when signed, "unknown" when not a number. */
export function fmtPct(v: unknown, digits = 1, signed = false): string {
  const n = num(v);
  if (n === null) return UNKNOWN;
  let s = n.toFixed(digits);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return `${signed && n > 0 ? '+' : ''}${s}%`;
}

/** "$1,234.50", "$0.0123", "unknown". */
export function fmtUsd(v: unknown): string {
  const n = num(v);
  if (n === null) return UNKNOWN;
  const abs = Math.abs(n);
  let body: string;
  if (abs >= 1) {
    const [i, f] = abs.toFixed(2).split('.') as [string, string];
    body = `${i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f}`;
  } else {
    body = abs === 0 ? '0.00' : fmtDecimal(Number(abs.toPrecision(3)), 2);
  }
  return `${n < 0 && body !== '0.00' ? '-' : ''}$${body}`;
}

/** Integer with separators, "unknown" when not a number. */
export function fmtInt(v: unknown): string {
  const n = num(v);
  return n === null ? UNKNOWN : fmtDecimal(Math.round(n).toString(), 0);
}

/** "3.12x" (two decimals, trailing zeros kept short), "unknown" when not a positive number. */
export function fmtMultiple(v: unknown): string {
  const n = num(v);
  if (n === null || n < 0) return UNKNOWN;
  return `${n >= 100 ? Math.round(n).toString() : n.toFixed(2).replace(/\.?0+$/, '')}x`;
}

/** An age in seconds for people: "under 1 min", "12 min", "3 h 5 min", "2 d 4 h". "unknown" otherwise. */
export function fmtAge(sec: unknown): string {
  const n = num(sec);
  if (n === null || n < 0) return UNKNOWN;
  const s = Math.floor(n);
  if (s < 60) return 'under 1 min';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** X counts every link as this many characters, whatever its real length (t.co). */
export const X_URL_LENGTH = 23;
const X_URL = /https?:\/\/\S+/gi;

/**
 * Weighted length the way X counts it (twitter-text v3): most Latin, Greek,
 * Cyrillic and general punctuation count 1, everything else 2, and an http(s)
 * link counts X_URL_LENGTH. Our main posts carry no links; only the X reply does.
 */
export function xLength(text: string): number {
  let n = 0;
  const rest = text.normalize('NFC').replace(X_URL, () => {
    n += X_URL_LENGTH;
    return '';
  });
  for (const ch of rest) {
    const cp = ch.codePointAt(0)!;
    const light =
      cp <= 0x10ff ||
      (cp >= 0x2000 && cp <= 0x200d) ||
      (cp >= 0x2010 && cp <= 0x201f) ||
      (cp >= 0x2032 && cp <= 0x2037);
    n += light ? 1 : 2;
  }
  return n;
}

export const X_MAX = 280;

/** Removes anything link-like from text meant for an X main post. */
export function stripLinks(s: string): string {
  return defangDomains(s.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, '').replace(/\bwww\.\S+/gi, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** True when the text holds something a client would turn into a link. */
export function hasLink(s: string): boolean {
  DOMAIN.lastIndex = 0;
  const found = /\b[a-z][a-z0-9+.-]*:\/\//i.test(s) || /\bwww\./i.test(s) || DOMAIN.test(s);
  DOMAIN.lastIndex = 0;
  return found;
}
