/**
 * Rotates the AGENT wallet ON the server (owner decision 2026-12-07: a fresh
 * agent wallet, the old one is liquidated by hand with scripts/liquidate-old.ts).
 *
 * - Moves AGENT_PRIVATE_KEY / AGENT_ADDRESS to AGENT_OLD_PRIVATE_KEY /
 *   AGENT_OLD_ADDRESS and writes a freshly generated AGENT key into .env.
 * - Refuses if AGENT_OLD already holds a key or an address (one rotation at a
 *   time: liquidate the old wallet and remove its lines by hand first), if there
 *   is no valid AGENT key, or if AGENT_ADDRESS does not match the AGENT key.
 * - Writes .env with mode 600 through a temporary file in the same folder and a
 *   rename, so a crash never leaves half a file. Never prints, logs or transmits
 *   a key: public addresses only. Holds no key in any service and signs nothing.
 *
 * Stop the agent and jobs first, restart every service afterwards.
 * Run on the server:  pnpm rotate-agent
 */
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const KEY_RE = /^0x[0-9a-fA-F]{64}$/;

function findRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`project root not found above ${start}`);
}

function readVar(text: string, key: string): string {
  const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
  return (m?.[1] ?? '').trim();
}

function upsertVar(text: string, key: string, value: string): string {
  const re = new RegExp(`^${key}=.*$`, 'm');
  const line = `${key}=${value}`;
  return re.test(text) ? text.replace(re, () => line) : `${text.replace(/\s*$/, '')}\n${line}\n`;
}

export class RotateError extends Error {}

export interface Rotation {
  text: string;
  oldAddress: string;
  newAddress: string;
}

/** Pure: the .env text after the rotation. Throws RotateError (no key in the message) when it must refuse. */
export function rotateEnv(text: string, freshKey: string): Rotation {
  if (readVar(text, 'AGENT_OLD_PRIVATE_KEY') !== '' || readVar(text, 'AGENT_OLD_ADDRESS') !== '') {
    throw new RotateError(
      'AGENT_OLD already holds a key or an address: one rotation at a time. Liquidate the old wallet (pnpm liquidate-old) and remove its AGENT_OLD lines by hand first.',
    );
  }
  const oldKey = readVar(text, 'AGENT_PRIVATE_KEY');
  if (!KEY_RE.test(oldKey)) throw new RotateError('no valid AGENT_PRIVATE_KEY in .env: nothing to rotate (run pnpm gen-wallets for a first wallet)');
  const oldAddress = privateKeyToAccount(oldKey as `0x${string}`).address;
  const configured = readVar(text, 'AGENT_ADDRESS');
  if (configured && configured.toLowerCase() !== oldAddress.toLowerCase()) {
    throw new RotateError(`AGENT_ADDRESS ${configured} does not match the AGENT key (${oldAddress}): fix .env by hand first`);
  }
  if (!KEY_RE.test(freshKey)) throw new RotateError('the fresh key is malformed');
  const others = [...text.matchAll(/^[A-Z0-9_]+_PRIVATE_KEY=(.*)$/gm)].map((m) => (m[1] ?? '').trim().toLowerCase());
  if (others.includes(freshKey.toLowerCase())) throw new RotateError('the fresh key equals a key already in .env: refusing');
  const newAddress = privateKeyToAccount(freshKey as `0x${string}`).address;

  let out = text;
  out = upsertVar(out, 'AGENT_OLD_PRIVATE_KEY', oldKey);
  out = upsertVar(out, 'AGENT_OLD_ADDRESS', oldAddress);
  out = upsertVar(out, 'AGENT_PRIVATE_KEY', freshKey);
  out = upsertVar(out, 'AGENT_ADDRESS', newAddress);
  return { text: out, oldAddress, newAddress };
}

/** Rotates the .env at `path` in place (mode 600). Returns the public addresses only. */
export function rotateEnvFile(path: string, freshKey: string = generatePrivateKey()): { oldAddress: string; newAddress: string } {
  if (!existsSync(path)) throw new RotateError(`${path} does not exist`);
  const r = rotateEnv(readFileSync(path, 'utf8'), freshKey);
  const tmp = join(dirname(path), `.env.rotate-${process.pid}.tmp`);
  try {
    // Created with 600 from the first byte, then renamed over .env.
    writeFileSync(tmp, r.text, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
  chmodSync(path, 0o600);
  // Read back: the old key must now be AGENT_OLD and the fresh one AGENT.
  const back = readFileSync(path, 'utf8');
  const derive = (k: string): string => (KEY_RE.test(k) ? privateKeyToAccount(k as `0x${string}`).address : '');
  if (derive(readVar(back, 'AGENT_OLD_PRIVATE_KEY')) !== r.oldAddress || derive(readVar(back, 'AGENT_PRIVATE_KEY')) !== r.newAddress) {
    throw new RotateError('read-back check failed: inspect .env by hand before starting any service');
  }
  return { oldAddress: r.oldAddress, newAddress: r.newAddress };
}

const isMain = (() => {
  const entry = process.argv[1];
  const strip = (p: string): string => p.replace(/\.(c|m)?(t|j)s$/, '');
  return !!entry && strip(resolve(entry)) === strip(fileURLToPath(import.meta.url));
})();

if (isMain) {
  const root = findRoot(dirname(fileURLToPath(import.meta.url)));
  const path = process.env.ELYSCOPE_ENV_FILE ?? join(root, '.env');
  try {
    const { oldAddress, newAddress } = rotateEnvFile(path);
    console.log('AGENT rotated. Private keys are in .env (chmod 600) and nowhere else.');
    console.log('Public addresses (safe to share):');
    console.log(`  AGENT_OLD  ${oldAddress}  (the old agent wallet: liquidate it with pnpm liquidate-old)`);
    console.log(`  AGENT      ${newAddress}  (new, empty)`);
    console.log('Next: restart every service so they read the new AGENT_ADDRESS.');
  } catch (e) {
    // Messages never contain a key.
    console.error(`rotate-agent: ${(e as Error).message}`);
    process.exit(1);
  }
}
