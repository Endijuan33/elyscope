/**
 * The dry-run report (phase 3a step 6): what the agent saw and would have done
 * in a time window, computed ONLY from the journal tables so every number can
 * be re-derived with SQL. Dry-run rows only (dry_run = 1).
 *
 *   signals seen     signals: scanned_at in the window, by on-chain status
 *   evaluated        distinct tokens in decisions in the window
 *   trades           trades with status 'simulated' in the window
 *   realized PnL     positions closed in the window: proceeds - cost (HYPE);
 *                    USD at the price recorded on each closing sale
 *   risk refusals    decisions stage 'risk', action 'refused', grouped by limit (riskKey)
 *   GitHub gate      decisions stage 'gate', by builder verdict: action 'skip' is a
 *                    refusal, action 'buy' with a size under 100% is a size cut;
 *                    counted as distinct tokens
 */
import { formatEther } from 'viem';
import { db, now } from '../db.js';
import { big } from './journal.js';
import { riskKey, stableReason } from './reasons.js';

export const GATE_VERDICTS = ['none', 'unknown', 'red_flag', 'weak'] as const;
export type GateVerdict = (typeof GATE_VERDICTS)[number];

export interface DryrunStats {
  from: number;
  to: number;
  generatedAt: number;
  signals: { total: number; pass: number; refused: number; skip: number; other: number };
  evaluatedTokens: number;
  waitingForBuilderTokens: number;
  buys: { count: number; tokens: number; hypeWei: bigint; usd: number | null };
  sells: { count: number; hypeWei: bigint };
  positions: { opened: number; closed: number; openNow: number };
  realized: { closed: number; pnlWei: bigint; usd: number | null; wins: number; losses: number };
  riskRefusals: Array<{ key: string; count: number; tokens: number; example: string }>;
  otherRefusals: Array<{ stage: string; reason: string; count: number }>;
  gate: Record<GateVerdict, { refused: number; cut: number }>;
  exits: Array<{ kind: string; count: number }>;
  trades: Array<{ at: number; token: string; side: string; amountIn: bigint; amountOut: bigint | null; status: string; usdPerHype: number | null }>;
}

/** The window is [from, to], both ends included. */
const WIN = 'dry_run = 1 and at >= ? and at <= ?';

