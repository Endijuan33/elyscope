/**
 * Perps limits from config/perps.json (next to config/risk.json, which the
 * perps code never reads or changes). Validated with zod and re-read when the
 * file changes, like risk.json. Missing or invalid: loadPerps() throws, and
 * the order function treats that as a refusal (fail closed).
 *
 * Every number is documented in src/web/docs-src/perps-signals.html and in the
 * file itself ("_doc" keys are ignored).
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { config } from '../config.js';

export const BANDS = ['50-59', '60-69', '70-79', '80+'] as const;
export type Band = (typeof BANDS)[number];
const bands = z.array(z.enum(BANDS)).max(BANDS.length);

export const perpsSchema = z
  .object({
    universe: z.object({
      /** Coins scored each hour: the top N perps by 24 h notional volume (Glint: 30). */
      topN: z.number().int().min(1).max(100),
    }),
    signals: z.object({
      /** Glint's call threshold: a total score at or above this (Glint: 50). */
      threshold: z.number().min(0).max(100),
      /** Score bands that are posted as calls, per side. A band the backtest shows losing stays out. */
      post: z.object({ long: bands, short: bands }),
      /** No second call on the same coin within this many hours. */
      cooldownHours: z.number().min(1).max(168),
      /** At most this many perps calls an hour and a day, all coins together. */
      maxCallsPerHour: z.number().int().min(1).max(20),
      maxCallsPerDay: z.number().int().min(1).max(100),
    }),
    trading: z.object({
      /** Master switch for opening positions. Live orders also need PERPS_DRY_RUN=false in .env. */
      enabled: z.boolean(),
      /** Score bands that open a position, per side (a subset of signals.post). */
      trade: z.object({ long: bands, short: bands }),
      /** Margin per position in USD (owner: 10). */
      marginUsd: z.number().positive().max(100),
      /** Isolated leverage (owner: 3). Notional = marginUsd x leverage. */
      leverage: z.number().int().min(1).max(10),
      maxOpenPositions: z.number().int().min(1).max(10),
      /** Stop loss distance from the entry in % of price (placed on the exchange as a reduce-only trigger). */
      stopLossPct: z.number().positive().max(50),
      /** Take profit distance from the entry in % of price (also a reduce-only trigger on the exchange). */
      takeProfitPct: z.number().positive().max(200),
      /** A position still open after this many hours is closed at the market. */
      maxHoldHours: z.number().positive().max(168),
      /** Worst accepted price for the market entry and exit, in % from the mark. */
      maxSlippagePct: z.number().positive().max(3),
      /** No new position after this realized loss (USD, a negative number) since 00:00 UTC. */
      dailyLossStopUsd: z.number().max(0),
      /** Hyperliquid taker fee in % (base tier), used for the dry run and the expected costs. */
      takerFeePct: z.number().min(0).max(1),
    }),
    liquidations: z.object({
      /** Binance, Bybit and OKX public liquidation streams (no keys). */
      enabled: z.boolean(),
      /** Raw rows kept this many days (minute buckets per coin, exchange and side). */
      keepDays: z.number().int().min(1).max(90),
    }),
    whales: z.object({
      enabled: z.boolean(),
      /** Wallets from the public leaderboard: the largest accounts that traded in the last week. */
      topWallets: z.number().int().min(10).max(500),
      minAccountUsd: z.number().positive(),
      /** A position counts as a whale position at this notional or more. */
      minPositionUsd: z.number().positive(),
      /** "Near liquidation": the liquidation price is within this % of the mark. */
      nearLiqPct: z.number().positive().max(50),
      /** Minutes for a full pass over the tracked wallets (one wallet at a time). */
      refreshMinutes: z.number().int().min(5).max(240),
      /** Hours between two leaderboard downloads (a large file). */
      leaderboardHours: z.number().int().min(1).max(168),
    }),
  })
  .superRefine((c, ctx) => {
    // The stop must be well inside the liquidation distance (about 100 / leverage %, less the maintenance margin).
    const liqPct = 100 / c.trading.leverage;
    if (c.trading.stopLossPct > liqPct * 0.6) {
      ctx.addIssue({ code: 'custom', path: ['trading', 'stopLossPct'], message: `must stay below 60% of the liquidation distance (${(liqPct * 0.6).toFixed(1)}% at ${c.trading.leverage}x)` });
    }
    for (const side of ['long', 'short'] as const) {
      for (const b of c.trading.trade[side]) {
        if (!c.signals.post[side].includes(b)) {
          ctx.addIssue({ code: 'custom', path: ['trading', 'trade', side], message: `band ${b} trades but is not posted: every trade needs its call` });
        }
      }
    }
  });

export type PerpsConfig = z.infer<typeof perpsSchema>;

export function perpsFile(): string {
  return process.env.PERPS_FILE ?? join(config.root, 'config', 'perps.json');
}

let cached: { path: string; mtimeMs: number; value: PerpsConfig } | null = null;

/** Strips "_doc" keys (comments in the JSON file). */
function stripDocs(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripDocs);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !k.startsWith('_')).map(([k, x]) => [k, stripDocs(x)]));
  }
  return v;
}

export function parsePerps(raw: unknown): PerpsConfig {
  const r = perpsSchema.safeParse(stripDocs(raw));
  if (!r.success) throw new Error(`config/perps.json invalid: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return r.data;
}

export function loadPerps(): PerpsConfig {
  const path = perpsFile();
  const mtimeMs = statSync(path).mtimeMs;
  if (cached && cached.path === path && cached.mtimeMs === mtimeMs) return cached.value;
  const value = parsePerps(JSON.parse(readFileSync(path, 'utf8')));
  cached = { path, mtimeMs, value };
  return value;
}

/** Tests only. */
export function resetPerpsConfigCache(): void {
  cached = null;
}

/** Whether a side and band are posted / traded under this config. */
export function bandPosted(c: PerpsConfig, side: 'long' | 'short', band: string): boolean {
  return (c.signals.post[side] as readonly string[]).includes(band);
}
export function bandTraded(c: PerpsConfig, side: 'long' | 'short', band: string): boolean {
  return c.trading.enabled && (c.trading.trade[side] as readonly string[]).includes(band);
}
