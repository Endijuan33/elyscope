import { describe, expect, it } from 'vitest';
import { githubRepos } from '../../src/montra/github.js';

describe('githubRepos', () => {
  it('finds owner/repo links in any string, at any depth, once each, in order', () => {
    const found = githubRepos(
      'Code at https://github.com/Foo/bar-protocol. Docs: github.com/foo/bar-protocol/tree/main/docs',
      { website: 'https://www.github.com/Org-1/next.js.git', nested: [{ x: 'see (github.com/a1/b_2)' }] },
    );
    expect(found).toEqual([
      'https://github.com/Foo/bar-protocol',
      'https://github.com/Org-1/next.js',
      'https://github.com/a1/b_2',
    ]);
  });

  it('leaves out profiles, site pages, gists, pages sites and raw content', () => {
    expect(
      githubRepos(
        'https://github.com/someone',
        'https://github.com/orgs/acme/people',
        'https://github.com/features/actions',
        'https://gist.github.com/someone/abc123',
        'https://acme.github.io/site',
        'https://raw.githubusercontent.com/acme/repo/main/x.json',
        'https://api.github.com/repos/acme/repo',
        'https://notgithub.com/acme/repo',
      ),
    ).toEqual([]);
  });

  it('strips .git and trailing dots, keeps query and anchors out', () => {
    expect(githubRepos('github.com/acme/repo.git.', 'https://github.com/acme/other?tab=readme#top')).toEqual([
      'https://github.com/acme/repo',
      'https://github.com/acme/other',
    ]);
  });

  it('ignores non-strings and empty input', () => {
    expect(githubRepos(null, undefined, 42, {}, [], '')).toEqual([]);
  });
});
