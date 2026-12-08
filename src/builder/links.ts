/**
 * GitHub link extraction and project matching. Pure string work: nothing
 * fetched here is ever executed or followed.
 */

export interface RepoRef {
  owner: string;
  /** null for a profile or organisation link (github.com/owner). */
  repo: string | null;
  /** Canonical https://github.com/owner[/repo]. */
  url: string;
  /** Where it was found (e.g. "api:website", "website:https://x.y/", "x_bio:@handle"). */
  source: string;
  /** The link as written (capped). */
  raw: string;
}

/** First path segments of github.com that are not users or organisations. */
const RESERVED = new Set([
  'about', 'account', 'apps', 'blog', 'codespaces', 'collections', 'contact', 'copilot', 'customer-stories', 'dashboard',
  'discussions', 'education', 'enterprise', 'events', 'explore', 'features', 'git-guides', 'github', 'home', 'issues',
  'join', 'login', 'logout', 'marketplace', 'mobile', 'new', 'notifications', 'open-source', 'organizations', 'partners',
  'premium-support', 'pricing', 'pulls', 'readme', 'resources', 'search', 'security', 'sessions', 'settings', 'signup',
  'site', 'solutions', 'sponsors', 'stars', 'team', 'topics', 'trending', 'watching', 'orgs', 'users',
]);

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** Undo the escapings a page or a JSON blob may wrap a link in. */
function unescape(text: string): string {
  return text
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\\//g, '/')
    .replace(/&#x2[fF];|&#47;|&sol;/g, '/')
    .replace(/&amp;/g, '&');
}

/** Every github.com owner/repo or owner link in `text`, deduplicated (case-insensitive), in order of appearance. */
export function extractGithubLinks(text: string, source: string): RepoRef[] {
  const out: RepoRef[] = [];
  const seen = new Set<string>();
  const re = /(?<![A-Za-z0-9.-])(?:https?:\/\/)?(?:www\.)?github\.com\/([^\s"'<>()\\]+)/gi;
  for (const m of unescape(text).matchAll(re)) {
    const parts = (m[1] ?? '').split(/[/?#]/).filter((p, i) => i < 3 && p.length > 0);
    let owner = parts[0] ?? '';
    let repo: string | null = parts[1] ?? null;
    if (owner === 'orgs' || owner === 'sponsors') {
      owner = parts[1] ?? '';
      repo = null;
    }
    owner = owner.replace(/[.,;:!]+$/, '');
    if (!OWNER_RE.test(owner) || RESERVED.has(owner.toLowerCase())) continue;
    if (repo !== null) {
      repo = repo.replace(/[.,;:!]+$/, '').replace(/\.git$/i, '').replace(/[.,;:!]+$/, '');
      if (!REPO_RE.test(repo) || repo === '.' || repo === '..') repo = null;
    }
    const key = `${owner}/${repo ?? ''}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ owner, repo, url: `https://github.com/${owner}${repo ? `/${repo}` : ''}`, source, raw: m[0].slice(0, 300) });
  }
  return out;
}

const X_RESERVED = new Set(['i', 'intent', 'home', 'search', 'hashtag', 'share', 'explore', 'settings', 'messages', 'notifications', 'compose']);

/** "https://x.com/Name/status/1" / "twitter.com/Name" / "@Name" -> "Name". */
export function twitterHandle(link: string | null | undefined): string | null {
  if (!link) return null;
  const s = link.trim();
  const at = /^@?([A-Za-z0-9_]{1,15})$/.exec(s);
  if (at) return at[1] ?? null;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    const host = u.hostname.toLowerCase().replace(/^(www\.|mobile\.)/, '');
    if (host !== 'x.com' && host !== 'twitter.com') return null;
    const first = u.pathname.split('/').filter(Boolean)[0] ?? '';
    if (!/^[A-Za-z0-9_]{1,15}$/.test(first) || X_RESERVED.has(first.toLowerCase())) return null;
    return first;
  } catch {
    return null;
  }
}

const HOSTING_SUFFIXES = [
  'netlify.app', 'vercel.app', 'github.io', 'pages.dev', 'web.app', 'firebaseapp.com', 'gitbook.io', 'carrd.co',
  'framer.website', 'framer.app', 'webflow.io', 'wixsite.com', 'onrender.com', 'herokuapp.com', 'replit.app', 'notion.site',
];

/** The label that names the project in a website host: "app.phoenix-cover.trade" -> "phoenix-cover", "x.netlify.app" -> "x". */
export function websiteLabel(website: string | null | undefined): string | null {
  if (!website) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname.toLowerCase().replace(/^www\./, '');
    const labels = host.split('.').filter(Boolean);
    if (labels.length < 2) return null;
    const suffix = HOSTING_SUFFIXES.find((s) => host === s || host.endsWith(`.${s}`));
    if (suffix) {
      const rest = host.slice(0, host.length - suffix.length - 1).split('.');
      return rest[rest.length - 1] ?? null;
    }
    return labels[labels.length - 2] ?? null;
  } catch {
    return null;
  }
}

export const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const GENERIC = new Set([
  'token', 'coin', 'protocol', 'finance', 'the', 'official', 'network', 'labs', 'project', 'app', 'dao', 'meme', 'inu',
  'swap', 'chain', 'money', 'capital', 'world', 'club', 'community', 'elysium', 'montra', 'hype', 'hyper',
  'github', 'gitbook', 'twitter', 'telegram', 'discord', 'medium', 'linktree', 'https', 'http', 'www',
]);

export interface ProjectIds {
  name: string | null;
  symbol: string | null;
  handle: string | null;
  websiteLabel: string | null;
}

/** Normalized words that identify the project: symbol, name, its distinctive words, the X handle, the website label. */
export function projectTerms(p: ProjectIds): string[] {
  const terms = new Set<string>();
  const add = (s: string | null | undefined, min: number): void => {
    if (!s) return;
    const n = norm(s);
    if (n.length >= min && !GENERIC.has(n)) terms.add(n);
  };
  add(p.symbol, 2);
  add(p.name, 3);
  for (const w of (p.name ?? '').split(/[^A-Za-z0-9]+/)) add(w, 4);
  add(p.handle, 3);
  add(p.websiteLabel, 3);
  return [...terms];
}

/** True when `term` (normalized) appears in `text`: as a whole word for short terms, anywhere in the normalized text for long ones. */
export function mentions(text: string, term: string): boolean {
  if (!text || !term) return false;
  if (term.length >= 6 && norm(text).includes(term)) return true;
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.includes(term)) return true;
  // multi-word names written apart ("phoenix cover"): compare consecutive word pairs and triples
  for (let i = 0; i < words.length; i++) {
    const two = (words[i] ?? '') + (words[i + 1] ?? '');
    const three = two + (words[i + 2] ?? '');
    if (two === term || three === term) return true;
  }
  return false;
}

/** How well a link matches the project: higher is better, 0 = no sign. */
export function matchScore(ref: RepoRef, p: ProjectIds): number {
  const repo = ref.repo ? norm(ref.repo) : '';
  const owner = norm(ref.owner);
  const sym = p.symbol ? norm(p.symbol) : '';
  const name = p.name ? norm(p.name) : '';
  let s = ref.repo ? 1 : 0;
  if (sym.length >= 2 && repo) s += repo === sym ? 4 : repo.includes(sym) ? 3 : 0;
  if (name.length >= 3 && repo) s += repo === name ? 3 : repo.includes(name) || (repo.length >= 4 && name.includes(repo)) ? 2 : 0;
  if (p.handle && owner === norm(p.handle)) s += 3;
  if (p.websiteLabel && owner === norm(p.websiteLabel)) s += 2;
  if (sym.length >= 3 && owner.includes(sym)) s += 1;
  if (name.length >= 4 && owner.includes(name)) s += 1;
  return s;
}

/** Best owner/repo link (ties keep the first seen), the other links as URLs. */
export function pickBest(refs: readonly RepoRef[], p: ProjectIds): { best: RepoRef | null; others: string[] } {
  let best: RepoRef | null = null;
  let bestScore = -1;
  for (const r of refs) {
    const s = matchScore(r, p);
    if (s > bestScore) {
      best = r;
      bestScore = s;
    }
  }
  return { best, others: refs.filter((r) => r !== best).map((r) => r.url) };
}

// ---------------------------------------------------------------------------
// contract addresses in project text (the token acknowledgement, src/builder/checks.ts)

const ADDRESS_RE = /(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

/** Every distinct 0x address in `text`, lowercase, in order of appearance (at most `cap`). */
export function extractAddresses(text: string, cap = 60): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(ADDRESS_RE)) {
    const a = m[0].toLowerCase();
    if (seen.has(a)) continue;
    seen.add(a);
    out.push(a);
    if (out.length >= cap) break;
  }
  return out;
}

/** The readable text of an HTML page: scripts, styles and tags dropped, entities for the usual signs undone. */
export function visibleText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#36;|&dollar;/gi, '$')
    .replace(/\s+/g, ' ');
}

