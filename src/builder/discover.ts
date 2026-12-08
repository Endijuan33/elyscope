/**
 * Finds the project's GitHub repo, in this order, logging every source:
 *   1. the Montra API: links.github and every link field (website, description, extra, socials)
 *   2. the project's own website: public page only, github.com links only (src/builder/safeFetch.ts)
 *   3. the X bio, only if the profile is readable without login (otherwise "x bio not readable")
 * The first source that yields an owner/repo link wins; the best match to the
 * token's name and symbol is picked and the other links are kept. A bare
 * profile link (github.com/owner) is kept as a fallback for the API to resolve.
 */
import { config } from '../config.js';
import type { ApiLinks } from '../montra/api.js';
import { extractGithubLinks, pickBest, twitterHandle, websiteLabel, type ProjectIds, type RepoRef } from './links.js';
import { fetchPublicText, type PageResult } from './safeFetch.js';

export interface DiscoveryInput {
  name: string | null;
  symbol: string | null;
  links: ApiLinks | null;
}

export interface Discovery {
  /** The picked owner/repo link. */
  chosen: RepoRef | null;
  /** Best profile-only link when no owner/repo link was found. */
  owner: RepoRef | null;
  /** Every other GitHub link seen, as URLs. */
  others: string[];
  /** Where `chosen` (or `owner`) came from. */
  source: string | null;
  /** What was tried, in order. */
  log: string[];
  /** The website could not be read for a reason worth a retry (network, timeout). */
  websiteTransient: boolean;
  ids: ProjectIds;
  /** The project's website as it was read here (for the token acknowledgement); null when it was not read. Never stored. */
  sitePage?: { url: string; text: string } | null;
}

export type PageFetcher = (url: string) => Promise<PageResult>;

const NOT_WEBSITES = /^(?:www\.)?(?:github\.com|x\.com|twitter\.com|t\.me|telegram\.me|discord\.gg|discord\.com)$/i;

function metaContent(html: string, names: RegExp): string | null {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (!names.test(tag)) continue;
    const c = /content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(tag);
    const v = (c?.[1] ?? c?.[2] ?? '').trim();
    if (v) return v;
  }
  return null;
}

/** og:description / description meta of a page. */
export function metaDescription(html: string): string | null {
  return metaContent(html, /(?:name|property)\s*=\s*["'](?:og:|twitter:)?description["']/i);
}

/**
 * The bio of X profile `handle`, as x.com serves it without login (in its meta
 * tags), or null when the page is not that profile's (login wall, generic page).
 */
export function xProfileBio(html: string, handle: string): string | null {
  const h = handle.toLowerCase();
  const title = metaContent(html, /property\s*=\s*["']og:title["']/i)?.toLowerCase() ?? '';
  const url = metaContent(html, /property\s*=\s*["']og:url["']/i)?.toLowerCase() ?? '';
  const isProfile = title.includes(`(@${h})`) || /^https:\/\/(?:x|twitter)\.com\/([^/?#]+)/.exec(url)?.[1] === h;
  return isProfile ? metaDescription(html) : null;
}

function apiRefs(links: ApiLinks | null): RepoRef[] {
  if (!links) return [];
  const refs: RepoRef[] = [];
  const seen = new Set<string>();
  const add = (text: string | null | undefined, field: string): void => {
    if (!text) return;
    for (const r of extractGithubLinks(text, `api:${field}`)) {
      const key = `${r.owner}/${r.repo ?? ''}`.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(r);
      }
    }
  };
  // The named fields first, so the source says where the link sat; then the
  // API layer's catch-all list (links found anywhere in the launch metadata).
  add(links.website, 'website');
  add(links.description, 'description');
  add(links.extra, 'extra');
  add(links.twitter, 'twitter');
  add(links.telegram, 'telegram');
  add(links.discord, 'discord');
  for (const g of links.github ?? []) add(g, 'metadata');
  return refs;
}

/** The project's own website, or null for none / a GitHub or social link in the website field. */
export function projectWebsite(website: string | null | undefined): URL | null {
  const site = website?.trim();
  if (!site) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`);
    return NOT_WEBSITES.test(u.hostname) ? null : u;
  } catch {
    return null;
  }
}

export async function discoverRepo(i: DiscoveryInput, fetchPage: PageFetcher = fetchPublicText): Promise<Discovery> {
  const links = i.links;
  const siteUrl = projectWebsite(links?.website);
  const ids: ProjectIds = {
    name: i.name,
    symbol: i.symbol,
    handle: twitterHandle(links?.twitter),
    websiteLabel: siteUrl ? websiteLabel(siteUrl.toString()) : null,
  };
  const log: string[] = [];
  const all: RepoRef[] = [];
  let websiteTransient = false;
  let sitePage: { url: string; text: string } | null = null;

  const decide = (found: RepoRef[]): Discovery | null => {
    const repos = found.filter((r) => r.repo);
    if (!repos.length) return null;
    const { best } = pickBest(repos, ids);
    return {
      chosen: best,
      owner: null,
      others: all.filter((r) => r !== best).map((r) => r.url),
      source: best?.source ?? null,
      log,
      websiteTransient,
      ids,
      sitePage,
    };
  };

  // 1. Montra API fields
  const fromApi = apiRefs(links);
  all.push(...fromApi);
  log.push(fromApi.length ? `api: ${fromApi.length} github link(s)` : 'api: no github link');
  const a = decide(fromApi);
  if (a) return a;

  // 2. the project's website
  if (!links?.website?.trim()) {
    log.push('website: none');
  } else if (!siteUrl) {
    log.push('website: not a project website');
  } else {
    const page = await fetchPage(siteUrl.toString());
    if (page.ok) {
      sitePage = { url: page.url, text: page.text };
      const found = extractGithubLinks(page.text, `website:${page.url}`).filter(
        (r) => !all.some((x) => x.url.toLowerCase() === r.url.toLowerCase()),
      );
      all.push(...found);
      log.push(`website: ${found.length} github link(s)${page.truncated ? ' (first 1 MB read)' : ''}`);
      const w = decide(found);
      if (w) return w;
    } else {
      websiteTransient = page.transient;
      log.push(`website not readable: ${page.reason}`);
    }
  }

  // 3. the X bio, public profile only, and only when the owner opted in (X_BIO_LOOKUP):
  //    reading x.com pages without the API is against X's terms of service.
  if (!config.xBioLookup) {
    log.push('x bio: lookup off (X_BIO_LOOKUP)');
  } else if (!ids.handle) {
    log.push('x bio: no handle');
  } else {
    const page = await fetchPage(`https://x.com/${ids.handle}`);
    const bio = page.ok ? xProfileBio(page.text, ids.handle) : null;
    if (!bio) {
      log.push('x bio not readable');
    } else {
      const found = extractGithubLinks(bio, `x_bio:@${ids.handle}`);
      all.push(...found);
      log.push(`x bio: ${found.length} github link(s)`);
      const x = decide(found);
      if (x) return x;
    }
  }

  // Only profile links (or nothing)
  const owners = all.filter((r) => !r.repo);
  const { best } = pickBest(owners, ids);
  return {
    chosen: null,
    owner: best,
    others: all.filter((r) => r !== best).map((r) => r.url),
    source: best?.source ?? null,
    log,
    websiteTransient,
    ids,
    sitePage,
  };
}
