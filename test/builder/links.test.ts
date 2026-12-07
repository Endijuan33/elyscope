import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { metaDescription, projectWebsite, xProfileBio } from '../../src/builder/discover.js';
import { extractGithubLinks, matchScore, mentions, pickBest, projectTerms, twitterHandle, websiteLabel } from '../../src/builder/links.js';
import { checkUrl, fetchPublicText, isPublicAddress, readCapped } from '../../src/builder/safeFetch.js';
import { montraTokenFixture } from '../fixtures/github/load.js';

describe('extractGithubLinks', () => {
  it('reads the repo out of a file link with a query (KORILA website field, real)', () => {
    const korila = montraTokenFixture('unrelated') as { metadata: { website: string } };
    const refs = extractGithubLinks(korila.metadata.website, 'api:website');
    expect(refs).toEqual([
      expect.objectContaining({ owner: 'hyperliquid-dex', repo: 'hyperliquid-python-sdk', url: 'https://github.com/hyperliquid-dex/hyperliquid-python-sdk', source: 'api:website' }),
    ]);
  });

  it('handles escaped JSON, entities, .git, trailing punctuation and dedupes case-insensitively', () => {
    const text = [
      '{"repo":"https:\\/\\/github.com\\/SocialsRising\\/proofofreal"}',
      'see github.com/socialsrising/ProofOfReal.git.',
      '<a href="https:&#x2F;&#x2F;github.com&#x2F;foo&#x2F;bar">',
      'org: https://github.com/orgs/acme/people',
    ].join('\n');
    expect(extractGithubLinks(text, 's').map((r) => r.url)).toEqual([
      'https://github.com/SocialsRising/proofofreal',
      'https://github.com/foo/bar',
      'https://github.com/acme',
    ]);
  });

  it('ignores GitHub pages that are not owners and lookalike domains', () => {
    const text = 'https://github.com/features https://github.com/login?x=1 https://notgithub.com/a/b https://api.github.com/repos/a/b gist.github.com/x';
    expect(extractGithubLinks(text, 's')).toEqual([]);
  });

  it('keeps a profile link as owner-only', () => {
    expect(extractGithubLinks('https://github.com/SocialsRising?tab=repositories', 's')).toEqual([
      expect.objectContaining({ owner: 'SocialsRising', repo: null, url: 'https://github.com/SocialsRising' }),
    ]);
  });
});

