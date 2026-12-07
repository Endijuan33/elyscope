/**
 * Real GitHub REST responses for the builder tests, captured anonymously and
 * read-only on 2026-12-06, trimmed to the fields the check reads (README
 * bodies kept whole). manifest.json maps each request path to its file,
 * status, ETag and Link header.
 *
 * Three answers are synthetic, written by hand in the GitHub response shape:
 * legit/issues.json, legit/languages.json and legit/package_json.json (the
 * deeper evidence, the repo snapshot and the LARP check). Every other path
 * of a case answers 404, as a missing resource.
 *
 *   legit       SocialsRising/proofofreal       EARLY's repo (montra_token.json): 100+ commits, 2 contributors
 *   fork        s1reyash/solana-pnl-tracker     forked 2026-12-06, identical to its parent
 *   dump        mikeandreassian/sol-algorithm   one "Initial commit" of 69 files, pushed at creation
 *   readmeonly  AlphaMyfarming/grok-agent-desk  README.md only, account made 7 minutes before the repo
 *   unrelated   hyperliquid-dex/hyperliquid-python-sdk  what KORILA (montra_token.json) links to
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));

export const GITHUB_CASES = ['legit', 'fork', 'dump', 'readmeonly', 'unrelated'] as const;
export type GithubCaseName = (typeof GITHUB_CASES)[number];

interface ManifestEntry {
  file: string;
  status: number;
  etag: string | null;
  link: string | null;
}

export interface GithubCase {
  name: GithubCaseName;
  owner: string;
  repo: string;
  responses: Record<string, ManifestEntry>;
}

export function loadGithubCase(name: GithubCaseName): GithubCase {
  const m = JSON.parse(readFileSync(join(DIR, name, 'manifest.json'), 'utf8')) as Omit<GithubCase, 'name'>;
  return { name, ...m };
}

export function readGithubFixture(name: GithubCaseName, file: string): unknown {
  return JSON.parse(readFileSync(join(DIR, name, file), 'utf8'));
}

export function montraTokenFixture(name: 'legit' | 'unrelated'): unknown {
  return readGithubFixture(name, 'montra_token.json');
}

export interface GithubMock {
  fetch: typeof fetch;
  /** Every requested path, in order. */
  calls: string[];
  /** Paths answered 304. */
  notModified: string[];
  /** Authorization headers seen (to prove the token only goes to api.github.com). */
  auth: string[];
  /** X-RateLimit-Remaining sent with each answer. */
  remaining: number;
}

/** A fetch that serves the fixtures of `cases` and fails the test on any other host. */
export function githubFetchMock(cases: readonly GithubCase[], remaining = 4999): GithubMock {
  const mock: GithubMock = { fetch: undefined as unknown as typeof fetch, calls: [], notModified: [], auth: [], remaining };
  mock.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith('https://api.github.com/')) throw new Error(`test fetch: unexpected host for ${url}`);
    const path = url.slice('https://api.github.com'.length);
    mock.calls.push(path);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers.authorization) mock.auth.push(headers.authorization);
    const rate = {
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': String(mock.remaining),
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
    };
    for (const c of cases) {
      const entry = c.responses[path];
      if (!entry) continue;
      if (entry.etag && headers['if-none-match'] === entry.etag) {
        mock.notModified.push(path);
        return new Response(null, { status: 304, headers: { etag: entry.etag, ...rate } });
      }
      const body = readFileSync(join(DIR, c.name, entry.file), 'utf8');
      const h: Record<string, string> = { 'content-type': 'application/json; charset=utf-8', ...rate };
      if (entry.etag) h.etag = entry.etag;
      if (entry.link) h.link = entry.link;
      return new Response(body, { status: entry.status, headers: h });
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json', ...rate } });
  }) as typeof fetch;
  return mock;
}
