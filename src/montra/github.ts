/**
 * Pure GitHub repo link extraction for launch metadata (phase 1b reads the
 * result). Finds every github.com/<owner>/<repo> link in any string, at any
 * depth, of the values given, and returns each repo once as
 * https://github.com/<owner>/<repo>, in the order first seen.
 *
 * Only github.com (and www.github.com) count: gist.github.com, api.github.com,
 * *.github.io and raw.githubusercontent.com are not repo links. A bare
 * github.com/<owner> is a profile, not a repo, and is left out. Nothing found
 * is ever fetched or executed here.
 */

// owner: 1-39 chars, letters, digits and single inner hyphens; repo: letters, digits, '.', '_', '-'.
const GITHUB_REPO_RE =
  /(?:^|[^A-Za-z0-9.@-])(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/([A-Za-z0-9._-]{1,100})/gi;

/** First path segments of github.com that are site pages, not accounts. */
const NOT_OWNERS = new Set(
  [
    'about', 'account', 'apps', 'blog', 'codespaces', 'collections', 'contact', 'customer-stories',
    'dashboard', 'enterprise', 'events', 'explore', 'features', 'git-guides', 'issues', 'join',
    'login', 'logout', 'marketplace', 'new', 'notifications', 'organizations', 'orgs', 'pricing',
    'pulls', 'readme', 'resources', 'search', 'security', 'settings', 'signup', 'site', 'solutions',
    'sponsors', 'team', 'topics', 'trending', 'users',
  ].map((s) => s.toLowerCase()),
);

const MAX_DEPTH = 6;
const MAX_STRING = 20_000;
const MAX_STRINGS = 500;

function collectStrings(value: unknown, out: string[], depth: number): void {
  if (out.length >= MAX_STRINGS || depth > MAX_DEPTH || value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push(value.length > MAX_STRING ? value.slice(0, MAX_STRING) : value);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out, depth + 1);
  }
}

function cleanRepo(repo: string): string | null {
  let r = repo.replace(/\.git$/i, '').replace(/[.]+$/, '');
  r = r.replace(/\.git$/i, '');
  if (!r || r === '.' || r === '..') return null;
  return r;
}

/** Every github.com/<owner>/<repo> link found in `values` (strings, arrays, objects, any depth). */
export function githubRepos(...values: unknown[]): string[] {
  const strings: string[] = [];
  for (const v of values) collectStrings(v, strings, 0);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of strings) {
    for (const m of s.matchAll(GITHUB_REPO_RE)) {
      const owner = m[1];
      const repo = m[2] ? cleanRepo(m[2]) : null;
      if (!owner || !repo || NOT_OWNERS.has(owner.toLowerCase())) continue;
      const key = `${owner}/${repo}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(`https://github.com/${owner}/${repo}`);
    }
  }
  return out;
}
