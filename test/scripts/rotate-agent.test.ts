/**
 * scripts/rotate-agent.ts: moves the AGENT key to AGENT_OLD and writes a fresh
 * AGENT key, mode 600, refusing a second rotation. Throwaway keys generated
 * here, never a real one; no message may contain a key.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RotateError, rotateEnv, rotateEnvFile } from '../../scripts/rotate-agent.js';

const OLD_KEY = generatePrivateKey();
const BUYBACK_KEY = generatePrivateKey();
const FRESH = generatePrivateKey();
const addr = (k: string): string => privateKeyToAccount(k as `0x${string}`).address;

const ENV = [
  'DRY_RUN=false',
  `AGENT_PRIVATE_KEY=${OLD_KEY}`,
  `AGENT_ADDRESS=${addr(OLD_KEY)}`,
  `BUYBACK_PRIVATE_KEY=${BUYBACK_KEY}`,
  `BUYBACK_ADDRESS=${addr(BUYBACK_KEY)}`,
  'TELEGRAM_CHAT_ID=1',
  '',
].join('\n');

const read = (text: string, k: string): string => (text.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1] ?? '').trim();

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RotateError);
    return (e as Error).message;
  }
  throw new Error('expected a refusal');
};

describe('rotateEnv (pure)', () => {
  it('moves the AGENT key and address to AGENT_OLD and writes the fresh key as AGENT; everything else stays', () => {
    const r = rotateEnv(ENV, FRESH);
    expect(r.oldAddress).toBe(addr(OLD_KEY));
    expect(r.newAddress).toBe(addr(FRESH));
    expect(read(r.text, 'AGENT_OLD_PRIVATE_KEY')).toBe(OLD_KEY);
    expect(read(r.text, 'AGENT_OLD_ADDRESS')).toBe(addr(OLD_KEY));
    expect(read(r.text, 'AGENT_PRIVATE_KEY')).toBe(FRESH);
    expect(read(r.text, 'AGENT_ADDRESS')).toBe(addr(FRESH));
    expect(read(r.text, 'BUYBACK_PRIVATE_KEY')).toBe(BUYBACK_KEY);
    expect(read(r.text, 'DRY_RUN')).toBe('false');
    expect(read(r.text, 'TELEGRAM_CHAT_ID')).toBe('1');
    // Each key appears exactly once: nothing duplicated, nothing lost.
    expect(r.text.split(OLD_KEY)).toHaveLength(2);
    expect(r.text.split(FRESH)).toHaveLength(2);
  });

  it('refuses a second rotation while AGENT_OLD holds a key or an address', () => {
    const once = rotateEnv(ENV, FRESH).text;
    expect(refusal(() => rotateEnv(once, generatePrivateKey()))).toMatch(/AGENT_OLD already holds a key/);
    expect(refusal(() => rotateEnv(`${ENV}AGENT_OLD_ADDRESS=${addr(OLD_KEY)}\n`, FRESH))).toMatch(/AGENT_OLD already holds/);
  });

  it('refuses without a valid AGENT key, with a mismatching AGENT_ADDRESS, and a fresh key equal to one in .env', () => {
    expect(refusal(() => rotateEnv('AGENT_ADDRESS=0x1111111111111111111111111111111111111111\n', FRESH))).toMatch(/no valid AGENT_PRIVATE_KEY/);
    const wrong = ENV.replace(`AGENT_ADDRESS=${addr(OLD_KEY)}`, 'AGENT_ADDRESS=0x1111111111111111111111111111111111111111');
    expect(refusal(() => rotateEnv(wrong, FRESH))).toMatch(/does not match the AGENT key/);
    expect(refusal(() => rotateEnv(ENV, BUYBACK_KEY))).toMatch(/equals a key already in .env/);
    expect(refusal(() => rotateEnv(ENV, OLD_KEY))).toMatch(/equals a key already in .env/);
  });

  it('no refusal message ever contains a key', () => {
    const msgs = [
      refusal(() => rotateEnv(rotateEnv(ENV, FRESH).text, generatePrivateKey())),
      refusal(() => rotateEnv(ENV, BUYBACK_KEY)),
      refusal(() => rotateEnv(ENV.replace(`AGENT_ADDRESS=${addr(OLD_KEY)}`, 'AGENT_ADDRESS=0x1111111111111111111111111111111111111111'), FRESH)),
    ];
    for (const m of msgs) {
      expect(m).not.toMatch(/0x[0-9a-fA-F]{64}/);
      for (const k of [OLD_KEY, BUYBACK_KEY, FRESH]) expect(m).not.toContain(k.slice(2));
    }
  });
});

describe('rotateEnvFile', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'elyscope-rotate-'));
    path = join(dir, '.env');
    writeFileSync(path, ENV, { mode: 0o644 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('rewrites .env with mode 600, returns public addresses only, leaves no temporary file', () => {
    const r = rotateEnvFile(path, FRESH);
    expect(r).toEqual({ oldAddress: addr(OLD_KEY), newAddress: addr(FRESH) });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const text = readFileSync(path, 'utf8');
    expect(read(text, 'AGENT_OLD_PRIVATE_KEY')).toBe(OLD_KEY);
    expect(read(text, 'AGENT_PRIVATE_KEY')).toBe(FRESH);
    expect(JSON.stringify(r)).not.toMatch(/0x[0-9a-fA-F]{64}/);
    expect(readdirSync(dir)).toEqual(['.env']);
    expect(readFileSync(path, 'utf8')).toBe(rotateEnv(ENV, FRESH).text);
  });

  it('a refused rotation leaves .env byte for byte as it was', () => {
    rotateEnvFile(path, FRESH);
    const before = readFileSync(path, 'utf8');
    expect(() => rotateEnvFile(path)).toThrow(/AGENT_OLD already holds/);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('refuses a missing .env', () => {
    expect(() => rotateEnvFile(join(dir, 'nope.env'))).toThrow(/does not exist/);
  });
});