/**
 * Addresses a text presents as THE token contract: a 0x address at most 80
 * characters after a token label ("CA", "token address", "token contract",
 * "contract address of the token" is not needed: the symbol or name followed by
 * "contract", "address" or "CA" counts too). Other contract addresses on a page
 * (a vault, a fee splitter, a router) carry no such label and are left out.
 */
export function labelledTokenAddresses(text: string, ids: { symbol: string | null; name: string | null }): string[] {
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = [ids.symbol, ids.name]
    .map((s) => (s ?? '').trim())
    .filter((s) => s.length >= 2)
    .map(esc);
  const loose = ['\\btoken\\s+(?:address|contract|CA)\\b'];
  if (names.length) loose.push(`(?:\\$|\\b)(?:${names.join('|')})\\s+(?:token\\s+)?(?:contract|address|CA)\\b`);
  const tail = '[^]{0,80}?(0x[0-9a-fA-F]{40})(?![0-9a-fA-F])';
  // "CA" only in capitals (a lowercase "ca" is a word in several languages).
  const res = [new RegExp(`\\bCA\\b${tail}`, 'g'), new RegExp(`(?:${loose.join('|')})${tail}`, 'gi')];
  const out: string[] = [];
  for (const re of res) {
    for (const m of text.matchAll(re)) {
      const a = m[1]!.toLowerCase();
      if (!out.includes(a)) out.push(a);
      if (out.length >= 10) return out;
    }
  }
  return out;
}

/** What the project's own website says about token contracts (only addresses are kept, never page text). */
export interface SiteEvidence {
  /** Host of the page that was read. */
  host: string;
  /** Every 0x address on the page (scripts included), lowercase, capped. */
  addresses: string[];
  /** Addresses the readable text presents as the token contract. */
  labelled: string[];
}

export function siteEvidence(pageUrl: string, html: string, ids: { symbol: string | null; name: string | null }): SiteEvidence {
  let host = '';
  try {
    host = new URL(pageUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    host = '';
  }
  return { host, addresses: extractAddresses(html), labelled: labelledTokenAddresses(visibleText(html), ids) };
}
