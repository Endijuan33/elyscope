/**
 * Phase 6: buyback and burn, from the BUYBACK wallet only.
 *
 * Spends the BUYBACK wallet's HYPE above the gas reserve on the project token
 * (TOKEN_ADDRESS) in clips of at most risk.buyback.maxClipHype. Each clip is
 * two transactions through sendTx(): a LaunchRouter.swapExactIn buy with
 * minAmountOut = minOut(fresh quoteExactIn, risk.slippageBps) ('buyback_buy'),
 * then burn() of exactly what that swap delivered ('burn'). Live, it checks
 * that totalSupply fell by at least the burned amount.
 *
 * The run is skipped, and says why, when: no token yet, KILL or PAUSED, the
 * balance is under risk.buyback.minBalanceHype, a clip's price impact is above
 * risk.buyback.maxClipImpactPct (same measure as the send function), the pool
 * refuses a quote, or nothing is left above the gas reserve. When the chain
 * cannot be read (quoteBuy and getPoolInfo throw on RPC failure), the run
 * stops before that clip: nothing is bought, burned or recorded for it, the
 * clips already done stay recorded (status 'partial'), and the next scheduled
 * run tries again.
 *
 * Settlement mode (phase 7): spends exactly the settlement's buyback amount
 * (capped so the gas reserve stays), burns.source = 'settlement'.
 *
 * The BUYBACK wallet holds nothing but HYPE: a live run first burns any project
 * tokens left by an earlier run whose burn did not go through.
 *
 * Dry-run: the balance is the paper BUYBACK balance (src/ledger.ts), quotes are
 * real, nothing is sent, and the expected supply drop is printed.
 * simulateBuyback(): the same run against a scratch in-memory database holding
 * a simulated balance (the --simulate-balance option): nothing is stored,
 * nothing is posted, and it refuses to run unless DRY_RUN is in force.
 */
import { formatUnits, parseEther, type Hex } from 'viem';
import { publicClient } from '../chain.js';
import { config, type Address } from '../config.js';
import { db, now, useTestDb } from '../db.js';
import { walletBalanceWei } from '../ledger.js';
import { errMsg, logger } from '../log.js';
import { minOut } from '../montra/core.js';
import {
  buildBurn,
  buildBuy,
  deadlineIn,
  getPoolInfo,
  quoteBuy,
  tokenBalance,
  tokenTotalSupply,
  type PoolInfo,
  type QuoteResult,
} from '../montra/pool.js';
import { loadRisk, type Risk } from '../risk.js';
import { liveAllowedNow, sendTx } from '../sender.js';
import { isKilled, isPaused } from '../state.js';
import { sendAlert } from './monitor.js';
import { ceilDiv, fmtHype, groupDigits, hypeOrNull, minBig, plain, safePublish, tokensOrNull } from './util.js';

const log = logger('jobs.buyback');

/** Gas set aside per clip: a buy (about 250k) and a burn (about 70k), doubled as a margin. */
export const PER_CLIP_GAS = 700_000n;
/** Never swap dust. */
export const MIN_CLIP_WEI = parseEther('0.001');

export interface BuybackOptions {
  source?: 'buyback' | 'settlement';
  /** Settlement: spend exactly this (capped so the gas reserve stays). */
  amountWei?: bigint;
  runId?: string;
  /** Post the run (default true). The settlement job posts its own summary. */
  publish?: boolean;
}

export type ClipStatus = 'simulated' | 'done' | 'burn_failed' | 'skipped' | 'refused' | 'failed';

export interface ClipResult {
  index: number;
  hypeIn: bigint;
  quoted: bigint | null;
  minOut: bigint | null;
  impactPct: number | null;
  received: bigint | null;
  burned: bigint | null;
  swapTx: Hex | null;
  burnTx: Hex | null;
  supplyBefore: bigint | null;
  supplyAfter: bigint | null;
  status: ClipStatus;
  burnId: number | null;
  note?: string;
}

