/**
 * The repo snapshot: what a builder's repo actually contains, built from the
 * GitHub facts the builder check already read (languages, the top-level files
 * and folders, size, the README's first lines, the last 5 commits, stars,
 * forks, open issues, license, latest release, CI). Read-only: nothing is
 * cloned, nothing is run.
 *
 * Repo text (README, commit messages, file names, release tags) is UNTRUSTED
 * data written by whoever owns the repo. It is reduced here to one plain line
 * with no markup, no links and no control characters, and capped. The site
 * renders it as text nodes and the posts defang and escape it; nothing in it
 * is ever followed or treated as an instruction.
 */
import { cleanText, truncate } from '../posting/text.js';
import { publicText } from '../web/sanitize.js';
import { isBotLogin, type BuilderFacts } from './collect.js';

export interface RepoSnapshot {
  /** "owner/name". */
  repo: string;
  /** Unix seconds the facts were read. */
  at: number;
  /** Top languages by bytes, in percent (one decimal), at most 6; null when unknown. */
  languages: Array<{ name: string; pct: number }> | null;
  /** Top-level files and folders, folders first, at most 24; null when unknown. */
  top: Array<{ name: string; dir: boolean }> | null;
  /** Top-level entries left out of `top`. */
  topMore: number;
  sizeKb: number | null;
  /** The README's first lines as plain text (at most 400 characters); null when there is none. */
  readme: string | null;
  /** The newest commits (at most 5): first line of the message, date, author login. */
  commits: Array<{ message: string; date: string | null; author: string | null }>;
  /** Commits on the default branch: exact, or at least this many (100 a page). Null when unknown. */
  commitsTotal: { n: number; exact: boolean } | null;
  /** Unix seconds of the newest commit, null when unknown. */
  lastCommitAt: number | null;
  stars: number | null;
  forks: number | null;
  openIssues: number | null;
  license: string | null;
  latestRelease: { tag: string; at: string | null } | null;
  ci: { conclusion: string | null; status: string; name: string; at: string } | null;
}

export const README_PLAIN_MAX = 400;

const ts = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

/** One short label from repo text: one plain line, no secrets or links, capped. Escaped (and defanged for posts) where shown. */
function label(s: unknown, max: number): string {
  return (publicText(s, max * 2) ?? '').slice(0, max).trim();
}

/**
 * README markdown or HTML to one plain line: no tags, no images, no badges, no
 * links (link text kept, URLs dropped), no code fences or heading marks. The
 * result is still untrusted text: escape it wherever it is shown.
 */
