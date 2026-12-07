/**
 * Phase 0: generate the three role wallets ON the VPS.
 *
 * - Writes private keys ONLY to ./.env (mode 600). Never prints, logs, or
 *   transmits them. Prints public addresses only.
 * - Idempotent: a role that already has a valid key keeps it, so a funded
 *   wallet is never orphaned. To rotate a role, delete its lines by hand first.
 * - Every role gets its own fresh key. Keys are never shared between roles.
 *
 * Run on the VPS:  pnpm gen-wallets
 */
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The project root is the nearest folder above this file with package.json, so the
// keys always land in the repo's own .env, never in a build folder.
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
const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));
// --test: the phase 5a throwaway wallets, written to .env.test instead.
const TEST = process.argv.includes('--test');
const ENV_PATH = join(ROOT, TEST ? '.env.test' : '.env');
const EXAMPLE_PATH = join(ROOT, '.env.example');
const ROLES = TEST
  ? (['TEST_BUYBACK', 'TEST_AGENT', 'TEST_TRADER'] as const)
  : (['AGENT', 'BUYBACK', 'DEPLOYER'] as const);
const KEY_RE = /^0x[0-9a-fA-F]{64}$/;

function readVar(text: string, key: string): string {
  const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
  return (m?.[1] ?? '').trim();
}

function upsertVar(text: string, key: string, value: string): string {
  const re = new RegExp(`^${key}=.*$`, 'm');
  const line = `${key}=${value}`;
  return re.test(text) ? text.replace(re, () => line) : `${text.replace(/\s*$/, '')}\n${line}\n`;
}

let env = existsSync(ENV_PATH)
  ? readFileSync(ENV_PATH, 'utf8')
  : !TEST && existsSync(EXAMPLE_PATH)
    ? readFileSync(EXAMPLE_PATH, 'utf8')
    : '# Phase 5a throwaway wallets. Never fund these with more than the test needs.\n';

const seen = new Set<string>();
const out: Array<{ role: string; address: string; state: 'new' | 'kept' }> = [];

for (const role of ROLES) {
  const keyVar = `${role}_PRIVATE_KEY`;
  let key = readVar(env, keyVar);
  let state: 'new' | 'kept' = 'kept';
  if (!KEY_RE.test(key)) {
    key = generatePrivateKey();
    state = 'new';
  }
  if (seen.has(key.toLowerCase())) {
    throw new Error(`${role} would share a key with another role. Refusing; fix .env by hand.`);
  }
  seen.add(key.toLowerCase());
  const address = privateKeyToAccount(key as `0x${string}`).address;
  env = upsertVar(env, keyVar, key);
  env = upsertVar(env, `${role}_ADDRESS`, address);
  out.push({ role, address, state });
}

// Create with 600 from the first byte, then enforce 600 in case the file existed.
writeFileSync(ENV_PATH, env, { mode: 0o600 });
chmodSync(ENV_PATH, 0o600);

console.log('Wallets ready. Private keys are in .env (chmod 600) and nowhere else.');
console.log('Public addresses (safe to share):');
for (const w of out) console.log(`  ${w.role.padEnd(9)} ${w.address}  (${w.state})`);
