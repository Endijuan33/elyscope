/**
 * Validated runtime configuration from the environment (.env on the VPS).
 *
 * Wallet private keys are NOT here (see src/env.ts). Other secrets (bot
 * token, API keys, the Alchemy key) live in `secrets`, are removed from
 * process.env after parsing, and must never be logged or served.
 * Risk limits live in config/risk.json (see src/risk.ts).
 */
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { ROOT, type WalletRole } from './env.js';

export type Address = `0x${string}`;

/** A safety switch (DRY_RUN, POST_DRY_RUN): ON unless set to exactly "false". Typos fail safe. */
const safetyFlag = (def: 'true' | 'false') =>
  z
    .string()
    .trim()
    .toLowerCase()
    .default(def)
    .transform((v) => v !== 'false');

/** An enable switch (X_ENABLED): OFF unless set to exactly "true". Typos fail safe. */
const enableFlag = (def: 'true' | 'false') =>
  z
    .string()
    .trim()
    .toLowerCase()
    .default(def)
    .transform((v) => v === 'true');

const optional = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().optional(),
);

const optionalAddress = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z
    .string()
    .trim()
    .regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address')
    .optional(),
);

const schema = z.object({
  CHAIN_ID: z.coerce.number().int().default(99901),
  RPC_URLS: z.string().default('https://rpc.elysium.kinetiq.xyz,https://rpc.montramarkets.xyz'),
  ALCHEMY_KEY: optional,
  MONTRA_API: z.string().url().default('https://api.montramarkets.xyz'),
  DB_PATH: z.string().default('data/elyscope.sqlite'),
  RISK_FILE: z.string().default('config/risk.json'),
  KILL_FILE: z.string().default('KILL'),

  DRY_RUN: safetyFlag('true'),
  POST_DRY_RUN: safetyFlag('true'),
  // Hyperliquid perps orders (src/perps/exchange.ts): simulated unless exactly "false", at startup AND in .env right now.
  PERPS_DRY_RUN: safetyFlag('true'),
  X_ENABLED: enableFlag('false'),
  // Reading x.com profile pages without the API is against X's terms: opt-in only.
  X_BIO_LOOKUP: enableFlag('false'),

  TELEGRAM_BOT_TOKEN: optional,
  TELEGRAM_CHAT_ID: optional,
  TELEGRAM_OWNER_ID: optional,
  X_API_KEY: optional,
  X_API_SECRET: optional,
  X_ACCESS_TOKEN: optional,
  X_ACCESS_SECRET: optional,
  GITHUB_TOKEN: optional,
  // SQD (Subsquid) portal key, read-only data. Elysium is not an SQD dataset (2026-12-07): copy trading reads Montra.
  SQD_API_KEY: optional,

  AGENT_ADDRESS: optionalAddress,
  AGENT_OLD_ADDRESS: optionalAddress,
  BUYBACK_ADDRESS: optionalAddress,
  DEPLOYER_ADDRESS: optionalAddress,
  TEST_BUYBACK_ADDRESS: optionalAddress,
  TEST_AGENT_ADDRESS: optionalAddress,
  TEST_TRADER_ADDRESS: optionalAddress,
  // The Hyperliquid perps account (public address, funded with USDC by the owner) and its API wallet (agent) address.
  PERPS_ACCOUNT_ADDRESS: optionalAddress,
  PERPS_AGENT_ADDRESS: optionalAddress,
  COSTS_ADDRESS: optionalAddress,
  TOKEN_ADDRESS: optionalAddress,
  SPLITTER_ADDRESS: optionalAddress,
  TEST_TOKEN_ADDRESS: optionalAddress,
  TEST_SPLITTER_ADDRESS: optionalAddress,

  SITE_URL: z.string().url().default('https://elyscope.fun'),
  WEB_HOST: z.string().default('127.0.0.1'),
  WEB_PORT: z.coerce.number().int().default(3044),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Names and messages only, never values.
  const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  throw new Error(`Invalid configuration in .env: ${issues}`);
}
const e = parsed.data;

const resolvePath = (p: string): string => (p === ':memory:' || isAbsolute(p) ? p : join(ROOT, p));
const addr = (v: string | undefined): Address | undefined => v as Address | undefined;

const rpcUrls = [
  ...(e.ALCHEMY_KEY ? [`https://elysium-mainnet.g.alchemy.com/v2/${e.ALCHEMY_KEY}`] : []),
  ...e.RPC_URLS.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
];

const wallets: Record<WalletRole, Address | undefined> = {
  AGENT: addr(e.AGENT_ADDRESS),
  AGENT_OLD: addr(e.AGENT_OLD_ADDRESS),
  BUYBACK: addr(e.BUYBACK_ADDRESS),
  DEPLOYER: addr(e.DEPLOYER_ADDRESS),
  TEST_BUYBACK: addr(e.TEST_BUYBACK_ADDRESS),
  TEST_AGENT: addr(e.TEST_AGENT_ADDRESS),
  TEST_TRADER: addr(e.TEST_TRADER_ADDRESS),
  PERPS: addr(e.PERPS_AGENT_ADDRESS),
};

export const config = {
  root: ROOT,
  chainId: e.CHAIN_ID,
  /** Primary first (Alchemy when ALCHEMY_KEY is set), then the public failovers. Contains a key: never log or serve. */
  rpcUrls,
  montraApi: e.MONTRA_API.replace(/\/$/, ''),
  dbPath: resolvePath(e.DB_PATH),
  riskFile: resolvePath(e.RISK_FILE),
  killFile: resolvePath(e.KILL_FILE),
  dryRun: e.DRY_RUN,
  perps: { dryRun: e.PERPS_DRY_RUN, account: addr(e.PERPS_ACCOUNT_ADDRESS), agent: addr(e.PERPS_AGENT_ADDRESS) },
  postDryRun: e.POST_DRY_RUN,
  xEnabled: e.X_ENABLED,
  /** Builder check step 3 (an X bio on x.com). Off by default: X's terms forbid scraping without consent. */
  xBioLookup: e.X_BIO_LOOKUP,
  telegram: { chatId: e.TELEGRAM_CHAT_ID, ownerId: e.TELEGRAM_OWNER_ID },
  wallets,
  costsAddress: addr(e.COSTS_ADDRESS),
  token: addr(e.TOKEN_ADDRESS),
  splitter: addr(e.SPLITTER_ADDRESS),
  testToken: addr(e.TEST_TOKEN_ADDRESS),
  testSplitter: addr(e.TEST_SPLITTER_ADDRESS),
  siteUrl: e.SITE_URL.replace(/\/$/, ''),
  web: { host: e.WEB_HOST, port: e.WEB_PORT },
} as const;

/** Non-wallet secrets. Never log them, never serve them. */
export const secrets = {
  telegramBotToken: e.TELEGRAM_BOT_TOKEN,
  githubToken: e.GITHUB_TOKEN,
  alchemyKey: e.ALCHEMY_KEY,
  sqdApiKey: e.SQD_API_KEY,
  x: {
    apiKey: e.X_API_KEY,
    apiSecret: e.X_API_SECRET,
    accessToken: e.X_ACCESS_TOKEN,
    accessSecret: e.X_ACCESS_SECRET,
  },
} as const;

for (const name of [
  'TELEGRAM_BOT_TOKEN',
  'GITHUB_TOKEN',
  'ALCHEMY_KEY',
  'SQD_API_KEY',
  'X_API_KEY',
  'X_API_SECRET',
  'X_ACCESS_TOKEN',
  'X_ACCESS_SECRET',
]) {
  delete process.env[name];
}
