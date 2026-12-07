/**
 * Environment loading and private-key isolation.
 *
 * - Loads .env once (and .env.test when a TEST_* role is requested).
 * - Removes every *_PRIVATE_KEY from process.env right away, so a key never
 *   sits in the environment of any process (child processes, crash dumps and
 *   env printers cannot leak it).
 * - A process keeps only the keys named in ELYSCOPE_KEY_ROLES. That variable
 *   is read from the real environment BEFORE .env is loaded (set by the
 *   systemd unit or the npm script), so .env can never grant keys to itself.
 *   The web server, the scanner and the poster run with no keys at all.
 * - Only src/sender.ts reads a held key, through heldPrivateKey(), with one
 *   exception: src/perps/exchange.ts reads the PERPS key (a Hyperliquid API
 *   wallet: it can trade the perps account, it cannot withdraw) and nothing else.
 *   Only the elyscope-perps unit holds the PERPS role, and it holds no other.
 */
import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The project root is the nearest folder above this file that holds package.json.
 * Computing it as "one folder up" would point at dist/ once compiled, and the
 * compiled services would then miss the real .env, database and KILL file.
 */
function findRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`project root not found above ${start} (no package.json)`);
}

export const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));

export const WALLET_ROLES = [
  'AGENT',
  // The agent wallet before a rotation (scripts/rotate-agent.ts). Only the owner's
  // hand-run scripts/liquidate-old.ts holds its key (its sales and the sweep to AGENT).
  'AGENT_OLD',
  'BUYBACK',
  'DEPLOYER',
  'TEST_BUYBACK',
  'TEST_AGENT',
  'TEST_TRADER',
  // The Hyperliquid API wallet (agent key) of the perps account: signs perps orders
  // only (src/perps/exchange.ts), cannot withdraw. Generated on the server by
  // scripts/gen-perps-wallet.ts, approved by the owner on app.hyperliquid.xyz.
  'PERPS',
] as const;
export type WalletRole = (typeof WALLET_ROLES)[number];

const requested = new Set(
  (process.env.ELYSCOPE_KEY_ROLES ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean),
);

export const ENV_PATH = process.env.ELYSCOPE_ENV_FILE ?? join(ROOT, '.env');
export const ENV_TEST_PATH = join(ROOT, '.env.test');

if (existsSync(ENV_PATH)) loadDotenv({ path: ENV_PATH });
if ([...requested].some((r) => r.startsWith('TEST_')) && existsSync(ENV_TEST_PATH)) {
  loadDotenv({ path: ENV_TEST_PATH });
}

const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const held = new Map<WalletRole, `0x${string}`>();
for (const role of WALLET_ROLES) {
  const value = process.env[`${role}_PRIVATE_KEY`]?.trim();
  if (value && requested.has(role) && KEY_RE.test(value)) held.set(role, value as `0x${string}`);
}
for (const name of Object.keys(process.env)) {
  if (name.endsWith('_PRIVATE_KEY')) delete process.env[name];
}

/** For src/sender.ts (and src/perps/exchange.ts, PERPS only). Undefined when this process was not granted the role. */
export function heldPrivateKey(role: WalletRole): `0x${string}` | undefined {
  return held.get(role);
}

/** Roles whose keys this process holds (names only, never the keys). */
export function heldRoles(): WalletRole[] {
  return [...held.keys()];
}

/** Replaces any held key that appears in `text`. Used by the logger. */
export function redactHeldKeys(text: string): string {
  let out = text;
  for (const key of held.values()) {
    out = out.split(key).join('[key]').split(key.slice(2)).join('[key]');
  }
  return out;
}