export interface BuybackResult {
  runId: string;
  source: 'buyback' | 'settlement';
  dryRun: boolean;
  status: 'done' | 'partial' | 'skipped' | 'failed';
  reason?: string;
  balance: bigint | null;
  budget: bigint | null;
  plan: bigint[];
  clips: ClipResult[];
  hypeIn: bigint;
  tokensBurned: bigint;
  supplyBefore: bigint | null;
  supplyAfter: bigint | null;
  lines: string[];
}

/** Equal clips of at most `maxClip` that add up to exactly `budget`. */
export function planClips(budget: bigint, maxClip: bigint): bigint[] {
  if (budget <= 0n || maxClip <= 0n) return [];
  const n = ceilDiv(budget, maxClip);
  const base = budget / n;
  const clips: bigint[] = [];
  for (let i = 1n; i < n; i++) clips.push(base);
  clips.push(budget - base * (n - 1n));
  return clips;
}

/** Same price-impact measure as the send function: the clip's rate against a 1% reference quote, in bps. */
async function impactBps(info: PoolInfo, amountIn: bigint, quoted: bigint): Promise<bigint | null> {
  const refIn = amountIn / 100n > 0n ? amountIn / 100n : 1n;
  const ref = await quoteBuy(info, refIn);
  if (!ref.ok || ref.amountOut <= 0n) return null;
  return 10_000n - (quoted * refIn * 10_000n) / (amountIn * ref.amountOut);
}

async function readSupply(token: Address): Promise<bigint | null> {
  try {
    return await tokenTotalSupply(token);
  } catch (e) {
    log.warn('totalSupply read failed', { error: errMsg(e) });
    return null;
  }
}