export function readmePlain(text: string | null | undefined, max = README_PLAIN_MAX): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  let s = text.slice(0, 20_000);
  s = s
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, ' ')
    .replace(/&[a-z]+;|&#x?[0-9a-f]+;/gi, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,}|\|?[\s:|-]+\|[\s:|-]*)\s*$/gm, ' ')
    .replace(/[`*_~|]+/g, ' ');
  const plain = publicText(s, max * 3);
  if (!plain) return null;
  const out = cleanText(plain, max * 3).trim();
  return out ? truncate(out, max) : null;
}

/** Builds the snapshot from the collected facts. Pure. */
export function buildSnapshot(f: BuilderFacts, at: number): RepoSnapshot | null {
  const r = f.repo;
  if (!r) return null;

  let languages: RepoSnapshot['languages'] = null;
  if (f.languages) {
    const entries = Object.entries(f.languages).filter(([, v]) => v > 0);
    const total = entries.reduce((s, [, v]) => s + v, 0);
    languages = total
      ? entries
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([name, v]) => ({ name: label(name, 30), pct: Math.round((v / total) * 1000) / 10 }))
          .filter((l) => l.name)
      : [];
  }

  let top: RepoSnapshot['top'] = null;
  let topMore = 0;
  if (f.tree) {
    const seen = new Map<string, boolean>();
    for (const e of f.tree.entries) {
      const first = e.path.split('/')[0] ?? '';
      if (!first) continue;
      const dir = e.path.includes('/') || e.type === 'tree';
      seen.set(first, (seen.get(first) ?? false) || dir);
    }
    const all = [...seen.entries()]
      .map(([name, dir]) => ({ name: label(name, 60), dir }))
      .filter((x) => x.name)
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    top = all.slice(0, 24);
    topMore = Math.max(0, all.length - top.length);
  }

  const items = f.commits?.items ?? [];
  const commits = items.slice(0, 5).map((c) => ({
    message: label(c.message.split('\n')[0] ?? '', 90),
    date: c.committerDate ?? c.authorDate,
    author: c.authorLogin && /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(c.authorLogin) ? c.authorLogin : null,
  }));
  const human = items.filter((c) => !isBotLogin(c.authorLogin, c.authorType));
  const commitsTotal = f.commits
    ? f.commits.lastPage === null
      ? { n: items.length, exact: true }
      : { n: (f.commits.lastPage - 1) * 100 + 1, exact: false }
    : null;
  const times = (human.length ? human : items).map((c) => ts(c.committerDate) ?? ts(c.authorDate)).filter((t): t is number => t !== null);

  const rel = (f.releases ?? []).find((x) => !x.draft) ?? null;
  const ci = f.ci?.latest ?? null;
  return {
    repo: label(r.fullName, 140),
    at,
    languages,
    top,
    topMore,
    sizeKb: Number.isFinite(r.sizeKb) ? r.sizeKb : null,
    readme: f.readme ? readmePlain(f.readme.text) : null,
    commits,
    commitsTotal,
    lastCommitAt: times.length ? Math.max(...times) : null,
    stars: r.stars,
    forks: r.forks,
    openIssues: typeof r.openIssues === 'number' ? r.openIssues : null,
    license: r.license && r.license !== 'NOASSERTION' ? label(r.license, 40) : null,
    latestRelease: rel ? { tag: label(rel.tag, 40), at: rel.publishedAt } : null,
    ci: ci ? { conclusion: ci.conclusion, status: ci.status, name: label(ci.name, 60), at: ci.createdAt } : null,
  };
}

/** "2 d", "5 h", "3 mo": a compact age for the post lines. */
function ago(sec: number): string {
  const s = Math.max(0, sec);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 2 * 86_400) return `${Math.round(s / 3600)} h`;
  if (s < 60 * 86_400) return `${Math.round(s / 86_400)} d`;
  if (s < 730 * 86_400) return `${Math.round(s / (30 * 86_400))} mo`;
  return `${Math.round(s / (365 * 86_400))} y`;
}

/** The CI result in two words. */
export function ciWord(ci: RepoSnapshot['ci']): string | null {
  if (!ci) return null;
  if (ci.conclusion === 'success') return 'CI passing';
  if (ci.conclusion === 'failure' || ci.conclusion === 'timed_out' || ci.conclusion === 'startup_failure') return 'CI failing';
  if (ci.status && ci.status !== 'completed') return 'CI running';
  return ci.conclusion ? `CI ${label(ci.conclusion, 20).replace(/_/g, ' ')}` : null;
}

/**
 * Two or three short plain lines for the signal and call posts, e.g.
 *   Repo: TypeScript 78%, Solidity 20% | 142 commits, last 2 d ago
 *   README: A launch scanner for Elysium ...
 *   CI passing | MIT | 3 stars, 1 fork
 * Plain text: the caller escapes it (Telegram HTML) like any stored text.
 */
export function repoLines(s: RepoSnapshot | null | undefined, nowSec: number): string[] {
  if (!s) return [];
  const head: string[] = [];
  if (s.languages && s.languages.length) {
    head.push(
      s.languages
        .slice(0, 3)
        .map((l) => `${l.name} ${l.pct >= 10 ? Math.round(l.pct) : l.pct}%`)
        .join(', '),
    );
  }
  const commitBits: string[] = [];
  if (s.commitsTotal) commitBits.push(`${s.commitsTotal.n}${s.commitsTotal.exact ? '' : '+'} commit${s.commitsTotal.n === 1 && s.commitsTotal.exact ? '' : 's'}`);
  if (s.lastCommitAt !== null) commitBits.push(`last ${ago(nowSec - s.lastCommitAt)} ago`);
  if (commitBits.length) head.push(commitBits.join(', '));
  const out: string[] = [];
  if (head.length) out.push(`Repo: ${head.join(' | ')}`);
  if (s.readme) out.push(`README: ${truncate(s.readme, 140)}`);
  const tail: string[] = [];
  const ci = ciWord(s.ci);
  if (ci) tail.push(ci);
  if (s.license) tail.push(s.license);
  if (s.latestRelease) tail.push(`release ${s.latestRelease.tag}`);
  if (s.stars !== null && s.forks !== null) tail.push(`${s.stars} star${s.stars === 1 ? '' : 's'}, ${s.forks} fork${s.forks === 1 ? '' : 's'}`);
  if (tail.length && out.length < 3) out.push(tail.join(' | '));
  return out.slice(0, 3).map((l) => cleanText(l, 200));
}

/** A stored snapshot back from JSON, or null when it is not one. */
export function parseSnapshot(v: unknown): RepoSnapshot | null {
  let o: unknown = v;
  if (typeof v === 'string') {
    try {
      o = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!o || typeof o !== 'object') return null;
  const s = o as Partial<RepoSnapshot>;
  if (typeof s.repo !== 'string' || typeof s.at !== 'number' || !Array.isArray(s.commits)) return null;
  return s as RepoSnapshot;
}