describe('project identity', () => {
  it('reads the X handle from profile and status links', () => {
    expect(twitterHandle('https://x.com/DemonicLoki/status/2118762848470143051?a=1')).toBe('DemonicLoki');
    expect(twitterHandle('https://twitter.com/socialsrising')).toBe('socialsrising');
    expect(twitterHandle('@phoenixcover_')).toBe('phoenixcover_');
    expect(twitterHandle('https://x.com/i/communities/123')).toBeNull();
    expect(twitterHandle('https://t.me/foo')).toBeNull();
    expect(twitterHandle(null)).toBeNull();
  });

  it('reads the project label from a website host', () => {
    expect(websiteLabel('https://phoenix-cover.trade/')).toBe('phoenix-cover');
    expect(websiteLabel('https://fallyscore.netlify.app/')).toBe('fallyscore');
    expect(websiteLabel('https://www.mant3l.xyz/')).toBe('mant3l');
    expect(websiteLabel('https://app.lensfinance.app')).toBe('lensfinance');
  });

  it('a GitHub or social link in the website field is not a project website', () => {
    expect(projectWebsite('https://github.com/SocialsRising/proofofreal')).toBeNull();
    expect(projectWebsite('https://x.com/ericonomic')).toBeNull();
    expect(projectWebsite('phoenix-cover.trade')?.hostname).toBe('phoenix-cover.trade');
  });

  it('builds match terms without generic words', () => {
    expect(projectTerms({ name: 'Phoenix Cover', symbol: 'PHNX', handle: 'phoenixcover_', websiteLabel: 'phoenix-cover' })).toEqual([
      'phnx',
      'phoenixcover',
      'phoenix',
      'cover',
    ]);
    expect(projectTerms({ name: 'Elysium Token', symbol: 'q', handle: null, websiteLabel: null })).toEqual(['elysiumtoken']);
  });

  it('matches whole words for short terms and joined words for long ones', () => {
    expect(mentions('Built by the PHNX team', 'phnx')).toBe(true);
    expect(mentions('alphnxyz', 'phnx')).toBe(false);
    expect(mentions('Phoenix Cover protocol', 'phoenixcover')).toBe(true);
    expect(mentions('the yearly report', 'early')).toBe(false);
  });

  it('picks the link that best matches the name and symbol, keeps the others', () => {
    const refs = extractGithubLinks('https://github.com/someone/utils https://github.com/acme/phnx-contracts https://github.com/acme', 's');
    const ids = { name: 'Phoenix', symbol: 'PHNX', handle: null, websiteLabel: null };
    expect(matchScore(refs[1]!, ids)).toBeGreaterThan(matchScore(refs[0]!, ids));
    const { best, others } = pickBest(refs, ids);
    expect(best?.url).toBe('https://github.com/acme/phnx-contracts');
    expect(others).toEqual(['https://github.com/someone/utils', 'https://github.com/acme']);
  });

  it('reads a bio only from a meta description', () => {
    expect(metaDescription('<html><head><meta property="og:description" content="Builder. github.com/a/b"></head></html>')).toBe('Builder. github.com/a/b');
    expect(metaDescription("<meta content='bio here' name='description'>")).toBe('bio here');
    expect(metaDescription('<html><body><div id="react-root"></div><script>x</script></body></html>')).toBeNull();
  });

  it('takes an X bio only from that profile\'s own page (as x.com serves it without login)', () => {
    // shape of x.com/socialsrising as served on 2026-12-06
    const page =
      '<meta property="og:url" content="https://x.com/socialsrising"/><meta property="og:title" content="Socials Rising (@socialsrising) on X"/>' +
      '<meta name="description" content="-Come Be $EARLY on Elysium: github.com/SocialsRising/proofofreal"/>';
    expect(xProfileBio(page, 'SocialsRising')).toBe('-Come Be $EARLY on Elysium: github.com/SocialsRising/proofofreal');
    expect(xProfileBio(page, 'someoneelse')).toBeNull();
    expect(xProfileBio('<meta name="description" content="Log in to X to see more"/>', 'socialsrising')).toBeNull();
  });
});

describe('safe website fetch: never private networks, never executes', () => {
  it('classifies addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '2001:db8::1', 'ff02::1']) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '104.16.132.229', '::ffff:8.8.8.8', '2606:4700:4700::1111', '2a00:1450:4001:82a::200e']) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
    expect(isPublicAddress('not-an-ip')).toBe(false);
  });

  it('refuses unsafe URLs before any network use', () => {
    const refused = [
      'file:///etc/passwd',
      'ftp://example.com/x',
      'javascript:alert(1)',
      'http://localhost/',
      'http://127.0.0.1/',
      'http://[::1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
      'https://user:pass@example.com/',
      'http://example.com:8080/',
      'http://intranet/',
      'http://printer.local/',
    ];
    for (const u of refused) expect(checkUrl(u).ok, u).toBe(false);
    expect(checkUrl('https://phoenix-cover.trade/').ok).toBe(true);
    expect(checkUrl('http://example.com:443/').ok).toBe(true);
  });

  it('fetchPublicText answers a refusal for a private target without connecting', async () => {
    await expect(fetchPublicText('http://127.0.0.1:3044/state.json')).resolves.toMatchObject({ ok: false, transient: false });
    await expect(fetchPublicText('http://169.254.169.254/')).resolves.toMatchObject({ ok: false, reason: 'private or reserved address refused' });
  });

  it('reads at most 1 MB of a body', async () => {
    const chunk = Buffer.alloc(256 * 1024, 'a');
    const body = Readable.from([chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk]);
    const { text, truncated } = await readCapped(body, 1_048_576);
    expect(truncated).toBe(true);
    expect(text.length).toBe(1_048_576);
    const small = await readCapped(Readable.from([Buffer.from('<a href="https://github.com/a/b">')]), 1_048_576);
    expect(small).toEqual({ text: '<a href="https://github.com/a/b">', truncated: false });
  });
});
