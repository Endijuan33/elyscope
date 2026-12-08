/**
 * Writes the docs pages from src/web/docs-src into src/web/public/docs.
 *
 *   pnpm build:docs          # build
 *   pnpm build:docs --check  # fail when the committed pages are out of date
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDocs } from '../src/web/docs-build.js';

const root = join(import.meta.dirname, '..');
const out = join(root, 'src', 'web', 'public');
const files = buildDocs(join(root, 'src', 'web', 'docs-src'));
const check = process.argv.includes('--check');

const docsDir = join(out, 'docs');
const stale = existsSync(docsDir) ? readdirSync(docsDir).filter((n) => !files.has(`docs/${n}`)) : [];
const changed = [...files].filter(([rel, body]) => !existsSync(join(out, rel)) || readFileSync(join(out, rel), 'utf8') !== body).map(([rel]) => rel);

if (check) {
  if (changed.length || stale.length) {
    console.error(`docs out of date: ${[...changed, ...stale.map((n) => `docs/${n} (stale)`)].join(', ')}. Run pnpm build:docs.`);
    process.exit(1);
  }
  console.log('docs up to date');
} else {
  mkdirSync(docsDir, { recursive: true });
  for (const n of stale) rmSync(join(docsDir, n));
  for (const rel of changed) writeFileSync(join(out, rel), files.get(rel)!);
  console.log(`docs: ${files.size} files, ${changed.length} written, ${stale.length} removed`);
}
