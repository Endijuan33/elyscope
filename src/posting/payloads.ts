/**
 * Runtime checks for publish() payloads (the shapes in ./types.ts). A payload
 * that does not match is refused, never posted: everything we post must come
 * from a stored row or a well-formed typed payload.
 */
import { z } from 'zod';
import type { PostKind } from './types.js';

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');
const decimal = z.string().trim().regex(/^-?\d+(\.\d+)?$/, 'must be a decimal string');
/** HYPE amounts are decimal HYPE ("0.16"), never wei: more than 1e9 HYPE cannot be real. */
const hype = decimal.refine((v) => Math.abs(Number(v)) < 1e9, 'looks like wei: pass a decimal HYPE string');
const finite = z.number().finite();
const score = z.number().finite().min(0).max(100);
const txHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 0x tx hash');
const verdict = z.enum(['ok', 'weak', 'none', 'unknown', 'red_flag']);
/**
 * Free text is only sanity-capped here (a runaway string is refused); the
 * formatters clean and truncate it to what each message shows. Generous on
 * purpose: a long alert or reason must still go out.
 */
const text = (max: number) => z.string().max(Math.max(max, 20_000));
/** An optional context field that never fails the payload: anything invalid reads as null. */
const soft = <T extends z.ZodTypeAny>(t: T) => t.nullable().optional().catch(null);

const schemas: Record<PostKind, z.ZodTypeAny> = {
  signal: z.object({ token: address }),
  confirmed: z.object({ token: address }),
  call: z.object({
    token: address,
    symbol: text(200).nullable(),
    name: text(400).nullable(),
    sizeHype: hype,
    sizeUsd: finite.nullable(),
    entryMcapUsd: finite.nullable().optional(),
    onchainScore: score,
    builderScore: score.nullable(),
    builderVerdict: verdict,
    githubUrl: text(500).nullable(),
    dryRun: z.boolean(),
    // Post context (links, stored facts). Never refuses the payload: a bad value
    // is dropped (the formatter leaves it out), so a link can never block a call.
    poolId: soft(text(200)),
    xUrl: soft(text(500)),
    builderReason: soft(text(500)),
    launchAgeSec: soft(finite),
    copyWallets: soft(z.number().int().positive()),
    repoLines: soft(z.array(text(400)).max(3)),
    facts: soft(
      z.object({
        holders: finite.nullable().catch(null),
        top10Pct: finite.nullable().catch(null),
        creatorPct: finite.nullable().catch(null),
        liquidityUsd: finite.nullable().catch(null),
        liquidityHype: decimal.nullable().catch(null),
      }),
    ),
  }),
  exit: z.object({
    positionId: z.number().int().nonnegative(),
    token: address,
    symbol: text(200).nullable(),
    reason: text(300),
    soldTokens: decimal,
    proceedsHype: hype.nullable(),
    pnlHype: hype.nullable(),
    pnlPct: finite.nullable(),
    txHash: txHash.nullable(),
    dryRun: z.boolean(),
    // Post context: never refuses the payload, a bad value is dropped.
    name: soft(text(400)),
    exitKind: soft(text(40)),
    poolId: soft(text(200)),
    githubUrl: soft(text(500)),
    xUrl: soft(text(500)),
    multiple: soft(finite),
    costHype: soft(hype),
    proceedsTotalHype: soft(hype),
    tokensLeft: soft(decimal),
    closed: soft(z.boolean()),
    moonbag: soft(z.boolean()),
    mcapUsd: soft(finite),
    usdPerHype: soft(finite),
  }),
  buyback: z.object({
    runId: text(120).min(1),
    source: z.enum(['buyback', 'settlement']),
    hypeIn: hype,
    tokensBurned: decimal.nullable(),
    swapTx: txHash.nullable(),
    burnTx: txHash.nullable(),
    dryRun: z.boolean(),
  }),
  settlement: z.object({
    settlementId: z.number().int().nonnegative(),
    week: text(40).min(1),
    action: z.enum(['settle', 'roll', 'skip']),
    profitHype: hype.nullable(),
    buybackHype: hype.nullable(),
    costsHype: hype.nullable(),
    staysHype: hype.nullable(),
    reason: text(600),
    txs: z.array(txHash).max(20),
    dryRun: z.boolean(),
  }),
  recap: z.object({
    week: text(40).min(1),
    trades: z.number().int().nonnegative(),
    winRatePct: z.number().finite().min(0).max(100).nullable(),
    realizedHype: hype.nullable(),
    realizedUsd: finite.nullable(),
    feesInHype: hype.nullable(),
    burnedWeek: decimal.nullable(),
    burnedTotal: decimal.nullable(),
    walletValueHype: hype.nullable(),
    nextSettlement: text(80),
  }),
  alert: z.object({
    level: z.enum(['info', 'warn', 'error']),
    message: text(4000).min(1),
  }),
  builders: z.object({
    token: address,
    name: text(400).nullable(),
    symbol: text(200).nullable(),
    from: z.enum(['active', 'flagged', 'removed']).nullable(),
    to: z.enum(['active', 'flagged', 'removed']),
    reason: text(600),
    githubUrl: text(500).nullable(),
  }),
  // Hyperliquid perps posts are built from stored rows by src/perps and sent with publishPerps(), never publish().
  perps: z.never(),
};

export function validatePayload(kind: PostKind, payload: unknown): { ok: true } | { ok: false; reason: string } {
  const schema = schemas[kind];
  if (!schema) return { ok: false, reason: `unknown kind ${String(kind)}` };
  const r = schema.safeParse(payload);
  if (r.success) return { ok: true };
  return {
    ok: false,
    reason: r.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`)
      .join('; '),
  };
}
