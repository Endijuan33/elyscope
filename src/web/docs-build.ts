/**
 * Builds the docs (GitBook style: sidebar, article, "On this page", search,
 * previous and next) from src/web/docs-src into src/web/public/docs.
 *
 *   docs-src/nav.json     the sidebar: groups of page slugs, in order
 *   docs-src/<slug>.html  one page: a first-line comment with JSON meta
 *                         {"title", "description", "scripts"?}, then the body
 *                         (h2/h3 with ids become the "On this page" list)
 *
 * Output: docs/<slug>.html per page and docs/search.js (the search index).
 * Pure apart from reading the sources: buildDocs() returns the files, the
 * script scripts/build-docs.ts writes them, and a test checks they are current.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DocMeta {
  title: string;
  description: string;
  scripts?: string[];
}

interface Page extends DocMeta {
  slug: string;
  group: string;
  url: string;
  body: string;
  headings: Array<{ level: 2 | 3; id: string; text: string }>;
}

const REPO = 'https://github.com/elyscope/elyscope';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const stripTags = (s: string): string =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

export const docUrl = (slug: string): string => (slug === 'index' ? '/docs' : `/docs/${slug}`);

function loadPages(srcDir: string): Page[] {
  const nav = JSON.parse(readFileSync(join(srcDir, 'nav.json'), 'utf8')) as Array<{ group: string; pages: string[] }>;
  const pages: Page[] = [];
  for (const g of nav) {
    for (const slug of g.pages) {
      if (!/^[a-z0-9-]+$/.test(slug)) throw new Error(`bad docs slug: ${slug}`);
      const raw = readFileSync(join(srcDir, `${slug}.html`), 'utf8');
      const m = /^<!--\s*(\{[\s\S]*?\})\s*-->\n?/.exec(raw);
      if (!m) throw new Error(`docs page ${slug}: missing the meta comment`);
      const meta = JSON.parse(m[1]!) as DocMeta;
      let body = raw.slice(m[0].length).trim();
      const headings: Page['headings'] = [];
      body = body.replace(/<h([23]) id="([a-z0-9-]+)">([\s\S]*?)<\/h\1>/g, (_all, lvl: string, id: string, inner: string) => {
        headings.push({ level: Number(lvl) as 2 | 3, id, text: stripTags(inner) });
        return `<h${lvl} id="${id}">${inner}<a class="gb-anchor" href="#${id}" aria-label="Link to this section">#</a></h${lvl}>`;
      });
      const ids = headings.map((h) => h.id);
      if (new Set(ids).size !== ids.length) throw new Error(`docs page ${slug}: duplicate heading ids`);
      pages.push({ ...meta, slug, group: g.group, url: docUrl(slug), body, headings });
    }
  }
  return pages;
}

const ICON_MENU = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
const ICON_SEARCH = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
const ICON_LEFT = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14.5 5.5L8 12l6.5 6.5"/></svg>';
const ICON_RIGHT = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9.5 5.5L16 12l-6.5 6.5"/></svg>';

function sidebar(pages: Page[], current: Page): string {
  const groups: string[] = [];
  let i = 0;
  while (i < pages.length) {
    const g = pages[i]!.group;
    const items: string[] = [];
    while (i < pages.length && pages[i]!.group === g) {
      const p = pages[i]!;
      items.push(`<li><a href="${p.url}"${p === current ? ' aria-current="page"' : ''}>${esc(p.title)}</a></li>`);
      i++;
    }
    groups.push(`<p class="gb-group">${esc(g)}</p>\n<ul>\n${items.join('\n')}\n</ul>`);
  }
  return groups.join('\n');
}

function toc(p: Page): string {
  if (!p.headings.length) return '';
  const items = p.headings.map((h) => `<li class="l${h.level}"><a href="#${h.id}">${esc(h.text)}</a></li>`).join('\n');
  return `<aside class="gb-toc" aria-label="On this page">\n<p class="gb-toc-title">On this page</p>\n<ul>\n${items}\n</ul>\n</aside>`;
}

function pager(prev: Page | undefined, next: Page | undefined): string {
  const card = (p: Page | undefined, dir: 'prev' | 'next'): string =>
    p
      ? `<a class="gb-page ${dir}" href="${p.url}">${dir === 'prev' ? ICON_LEFT : ''}<span><small>${dir === 'prev' ? 'Previous' : 'Next'}</small>${esc(p.title)}</span>${dir === 'next' ? ICON_RIGHT : ''}</a>`
      : '<span></span>';
  return `<nav class="gb-pager" aria-label="Previous and next page">${card(prev, 'prev')}${card(next, 'next')}</nav>`;
}

function render(pages: Page[], p: Page, idx: number): string {
  const scripts = ['/docs/search.js', ...(p.scripts ?? []), '/docs.js'].map((s) => `<script src="${s}" defer></script>`).join('\n');
  const title = p.slug === 'index' ? 'Elyscope Docs' : `${p.title} | Elyscope Docs`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(p.description)}">
<meta name="theme-color" content="#050a14">
<meta name="color-scheme" content="dark">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="stylesheet" href="/app.css">
<link rel="stylesheet" href="/docs.css">
${scripts}
</head>
<body class="gb">
<a class="gb-skip" href="#content">Skip to content</a>
<header class="gb-top">
  <button class="gb-icon-btn gb-menu" id="gb-menu" type="button" aria-controls="gb-side" aria-expanded="false" aria-label="Open the docs menu">${ICON_MENU}</button>
  <a class="gb-brand" href="/docs" aria-label="Elyscope Docs home"><img src="/logo.png" alt="" width="360" height="236"><span class="gb-brand-word">Elyscope</span><span class="gb-brand-docs">Docs</span></a>
  <button class="gb-search-btn" id="gb-search-open" type="button" aria-haspopup="dialog">${ICON_SEARCH}<span>Search docs</span><kbd>/</kbd></button>
  <nav class="gb-links" aria-label="Elyscope">
    <a href="/">Home</a>
    <a href="/terminal">Terminal</a>
    <a href="/builders">Builders</a>
    <a href="/signals">Signals</a>
    <a href="https://t.me/Elyscopebot" target="_blank" rel="noopener noreferrer">Telegram</a>
    <a href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub</a>
  </nav>
</header>
<div class="gb-scrim" id="gb-scrim" hidden></div>
<div class="gb-shell">
<aside class="gb-side" id="gb-side" aria-label="Docs pages">
<nav class="gb-side-nav" aria-label="Docs">
${sidebar(pages, p)}
</nav>
<div class="gb-side-foot">
<a href="/terminal">Live terminal</a>
<a href="https://t.me/Elyscopebot" target="_blank" rel="noopener noreferrer">Telegram bot</a>
<a href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub</a>
</div>
</aside>
<main class="gb-main" id="content">
<article class="gb-article">
<p class="gb-crumb">${esc(p.group)}</p>
<h1>${esc(p.title)}</h1>
<p class="gb-lead">${esc(p.description)}</p>
<div class="gb-body">
${p.body}
</div>
${pager(pages[idx - 1], pages[idx + 1])}
<footer class="gb-foot">
<a href="${REPO}/blob/main/src/web/docs-src/${p.slug}.html" target="_blank" rel="noopener noreferrer">Edit this page on GitHub</a>
<span>Public testing. Not financial advice.</span>
</footer>
</article>
${toc(p)}
</main>
</div>
<div class="gb-search" id="gb-search" role="dialog" aria-modal="true" aria-label="Search the docs" hidden>
  <div class="gb-search-box">
    <div class="gb-search-field">${ICON_SEARCH}<input id="gb-search-input" type="search" placeholder="Search the docs" autocomplete="off" spellcheck="false" aria-controls="gb-search-results"><kbd>Esc</kbd></div>
    <ul class="gb-search-results" id="gb-search-results" role="listbox" aria-label="Results"></ul>
  </div>
</div>
</body>
</html>
`;
}

/** Every generated file, by path relative to the public folder. */
export function buildDocs(srcDir: string): Map<string, string> {
  const pages = loadPages(srcDir);
  const out = new Map<string, string>();
  pages.forEach((p, i) => out.set(`docs/${p.slug}.html`, render(pages, p, i)));
  const index = pages.map((p) => ({
    t: p.title,
    u: p.url,
    g: p.group,
    d: p.description,
    h: p.headings.map((h) => [h.id, h.text]),
    x: stripTags(p.body.replace(/<a class="gb-anchor"[^>]*>#<\/a>/g, '')).slice(0, 4000),
  }));
  out.set(
    'docs/search.js',
    `/* Generated by scripts/build-docs.ts from src/web/docs-src. Do not edit. */\n'use strict';\nwindow.ElyDocsIndex = ${JSON.stringify(index)};\n`,
  );
  return out;
}
