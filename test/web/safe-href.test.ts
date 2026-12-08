import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// safeHref() from the public common.js (a browser script), evaluated on its own.
const src = readFileSync(join(import.meta.dirname, '../../src/web/public/common.js'), 'utf8');
const body = /function safeHref\(u\) \{[\s\S]*?\n {2}\}/.exec(src)?.[0];
if (!body) throw new Error('safeHref not found in common.js');
const safeHref = new Function(`${body}; return safeHref;`)() as (u: unknown) => string | null;

describe('safeHref: no open redirect through a same-site path', () => {
  it('keeps https links and plain same-site paths', () => {
    expect(safeHref('https://github.com/elyscope/elyscope')).toBe('https://github.com/elyscope/elyscope');
    expect(safeHref('/docs/onchain-checks')).toBe('/docs/onchain-checks');
    expect(safeHref('/signals?status=pass#top')).toBe('/signals?status=pass#top');
    expect(safeHref('/')).toBe('/');
  });

  it('refuses paths a browser reads as another site', () => {
    for (const bad of ['//evil.example', '/\\evil.example', '/\\/evil.example', '/\tevil.example', '/\nevil.example', '/ evil.example', '/docs\\..\\x', '/a\u0000b']) {
      expect(safeHref(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('refuses every other scheme and non strings', () => {
    for (const bad of ['javascript:alert(1)', 'http://example.com', 'data:text/html,x', 'https://a b', 'https://a\\b', '', null, 42]) {
      expect(safeHref(bad), String(bad)).toBeNull();
    }
  });
});
