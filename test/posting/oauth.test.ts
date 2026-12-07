import { describe, expect, it } from 'vitest';
import { oauthHeader, oauthSignature, percentEncode } from '../../src/posting/x.js';

describe('OAuth 1.0a (HMAC-SHA1)', () => {
  it('percent-encodes per RFC 3986', () => {
    expect(percentEncode("Ladies + Gentlemen!*'()")).toBe('Ladies%20%2B%20Gentlemen%21%2A%27%28%29');
    expect(percentEncode('a-b_c.d~e')).toBe('a-b_c.d~e');
  });

  it('matches the published example signature', () => {
    // The worked example from X's "Creating a signature" documentation.
    const sig = oauthSignature(
      'POST',
      'https://api.twitter.com/1.1/statuses/update.json',
      {
        status: 'Hello Ladies + Gentlemen, a signed OAuth request!',
        include_entities: 'true',
        oauth_consumer_key: 'xvz1evFS4wEEPTGEFPHBog',
        oauth_nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
        oauth_signature_method: 'HMAC-SHA1',
        oauth_timestamp: '1318622958',
        oauth_token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
        oauth_version: '1.0',
      },
      'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
      'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
    );
    expect(sig).toBe('hCtSmYh+iHYCEqBWrE7C7hYmtUk=');
  });

  it('builds the Authorization header without the secrets', () => {
    const header = oauthHeader(
      'POST',
      'https://api.x.com/2/tweets',
      { apiKey: 'ck', apiSecret: 'cs-secret', accessToken: 'at', accessSecret: 'as-secret' },
      { nonce: 'n1', timestamp: 1700000000 },
    );
    expect(header).toMatch(/^OAuth oauth_consumer_key="ck", oauth_nonce="n1", oauth_signature="[^"]+", oauth_signature_method="HMAC-SHA1", oauth_timestamp="1700000000", oauth_token="at", oauth_version="1.0"$/);
    expect(header).not.toContain('cs-secret');
    expect(header).not.toContain('as-secret');
  });
});
