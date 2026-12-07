/** SQD_API_KEY is a secret like the others: out of process.env after config loads, redacted from every log line. */
import { describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const key = 'FAKE_sqd_api_key_test_0123456789';
  process.env.SQD_API_KEY = key;
  return { key };
});

import { secrets } from '../../src/config.js';
import { errMsg, redact } from '../../src/log.js';
import { sqdUrl } from '../../src/copy/sqd.js';

describe('SQD_API_KEY', () => {
  it('is read once into secrets and removed from process.env', () => {
    expect(secrets.sqdApiKey).toBe(fake.key);
    expect(process.env.SQD_API_KEY).toBeUndefined();
  });

  it('never reaches a log line or an error text', () => {
    const url = sqdUrl('/datasets');
    expect(url).toContain(fake.key);
    expect(redact(`GET ${url} failed`)).toBe('GET https://portal.sqd.dev/datasets?api_key=[redacted] failed');
    expect(errMsg(new Error(`fetch ${url}: 401`))).not.toContain(fake.key);
  });
});