export function dryrunStats(from: number, to: number): DryrunStats {
  const d = db();

  const signals = { total: 0, pass: 0, refused: 0, skip: 0, other: 0 };
  for (const r of d
    .prepare('select onchain_status s, count(*) n from signals where scanned_at >= ? and scanned_at <= ? group by onchain_status')
    .all(from, to) as Array<{ s: string; n: number }>) {
    signals.total += r.n;
    if (r.s === 'pass' || r.s === 'refused' || r.s === 'skip') signals[r.s] += r.n;
    else signals.other += r.n;
  }

  const evaluatedTokens = (
    d.prepare(`select count(distinct token) n from decisions where ${WIN} and token is not null and stage <> 'builders'`).get(from, to) as { n: number }
  ).n;
  const waitingForBuilderTokens = (
    d
      .prepare(
        `select count(distinct token) n from decisions where ${WIN} and stage = 'builder' and action = 'hold' and reason like 'waiting for the builder check%'`,
      )
      .get(from, to) as { n: number }
  ).n;

  const buyRows = d
    .prepare(`select token, amount_in, usd_per_hype from trades where ${WIN} and side = 'buy' and status = 'simulated'`)
    .all(from, to) as Array<{ token: string; amount_in: string; usd_per_hype: number | null }>;
  let buyUsd: number | null = 0;
  let buyWei = 0n;
  for (const r of buyRows) {
    buyWei += big(r.amount_in);
    buyUsd = buyUsd === null || r.usd_per_hype === null ? null : buyUsd + Number(formatEther(big(r.amount_in))) * r.usd_per_hype;
  }
  const sellRows = d
    .prepare(`select amount_out from trades where ${WIN} and side = 'sell' and status = 'simulated'`)
    .all(from, to) as Array<{ amount_out: string | null }>;

  const opened = (
    d.prepare('select count(*) n from positions where dry_run = 1 and opened_at >= ? and opened_at <= ?').get(from, to) as { n: number }
  ).n;
  const openNow = (d.prepare(`select count(*) n from positions where dry_run = 1 and status in ('open','parked')`).get() as { n: number }).n;
  const closedRows = d
    .prepare(
      `select id, cost_wei, proceeds_wei from positions where dry_run = 1 and status = 'closed' and closed_at >= ? and closed_at <= ?`,
    )
    .all(from, to) as Array<{ id: number; cost_wei: string; proceeds_wei: string }>;
  const lastSellUsd = d.prepare(`select usd_per_hype u from trades where position_id = ? and side = 'sell' order by id desc limit 1`);
  let pnlWei = 0n;
  let pnlUsd: number | null = 0;
  let wins = 0;
  let losses = 0;
  for (const p of closedRows) {
    const pnl = big(p.proceeds_wei) - big(p.cost_wei);
    pnlWei += pnl;
    if (pnl > 0n) wins += 1;
    if (pnl < 0n) losses += 1;
    const u = (lastSellUsd.get(p.id) as { u: number | null } | undefined)?.u ?? null;
    pnlUsd = pnlUsd === null || u === null ? null : pnlUsd + Number(formatEther(pnl)) * u;
  }

  const riskMap = new Map<string, { count: number; tokens: Set<string>; example: string }>();
  for (const r of d
    .prepare(`select token, reason from decisions where ${WIN} and stage = 'risk' and action = 'refused' order by id`)
    .all(from, to) as Array<{ token: string | null; reason: string }>) {
    const key = riskKey(r.reason) ?? 'other';
    const e = riskMap.get(key) ?? { count: 0, tokens: new Set<string>(), example: r.reason };
    e.count += 1;
    if (r.token) e.tokens.add(r.token);
    riskMap.set(key, e);
  }
  const riskRefusals = [...riskMap.entries()]
    .map(([key, e]) => ({ key, count: e.count, tokens: e.tokens.size, example: e.example }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const otherMap = new Map<string, { stage: string; reason: string; count: number }>();
  for (const r of d
    .prepare(`select stage, reason from decisions where ${WIN} and stage in ('post', 'send', 'exit') and action = 'refused' order by id`)
    .all(from, to) as Array<{ stage: string; reason: string }>) {
    const k = `${r.stage}|${stableReason(r.reason)}`;
    const e = otherMap.get(k) ?? { stage: r.stage, reason: r.reason, count: 0 };
    e.count += 1;
    otherMap.set(k, e);
  }
  const otherRefusals = [...otherMap.values()].sort(
    (a, b) => b.count - a.count || a.stage.localeCompare(b.stage) || a.reason.localeCompare(b.reason),
  );

  const gate = Object.fromEntries(GATE_VERDICTS.map((v) => [v, { refused: 0, cut: 0 }])) as DryrunStats['gate'];
  for (const v of GATE_VERDICTS) {
    gate[v].refused = (
      d
        .prepare(`select count(distinct token) n from decisions where ${WIN} and stage = 'gate' and action = 'skip' and builder_verdict = ?`)
        .get(from, to, v) as { n: number }
    ).n;
    gate[v].cut = (
      d
        .prepare(
          `select count(distinct token) n from decisions where ${WIN} and stage = 'gate' and action = 'buy' and builder_verdict = ?
             and json_extract(data_json, '$.cut') = 1`,
        )
        .get(from, to, v) as { n: number }
    ).n;
  }

  const exits = (
    d
      .prepare(
        `select coalesce(json_extract(data_json, '$.kind'), 'unknown') kind, count(*) n from decisions
         where ${WIN} and stage = 'exit' and action = 'sell' group by kind order by n desc, kind`,
      )
      .all(from, to) as Array<{ kind: string; n: number }>
  ).map((r) => ({ kind: r.kind, count: r.n }));

  const trades = (
    d
      .prepare(`select at, token, side, amount_in, amount_out, status, usd_per_hype from trades where ${WIN} order by at, id`)
      .all(from, to) as Array<{ at: number; token: string; side: string; amount_in: string; amount_out: string | null; status: string; usd_per_hype: number | null }>
  ).map((r) => ({
    at: r.at,
    token: r.token,
    side: r.side,
    amountIn: big(r.amount_in),
    amountOut: r.amount_out === null ? null : big(r.amount_out),
    status: r.status,
    usdPerHype: r.usd_per_hype,
  }));

  return {
    from,
    to,
    generatedAt: now(),
    signals,
    evaluatedTokens,
    waitingForBuilderTokens,
    buys: { count: buyRows.length, tokens: new Set(buyRows.map((r) => r.token)).size, hypeWei: buyWei, usd: buyUsd },
    sells: { count: sellRows.length, hypeWei: sellRows.reduce((a, r) => a + big(r.amount_out), 0n) },
    positions: { opened, closed: closedRows.length, openNow },
    realized: { closed: closedRows.length, pnlWei, usd: pnlUsd, wins, losses },
    riskRefusals,
    otherRefusals,
    gate,
    exits,
    trades,
  };
}

const iso = (sec: number): string => new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
const hype = (wei: bigint): string => `${formatEther(wei)} HYPE`;
const usd = (v: number | null): string => (v === null ? 'unknown' : `${v.toFixed(2)} USD`);
const cell = (s: string): string => s.replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
const short = (a: string): string => (a.length > 14 ? `${a.slice(0, 8)}...${a.slice(-4)}` : a);

export function renderDryrunReport(s: DryrunStats): string {
  const hours = Math.round(((s.to - s.from) / 3600) * 10) / 10;
  const L: string[] = [];
  L.push('# Elyscope dry-run report', '');
  L.push(
    `Window: ${iso(s.from)} to ${iso(s.to)} (${hours} h). Generated ${iso(s.generatedAt)} from the journal (signals, decisions, trades, positions). ` +
      'Dry-run rows only: no transaction was sent. PnL counts closed positions only (proceeds minus cost).',
    '',
  );
  L.push('## Summary', '', '| Item | Value |', '| --- | --- |');
  L.push(
    `| Signals seen | ${s.signals.total} (pass ${s.signals.pass}, refused ${s.signals.refused}, skip ${s.signals.skip}${s.signals.other ? `, other ${s.signals.other}` : ''}) |`,
  );
  L.push(`| Tokens the agent evaluated | ${s.evaluatedTokens} |`);
  L.push(`| Tokens that waited for the builder check | ${s.waitingForBuilderTokens} |`);
  L.push(`| Buys it would have made | ${s.buys.count} on ${s.buys.tokens} tokens, ${hype(s.buys.hypeWei)} (${usd(s.buys.usd)}) |`);
  L.push(`| Sells (exits) | ${s.sells.count}, ${hype(s.sells.hypeWei)} out |`);
  L.push(`| Positions opened / closed in the window / open now (parked included) | ${s.positions.opened} / ${s.positions.closed} / ${s.positions.openNow} |`);
  L.push(
    `| Simulated realized PnL | ${hype(s.realized.pnlWei)} (${usd(s.realized.usd)}) on ${s.realized.closed} closed: ${s.realized.wins} won, ${s.realized.losses} lost |`,
  );
  L.push('');

  L.push('## Refusals by risk limits', '');
  if (s.riskRefusals.length === 0) L.push('None in the window.');
  else {
    L.push('| Limit | Refusals | Tokens | Example reason |', '| --- | --- | --- | --- |');
    for (const r of s.riskRefusals) L.push(`| ${r.key} | ${r.count} | ${r.tokens} | ${cell(r.example)} |`);
  }
  L.push('');

  L.push('## GitHub / builder gate', '', 'Distinct tokens. A refusal means no buy; a size cut means a buy at a smaller size.', '');
  L.push('| Verdict | Refused | Size cut |', '| --- | --- | --- |');
  for (const v of GATE_VERDICTS) L.push(`| ${v} | ${s.gate[v].refused} | ${s.gate[v].cut} |`);
  L.push('');

  L.push('## Other refusals (call post, send, exit)', '');
  if (s.otherRefusals.length === 0) L.push('None in the window.');
  else {
    L.push('| Stage | Count | Reason |', '| --- | --- | --- |');
    for (const r of s.otherRefusals) L.push(`| ${r.stage} | ${r.count} | ${cell(r.reason)} |`);
  }
  L.push('');

  L.push('## Exits', '');
  if (s.exits.length === 0) L.push('None in the window.');
  else {
    L.push('| Rule | Sells |', '| --- | --- |');
    for (const e of s.exits) L.push(`| ${e.kind} | ${e.count} |`);
  }
  L.push('');

  L.push('## Trades it would have made', '');
  if (s.trades.length === 0) L.push('None in the window.');
  else {
    L.push('| Time | Token | Side | In | Out | Status |', '| --- | --- | --- | --- | --- | --- |');
    for (const t of s.trades.slice(0, 500)) {
      const unitIn = t.side === 'buy' ? 'HYPE' : 'tokens';
      const unitOut = t.side === 'buy' ? 'tokens' : 'HYPE';
      L.push(
        `| ${iso(t.at)} | ${short(t.token)} | ${t.side} | ${formatEther(t.amountIn)} ${unitIn} | ${t.amountOut === null ? 'unknown' : `${formatEther(t.amountOut)} ${unitOut}`} | ${t.status} |`,
      );
    }
    if (s.trades.length > 500) L.push('', `${s.trades.length - 500} more trades not listed.`);
  }
  L.push('');
  return L.join('\n');
}

export function buildDryrunReport(from: number, to: number): { stats: DryrunStats; markdown: string } {
  const stats = dryrunStats(from, to);
  return { stats, markdown: renderDryrunReport(stats) };
}