function insertBurn(r: {
  source: 'buyback' | 'settlement';
  hypeIn: bigint;
  bought: bigint | null;
  burned: bigint | null;
  swapTx: Hex | null;
  burnTx: Hex | null;
  supplyBefore: bigint | null;
  supplyAfter: bigint | null;
  dryRun: boolean;
  status: string;
  note: string | null;
}): number {
  const res = db()
    .prepare(
      `insert into burns (at, source, hype_in_wei, tokens_bought, tokens_burned, swap_tx, burn_tx, supply_before, supply_after, dry_run, status, note)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      now(),
      r.source,
      r.hypeIn.toString(),
      r.bought?.toString() ?? null,
      r.burned?.toString() ?? null,
      r.swapTx,
      r.burnTx,
      r.supplyBefore?.toString() ?? null,
      r.supplyAfter?.toString() ?? null,
      r.dryRun ? 1 : 0,
      r.status,
      r.note,
    );
  return Number(res.lastInsertRowid);
}

const tok = (units: bigint | null): string => (units === null ? 'unknown' : groupDigits(formatUnits(units, 18)));

/** Live only: project tokens sitting in BUYBACK (an earlier burn that did not go through) are burned first. */
async function burnLeftovers(token: Address, wallet: Address, source: 'buyback' | 'settlement', say: (l: string) => void): Promise<void> {
  let held: bigint;
  try {
    held = await tokenBalance(token, wallet);
  } catch (e) {
    say(`leftover check failed: ${errMsg(e)}`);
    return;
  }
  if (held <= 0n) return;
  const before = await readSupply(token);
  const call = buildBurn(token, held);
  const out = await sendTx({ role: 'BUYBACK', purpose: 'burn', to: call.to, data: call.data, value: call.value, ref: token });
  const ok = out.status === 'confirmed';
  const after = ok ? await readSupply(token) : null;
  insertBurn({
    source,
    hypeIn: 0n,
    bought: null,
    burned: ok ? held : null,
    swapTx: null,
    burnTx: out.txHash ?? null,
    supplyBefore: before,
    supplyAfter: after,
    dryRun: out.dryRun,
    status: ok ? 'done' : out.dryRun ? 'simulated' : 'burn_failed',
    note: `leftover tokens from an earlier run${out.reason ? `: ${out.reason}` : ''}`,
  });
  say(`leftover: ${tok(held)} tokens in BUYBACK, burn ${out.status}${out.txHash ? ` ${out.txHash}` : ''}`);
}

export async function runBuyback(opts: BuybackOptions = {}): Promise<BuybackResult> {
  const source = opts.source ?? 'buyback';
  const runId = opts.runId ?? `buyback-${now()}`;
  const dryRun = !liveAllowedNow();
  const res: BuybackResult = {
    runId,
    source,
    dryRun,
    status: 'done',
    balance: null,
    budget: null,
    plan: [],
    clips: [],
    hypeIn: 0n,
    tokensBurned: 0n,
    supplyBefore: null,
    supplyAfter: null,
    lines: [],
  };
  const say = (line: string): void => {
    res.lines.push(plain(line));
  };
  const stop = (status: BuybackResult['status'], reason: string): BuybackResult => {
    res.status = status;
    res.reason = reason;
    say(`${status}: ${reason}`);
    log.info(`buyback ${status}`, { runId, source, reason });
    return res;
  };

  say(`Buyback and burn (${source}), ${dryRun ? 'DRY RUN' : 'LIVE'}, run ${runId}`);
  const token = config.token;
  const wallet = config.wallets.BUYBACK;
  if (!token) return stop('skipped', 'TOKEN_ADDRESS is not set (no token launched yet)');
  if (!wallet) return stop('skipped', 'BUYBACK_ADDRESS is not set');
  if (isKilled()) return stop('skipped', 'KILL file present: nothing is sent');
  if (isPaused()) return stop('skipped', 'PAUSED: no buybacks until /resume');
  if (source === 'settlement' && (opts.amountWei === undefined || opts.amountWei <= 0n)) {
    return stop('skipped', 'no settlement amount to buy back');
  }
  let risk: Risk;
  try {
    risk = loadRisk();
  } catch (e) {
    return stop('failed', `risk config invalid: ${errMsg(e)}`);
  }
  const reserve = parseEther(String(risk.gasReserveHype));
  const minBalance = parseEther(String(risk.buyback.minBalanceHype));
  const maxClip = parseEther(String(risk.buyback.maxClipHype));

  if (!dryRun) await burnLeftovers(token, wallet, source, say);

  const balance = await walletBalanceWei('BUYBACK', dryRun);
  res.balance = balance;
  if (balance === null) return stop('skipped', 'BUYBACK balance unknown');
  say(`BUYBACK balance ${fmtHype(balance)} HYPE (${dryRun ? 'paper' : 'on chain'}), gas reserve ${risk.gasReserveHype} HYPE`);
  if (source === 'buyback' && balance < minBalance) {
    return stop('skipped', `balance ${fmtHype(balance)} HYPE is under minBalanceHype (${risk.buyback.minBalanceHype} HYPE)`);
  }

  let gasPrice: bigint;
  try {
    gasPrice = await publicClient.getGasPrice();
  } catch (e) {
    return stop('skipped', `gas price unknown: ${errMsg(e)}`);
  }
  const spendable = balance - reserve;
  const want = source === 'settlement' ? minBig(opts.amountWei!, spendable) : spendable;
  const gasAllowance = (want > 0n ? ceilDiv(want, maxClip) : 0n) * PER_CLIP_GAS * gasPrice;
  const budget = source === 'settlement' ? minBig(opts.amountWei!, spendable - gasAllowance) : spendable - gasAllowance;
  res.budget = budget;
  if (budget < MIN_CLIP_WEI) {
    return stop('skipped', `nothing to spend above the gas reserve and gas (budget ${fmtHype(budget > 0n ? budget : 0n)} HYPE)`);
  }
  if (source === 'settlement' && budget < opts.amountWei!) {
    say(
      `settlement amount ${fmtHype(opts.amountWei!)} HYPE capped to ${fmtHype(budget)} HYPE to keep the gas reserve; the rest stays in BUYBACK for the next buyback run`,
    );
  }

  let info: PoolInfo | null;
  try {
    info = await getPoolInfo(token);
  } catch (e) {
    // getPoolInfo throws only when the chain cannot be read: unknown, nothing moved, the next run retries.
    log.warn('buyback pool read failed', { runId, error: errMsg(e) });
    return stop('skipped', `pool could not be read (${errMsg(e)}): the next scheduled run tries again`);
  }
  if (!info) return stop('failed', 'TOKEN_ADDRESS is not a Montra launch token (no pool info)');
  if (!info.hookKnown) return stop('skipped', 'pool hook is not one the Montra factory announced');
  if (!info.quoteIsNative) return stop('skipped', 'the token is not HYPE-paired');

  res.plan = planClips(budget, maxClip);
  say(
    `plan: ${res.plan.length} clip(s), at most ${risk.buyback.maxClipHype} HYPE each: ${res.plan.map(fmtHype).join(' + ')} = ${fmtHype(budget)} HYPE (gas set aside ${fmtHype(gasAllowance)} HYPE)`,
  );

  let supply = await readSupply(token);
  res.supplyBefore = supply;
  const maxImpactBps = BigInt(Math.round(risk.buyback.maxClipImpactPct * 100));
  let stopReason: string | undefined;
  let rpcStop = false;

  for (let i = 0; i < res.plan.length; i++) {
    const hypeIn = res.plan[i]!;
    const clip: ClipResult = {
      index: i + 1,
      hypeIn,
      quoted: null,
      minOut: null,
      impactPct: null,
      received: null,
      burned: null,
      swapTx: null,
      burnTx: null,
      supplyBefore: supply,
      supplyAfter: null,
      status: 'skipped',
      burnId: null,
    };
    const end = (status: ClipStatus, note: string): void => {
      clip.status = status;
      clip.note = note;
      res.clips.push(clip);
      stopReason = `clip ${clip.index}: ${note}`;
      say(`clip ${clip.index}: ${fmtHype(hypeIn)} HYPE, ${status}: ${note}`);
    };
    if (isKilled()) {
      end('skipped', 'KILL appeared during the run');
      break;
    }
    if (isPaused()) {
      end('skipped', 'PAUSED during the run');
      break;
    }

    // quoteBuy answers { ok: false } for a pool or hook refusal and THROWS when the quote cannot be
    // read (RPC failure). Either way this clip is not bought: the run stops here, nothing is burned
    // or recorded for it, and the next scheduled run tries again.
    let q: QuoteResult;
    let impact: bigint | null;
    try {
      q = await quoteBuy(info, hypeIn);
      impact = q.ok ? await impactBps(info, hypeIn, q.amountOut) : null;
    } catch (e) {
      rpcStop = true;
      log.warn('buyback quote could not be read', { runId, clip: i + 1, error: errMsg(e) });
      end('skipped', `quote could not be read (${errMsg(e)}): stopped, the next scheduled run tries again`);
      break;
    }
    if (!q.ok) {
      end('skipped', `quote refused: ${q.reason}`);
      break;
    }
    clip.quoted = q.amountOut;
    if (impact === null) {
      end('skipped', 'price impact unknown (the reference quote was refused)');
      break;
    }
    clip.impactPct = Number(impact) / 100;
    if (impact > maxImpactBps) {
      end('skipped', `price impact ${clip.impactPct}% is above maxClipImpactPct (${risk.buyback.maxClipImpactPct}%)`);
      break;
    }
    clip.minOut = minOut(q.amountOut, risk.slippageBps);

    const buy = buildBuy(info, hypeIn, clip.minOut, wallet, deadlineIn(600));
    const bought = await sendTx({ role: 'BUYBACK', purpose: 'buyback_buy', to: buy.to, data: buy.data, value: buy.value, ref: token });
    clip.swapTx = bought.txHash ?? null;
    if (bought.status === 'refused') {
      end('refused', `buy refused: ${bought.reason ?? ''}`);
      break;
    }
    if (bought.status === 'failed') {
      clip.burnId = insertBurn({
        source,
        hypeIn,
        bought: null,
        burned: null,
        swapTx: clip.swapTx,
        burnTx: null,
        supplyBefore: supply,
        supplyAfter: null,
        dryRun: bought.dryRun,
        status: 'failed',
        note: `buy failed: ${bought.reason ?? ''}`,
      });
      end('failed', `buy failed on chain: ${bought.reason ?? ''}`);
      break;
    }

    // Exactly what the swap delivered (the Swapped event live, the fresh quote in dry-run).
    let received = bought.amountOut ?? null;
    let note: string | null = bought.note ?? null;
    if (received === null && !bought.dryRun) {
      try {
        received = await tokenBalance(token, wallet);
        note = [note, 'Swapped event missing: burned the token balance instead'].filter(Boolean).join('; ');
      } catch (e) {
        note = [note, `received amount unknown: ${errMsg(e)}`].filter(Boolean).join('; ');
      }
    }
    clip.received = received;
    if (received === null || received <= 0n) {
      clip.burnId = insertBurn({
        source,
        hypeIn,
        bought: received,
        burned: null,
        swapTx: clip.swapTx,
        burnTx: null,
        supplyBefore: supply,
        supplyAfter: null,
        dryRun: bought.dryRun,
        status: bought.dryRun ? 'simulated' : 'burn_failed',
        note: [note, 'nothing to burn'].filter(Boolean).join('; '),
      });
      end(bought.dryRun ? 'simulated' : 'burn_failed', 'received amount unknown: nothing burned');
      break;
    }

    const supplyBeforeBurn = bought.dryRun ? supply : await readSupply(token);
    clip.supplyBefore = supplyBeforeBurn;
    const burnCall = buildBurn(token, received);
    const burned = await sendTx({ role: 'BUYBACK', purpose: 'burn', to: burnCall.to, data: burnCall.data, value: burnCall.value, ref: token });
    clip.burnTx = burned.txHash ?? null;
    const burnOk = burned.status === 'confirmed' || burned.status === 'simulated';
    if (burnOk) clip.burned = received;
    if (burned.note) note = [note, burned.note].filter(Boolean).join('; ');

    if (burned.status === 'confirmed') {
      clip.supplyAfter = await readSupply(token);
      if (supplyBeforeBurn !== null && clip.supplyAfter !== null) {
        const dropped = supplyBeforeBurn - clip.supplyAfter;
        if (dropped < received) {
          note = [note, `totalSupply fell by ${dropped}, less than the ${received} burned`].filter(Boolean).join('; ');
          await sendAlert('buyback_supply', `${runId}:${clip.index}`, 'warn', `Burn ${clip.burnTx} did not lower totalSupply by the burned amount. Check it by hand.`);
        }
      } else {
        note = [note, 'totalSupply before or after unknown: drop not verified'].filter(Boolean).join('; ');
      }
    } else if (burnOk) {
      clip.supplyAfter = supplyBeforeBurn === null ? null : supplyBeforeBurn - received; // expected
    } else {
      note = [note, `burn ${burned.status}: ${burned.reason ?? ''}`].filter(Boolean).join('; ');
    }

    const status: ClipStatus = bought.dryRun ? 'simulated' : burned.status === 'confirmed' ? 'done' : 'burn_failed';
    clip.status = status;
    clip.note = note ?? undefined;
    clip.burnId = insertBurn({
      source,
      hypeIn,
      bought: received,
      burned: clip.burned,
      swapTx: clip.swapTx,
      burnTx: clip.burnTx,
      supplyBefore: supplyBeforeBurn,
      supplyAfter: clip.supplyAfter,
      dryRun: bought.dryRun,
      status,
      note,
    });
    res.clips.push(clip);
    supply = clip.supplyAfter ?? (supply === null ? null : supply - (clip.burned ?? 0n));
    say(
      `clip ${clip.index}: ${fmtHype(hypeIn)} HYPE -> ${tok(received)} tokens (quote ${tok(clip.quoted)}, min ${tok(clip.minOut)}, impact ${clip.impactPct}%), buy ${bought.status}${clip.swapTx ? ` ${clip.swapTx}` : ''}, burn ${burned.status}${clip.burnTx ? ` ${clip.burnTx}` : ''}, supply ${tok(clip.supplyBefore)} -> ${tok(clip.supplyAfter)}${bought.dryRun ? ' (expected)' : ''}`,
    );
    if (!burnOk) {
      stopReason = `clip ${clip.index}: burn ${burned.status}: ${burned.reason ?? ''}`;
      if (!bought.dryRun) {
        await sendAlert(
          'buyback_burn',
          `${runId}:${clip.index}`,
          'error',
          `Bought ${tok(received)} tokens in ${clip.swapTx} but the burn ${burned.status}. The next live run burns them first.`,
        );
        break;
      }
    }
  }

  const spent = res.clips.filter((c) => c.status === 'simulated' || c.status === 'done' || c.status === 'burn_failed');
  res.hypeIn = spent.reduce((a, c) => a + c.hypeIn, 0n);
  res.tokensBurned = res.clips.reduce((a, c) => a + (c.burned ?? 0n), 0n);
  res.supplyAfter = supply;
  const allDone =
    spent.length === res.plan.length &&
    res.clips.every((c) => (c.status === 'simulated' || c.status === 'done') && c.burned !== null);
  if (spent.length === 0) {
    const first = res.clips[0];
    // An unreadable quote is not a failure of the run: nothing moved, the next scheduled run retries.
    res.status = !rpcStop && first && (first.status === 'failed' || first.status === 'refused') ? 'failed' : 'skipped';
    res.reason = stopReason ?? 'nothing bought';
  } else {
    res.status = allDone ? 'done' : 'partial';
    if (!allDone) res.reason = stopReason;
  }
  say(
    `total: ${fmtHype(res.hypeIn)} HYPE in, ${tok(res.tokensBurned)} tokens burned, supply ${tok(res.supplyBefore)} -> ${tok(res.supplyAfter)}${dryRun ? ' (expected)' : ''}${res.reason ? `; stopped: ${res.reason}` : ''}`,
  );

  const last = [...spent].reverse().find((c) => c.swapTx || c.burnTx) ?? spent[spent.length - 1];
  if (opts.publish !== false && spent.length > 0) {
    await safePublish('buyback', runId, {
      runId,
      source,
      hypeIn: hypeOrNull(res.hypeIn)!,
      tokensBurned: tokensOrNull(res.tokensBurned),
      swapTx: last?.swapTx ?? null,
      burnTx: last?.burnTx ?? null,
      dryRun: res.dryRun,
    });
  }
  log.info('buyback finished', { runId, source, status: res.status, hypeIn: res.hypeIn, burned: res.tokensBurned, dryRun });
  return res;
}

/**
 * Dry-run what-if with a simulated BUYBACK balance (--simulate-balance <hype>):
 * swaps the database for a scratch in-memory one holding only that balance,
 * runs the real job (real quotes, real send-function checks, simulated sends),
 * stores nothing and posts nothing. Refuses unless DRY_RUN is in force, KILL is
 * absent and the bot is not PAUSED. For CLI use: the process keeps the scratch
 * database afterwards.
 */
export async function simulateBuyback(balanceHype: string): Promise<BuybackResult | { refused: string }> {
  if (liveAllowedNow()) return { refused: 'DRY_RUN is false: --simulate-balance only runs in dry-run' };
  if (isKilled()) return { refused: 'KILL file present' };
  if (isPaused()) return { refused: 'PAUSED: no buybacks until /resume' };
  let amount: bigint;
  try {
    amount = parseEther(balanceHype);
  } catch {
    return { refused: `not a HYPE amount: ${balanceHype}` };
  }
  if (amount <= 0n) return { refused: 'the simulated balance must be above 0' };
  useTestDb();
  db()
    .prepare(
      `insert into collections (at, role, amount_wei, distribute_tx, collect_tx, dry_run, status, note) values (?, 'BUYBACK', ?, null, null, 1, 'simulated', ?)`,
    )
    .run(now(), amount.toString(), 'scratch database: simulated BUYBACK balance (--simulate-balance)');
  const res = await runBuyback({ source: 'buyback', runId: `simulate-${now()}`, publish: false });
  res.lines.unshift(`What-if with a simulated BUYBACK balance of ${balanceHype} HYPE (scratch database: nothing stored, nothing posted)`);
  return res;
}
