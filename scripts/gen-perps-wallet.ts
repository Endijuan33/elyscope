/**
 * Generates the Hyperliquid API wallet (agent key) of the perps account ON THE
 * SERVER, the same way scripts/gen-wallets.ts makes the role wallets:
 *
 * - writes the private key ONLY to ./.env (mode 600) as PERPS_PRIVATE_KEY, and
 *   its public address as PERPS_AGENT_ADDRESS; never prints, logs or sends the key;
 * - prints the public address only, for the owner to approve on
 *   app.hyperliquid.xyz/API (the perps account authorizes it as its API wallet);
 * - idempotent: a valid key already in .env is kept (an approved API wallet is
 *   never orphaned). To rotate, delete the two lines by hand first, then
 *   approve the new address and remove the old one on Hyperliquid.
 *
 * An API wallet can place and cancel orders for the account that approved it;
 * it cannot withdraw or transfer funds. Only the elyscope-perps unit holds it
 * (ELYSCOPE_KEY_ROLES=PERPS), never the agent or the jobs.
 *
 *   pnpm gen-perps-wallet
 */
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const ENV_PATH = process.env.ELYSCOPE_ENV_FILE ?? join(ROOT, '.env');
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

let env = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, 'utf8') : '';
let key = readVar(env, 'PERPS_PRIVATE_KEY');
let state: 'new' | 'kept' = 'kept';
if (!KEY_RE.test(key)) {
  key = generatePrivateKey();
  state = 'new';
}
// Never the same key as a role wallet of the Elysium agent.
for (const other of ['AGENT', 'AGENT_OLD', 'BUYBACK', 'DEPLOYER']) {
  if (readVar(env, `${other}_PRIVATE_KEY`).toLowerCase() === key.toLowerCase()) {
    throw new Error(`PERPS would share a key with ${other}. Refusing; fix .env by hand.`);
  }
}
const address = privateKeyToAccount(key as `0x${string}`).address;
env = upsertVar(env, 'PERPS_PRIVATE_KEY', key);
env = upsertVar(env, 'PERPS_AGENT_ADDRESS', address);
if (!readVar(env, 'PERPS_DRY_RUN')) env = upsertVar(env, 'PERPS_DRY_RUN', 'true');
writeFileSync(ENV_PATH, env, { mode: 0o600 });
chmodSync(ENV_PATH, 0o600);

process.stdout.write(
  [
    `Hyperliquid API wallet (${state}): ${address}`,
    '',
    'Next, by the owner of the perps account on app.hyperliquid.xyz:',
    '  1. connect the perps account wallet and open https://app.hyperliquid.xyz/API',
    '  2. enter this address as the API wallet (name it e.g. elyscope-perps), authorize it,',
    '     and note when the authorization expires (renew it before that date)',
    '  3. set PERPS_ACCOUNT_ADDRESS=<the perps account address> in .env',
    'The key itself stays in .env only (mode 600). It can trade, it cannot withdraw.',
    '',
  ].join('\n'),
);
