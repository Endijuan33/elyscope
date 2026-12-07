/**
 * Plain words for visitors. Every stored reason a public page shows goes
 * through here first: journal codes, switch names, price sources, post ids
 * and inline transaction hashes never reach a page. A transaction hash is
 * served only as an explorer link next to the text (see txHashOf).
 *
 * Also collapses the agent's journal: one evaluation writes several steps
 * (on-chain, builder, gate, sizing, risk, post, send) at the same moment, and
 * the pages show it as one line per buy attempt. Only a confirmed (or, in test
 * mode, simulated) send is "Bought"; anything else is "Planned, not bought".
 *
 * Pure: no database, no config, no I/O.
 */
import { isTxHash, UNKNOWN } from '../posting/text.js';
import { publicText } from './sanitize.js';

/**
 * When the current exit rules started: 7 Dec 2026 13:12 UTC (owner change). Since then:
 * no stop loss, no trailing stop, no time stop, no liquidity break, never sell at a loss,
 * and at 3x take out the initial + 10% and keep the rest as a moonbag. Exits before this
 * followed the older rules (stop loss -35%, trailing stop, liquidity break).
 */
export const EXIT_RULES_SINCE = 1_796_649_120;

const TX_RE = /0x[0-9a-fA-F]{64}/g;

/** "4.95" from "4.95", "$4.95"; a plain USD amount for a sentence. */
const usd = (v: string): string => `$${v.replace(/\.00$/, '')}`;

function pctSize(pct: string): string {
  return pct === '50' ? 'half size' : `${pct}% size`;
}

function sizeWhy(verdict: string): string {
  if (verdict === 'none') return 'no GitHub link';
  if (verdict === 'unknown') return 'GitHub could not be read';
  if (verdict === 'weak') return 'weak builder';
  return `builder ${verdict}`;
}

/** "liquidity break", "stop loss -35%", "take profit 3x (the initial + 10%)": exit labels are already words. */
function exitLabel(label: string): string {
  return label.replace(/_/g, ' ').trim();
}

/** Signed HYPE amount as words: "a profit of 0.0336 HYPE", "a loss of 0.0497 HYPE". */
function realized(amount: string): string {
  const neg = amount.trim().startsWith('-');
  const abs = amount.trim().replace(/^[-+]/, '');
  if (!/[1-9]/.test(abs)) return 'at break-even';
  return `with a ${neg ? 'loss' : 'profit'} of ${abs} HYPE`;
}

type Rule = [RegExp, (m: RegExpExecArray, r: string) => string];

/**
 * Ordered rules, first match wins. Each turns one stored reason (scanner, agent journal,
 * send function, exit loop) into a short plain sentence.
 */
const RULES: Rule[] = [
  // --- the Builders List and the real-builder gate (before the generic rules: their reasons quote other words)
  [/^builders list: now (active|flagged|removed)(?::\s*(.+))?$/i, (m) => `now ${m[1]!.toLowerCase()}${m[2] ? `: ${scrub(m[2])}` : ''}`],
  [/^not bought: (.+)$/i, (m) => scrub(m[1]!)],
  [/^verified real builder(?::\s*(.+))?$/i, (m) => `verified real builder${m[1] ? `, ${scrub(m[1])}` : ''}`],

  // --- copy trading (src/agent/copy.ts): first, its reasons quote other rules' words
  [/^copy buy: following (\d+) top wallets?/i, (m) => `copy buy: following ${m[1]} top wallet${m[1] === '1' ? '' : 's'}`],
  [/^copy skip: (.+)$/i, (m) => `copy trade skipped, ${scrub(m[1]!)}`],

  // --- exits (sales and holds of open positions)
  [
    /^(?:pending sale confirmed \((.+?)\)|([^:;]+?)): (?:[^;]*; )?sold ([\d,.]+) tokens for ([\d,.]+|unknown) HYPE[^;]*(?:; closed, realized (-?[\d,.]+) HYPE)?/i,
    (m) => {
      const label = exitLabel(m[1] ?? m[2] ?? 'exit');
      const head = `${label}: sold ${m[3]} tokens for ${m[4]} HYPE`;
      return m[5] ? `${head}, closed ${realized(m[5])}` : head;
    },
  ],
  [/^([^:;]+?): sell refused: (.+)$/i, (m) => `${exitLabel(m[1]!)}: the sale was not sent, ${plainReason(m[2])}`],
  [/^([^:;]+?): approve refused/i, (m) => `${exitLabel(m[1]!)}: the approval for the sale was not sent`],
  [/^([^:;]+?): sell quote refused after the approval/i, (m) => `${exitLabel(m[1]!)}: the pool refused the sale after the approval`],
  [/^never sell at a loss: .*?(?:at ([\d.]+)x of entry|an unknown price)/i, (m) => (m[1] ? `holding: it never sells at a loss (now ${Number(m[1]).toFixed(2)}x of entry)` : 'holding: it never sells at a loss, and the sell price is unknown')],
  [/^holding at ([\d.]+)x/i, (m) => `holding at ${m[1]}x of entry`],
  [/^nothing is sellable yet/i, () => 'holding: nothing can be sold yet'],
  [/^sell quote unknown/i, () => 'holding: no sell price right now'],
  [/^nothing left to sell/i, () => 'nothing left to sell'],
  [/^finishing the exit started earlier/i, () => 'finishing a sale started earlier'],
  [/^pending (buy|sell) (?:the transaction )?(reverted on chain|got no receipt)/i, (m) => (m[2]!.startsWith('got') ? `the ${m[1]} got no receipt, treated as dropped` : `the ${m[1]} failed on chain`)],

  // --- buys that went out
  [/^(?:pending )?buy confirmed: ([\d,.]+) HYPE for ([\d,.]+|unknown) tokens/i, (m) => `bought ${m[1]} HYPE for ${m[2]} tokens`],
  [/^buy simulated[^:]*: ([\d,.]+) HYPE for ([\d,.]+|unknown) tokens/i, (m) => `test buy, nothing sent: ${m[1]} HYPE for ${m[2]} tokens`],
  [/^buy sent, no receipt yet/i, () => 'buy sent, waiting for the receipt'],

  // --- builder gate (before the generic "no GitHub" rule)
  [/red[_ ]flag/i, () => 'builder red flag'],
  [/^builder (none|unknown|weak): size cut to (\d+)%/i, (m) => `${pctSize(m[2]!)}, ${sizeWhy(m[1]!.toLowerCase())}`],
  [/^builder (ok|weak): full size/i, () => 'full size'],
  [/^builder (none|unknown): no buy while buyWithoutGithub is off/i, () => 'no GitHub'],
  [/^builder (ok|weak)(?: (\d+))? stored/i, (m) => `builder ${m[1]}${m[2] ? `, score ${m[2]}` : ''}`],
  [/^builder unknown stored/i, () => 'GitHub could not be read'],
  [/builder (verdict )?none|no github/i, () => 'no GitHub'],
  [/waiting for the builder check|builder check not stored/i, () => 'waiting for the GitHub check'],

  // --- scanner
  [/^(\d+) holders? \(< ?\d+\)/i, (m) => (m[1] === '0' ? 'no holders yet' : `only ${m[1]} holder${m[1] === '1' ? '' : 's'}`)],
  [/not in the montra api yet/i, () => 'not listed on Montra yet'],
  [/^bundles? (\d+(?:\.\d+)?)%/i, (m) => `bundled buys ${m[1]}%`],

  // --- on-chain step of the agent
  [/^on-chain pass, score (\d+)/i, (m) => `passed the on-chain checks, score ${m[1]}`],
  [/^on-chain (refused|skip)/i, () => 'did not pass the on-chain checks'],
  [/^on-chain (?:status is \w+|score (\d+) below the minimum (\d+))/i, (m) => (m[1] ? `on-chain score ${m[1]} is under the minimum of ${m[2]}` : 'did not pass the on-chain checks')],
  [/re-check failed/i, () => 'the re-check right before the buy failed'],

  // --- sizing
  [/^[\d.]+ HYPE \(([\d.]+) USD\): (\d+)% of the ([\d.]+) USD max per trade/i, (m) => `size ${usd(m[1]!)}, ${m[2]}% of the ${usd(m[3]!)} max`],
  [/^[\d.]+ HYPE \(([\d.]+) USD\): capped by the balance/i, (m) => `size ${usd(m[1]!)}, capped by the wallet balance`],
  [/^size cap (\d+)% \((\w+)\)/i, (m) => (m[1] === '100' ? 'full size' : `${pctSize(m[1]!)}, ${sizeWhy(m[2]!.toLowerCase())}`)],
  [/HYPE\/USD price unknown/i, () => 'HYPE price unknown, so no trade size'],
  [/(AGENT|wallet) balance unknown/i, () => 'wallet balance unknown'],
  [/gas price unknown/i, () => 'gas price unknown'],
  [/leaves nothing above the [\d.]+ HYPE gas reserve/i, () => 'not enough HYPE above the gas reserve'],
  [/^size ([\d.]+) USD is under the ([\d.]+) USD minimum/i, (m) => `size ${usd(m[1]!)} is under the ${usd(m[2]!)} minimum`],
  [/^size 0%/i, () => 'size 0%, no buy'],

  // --- risk limits
  [/max open positions \((\d+)\) reached/i, (m) => `already ${m[1]} open positions, the most allowed`],
  [/max trades per day \((\d+)\) reached/i, (m) => `already ${m[1]} buys today, the most allowed`],
  [/daily loss stop/i, () => 'daily loss stop reached'],
  [/drawdown stop/i, () => 'total drawdown stop reached, trading halted'],
  [/^PAUSED/, () => 'paused by the owner'],
  [/\bKILL\b/, () => 'trading stopped by the kill switch'],
  [/equity unknown/i, () => 'wallet value unknown, so the risk check could not run'],
  [/no capital recorded/i, () => 'no starting capital recorded'],

  // --- the call
  [/^call (posted before the buy|already posted)/i, () => 'call posted'],
  [/call for this token went out earlier and has expired/i, () => 'the call expired before the buy, one call per token'],
  [/^(call post failed|call not posted|the call was only printed)/i, () => 'the call could not be posted, so no buy'],

  // --- the send function and the chain
  [/buy quote (failed|error)/i, () => 'the pool gave no buy quote'],
  [/simulation reverted|gas estimate failed|would revert/i, () => 'the transaction would have failed on chain, so it was not sent'],
  [/reverted on chain/i, () => 'the transaction failed on chain'],
  [/minAmountOut is (looser than|above)/i, () => 'the price moved before sending, so it was not sent'],
  [/fresh quote (failed|returned zero)/i, () => 'no fresh price quote, so it was not sent'],
  [/^(send )?error:/i, () => 'the transaction could not be sent'],
  [/tokens received unknown/i, () => 'tokens received not known yet'],
  [/^sent, no receipt yet/i, () => 'sent, waiting for the receipt'],
];

/** Last-resort cleanup of a reason no rule matched: no hashes, no post ids, no switch names, no price sources. */
function scrub(r: string): string {
  return r
    .replace(/^(refused|skip(ped)?):\s*/i, '')
    .replace(/\s*\((?:tx )?0x[0-9a-fA-F]{64}\)/g, '')
    .replace(/,?\s*tx 0x[0-9a-fA-F]{64}/g, '')
    .replace(TX_RE, '')
    .replace(/\s*\(post \d+\)/gi, '')
    .replace(/;?\s*price [\d.]+ (?:USD\/HYPE )?from [^;]+/gi, '')
    .replace(/;?\s*scan \d+ s old[^;]*/gi, '')
    .replace(/\bbuyWithoutGithub\b/g, 'buying without GitHub')
    .replace(/\bnoGithubSizePct\b/g, 'the no-GitHub size')
    .replace(/\bweakBuilderSizePct\b/g, 'the weak builder size')
    .replace(/\bminAmountOut\b/g, 'the minimum amount out')
    .replace(/\bdry[_ -]?run\b/gi, 'test mode')
    .replace(/_/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[;,:\s]+|[;,:\s]+$/g, '')
    .trim();
}

/** A stored reason in plain words for a visitor: no switch names, no internal codes, no inline hashes. */
export function plainReason(reason: unknown): string {
  const r = publicText(reason, 600) ?? '';
  if (!r) return UNKNOWN;
  const body = r.replace(/^(refused|skip(ped)?):\s*/i, '');
  for (const [re, fn] of RULES) {
    const m = re.exec(body);
    if (m) return fn(m, body);
  }
  return scrub(body) || UNKNOWN;
}

/** A trade note ("size cap 50% (none), price 60.53 from ...; gas fee unknown") as plain words, or null. */
export function plainNote(note: unknown): string | null {
  const r = publicText(note, 600);
  if (!r) return null;
  const parts = r
    .split(/;\s*/)
    .map((p) => plainReason(p))
    .filter((p) => p && p !== UNKNOWN);
  const out = [...new Set(parts)].join(', ');
  return out || null;
}

/**
 * Why a closed position closed, in plain words for a visitor: "Took profit at 3x,
 * moonbag kept", "Sold under old rules: stop loss -35%", ... `closedAt` tells
 * whether the exit ran under the older exit rules (before EXIT_RULES_SINCE).
 */
export function plainExitReason(exitReason: unknown, closedAt: number | null, moonbag: boolean): string {
  const r = (publicText(exitReason, 300) ?? '').trim();
  const old = typeof closedAt === 'number' && closedAt < EXIT_RULES_SINCE;
  if (/^void:/i.test(r)) return 'The buy failed on chain, only the gas was spent';
  if (/^proceeds unknown/i.test(r)) return 'Sold, the amount received is still being checked';
  const tp = /take profit (\d+(?:\.\d+)?)x/i.exec(r);
  if (tp) return `Took profit at ${tp[1]}x${moonbag || /moonbag kept/i.test(r) ? ', moonbag kept' : ''}`;
  let what: string | null = null;
  const stop = /stop loss (-?\d+(?:\.\d+)?)%/i.exec(r);
  if (stop) what = `stop loss at ${stop[1]}%`;
  else if (/stop loss/i.test(r)) what = 'stop loss';
  else if (/trailing stop/i.test(r)) what = 'trailing stop';
  else if (/time stop/i.test(r)) what = 'time limit';
  else if (/liquidity break/i.test(r)) what = 'the pool could not take a bigger sale';
  if (old) return what ? `Sold under old rules: ${what}` : 'Sold under old rules';
  if (what) return `Sold: ${what}`;
  const rest = r ? scrub(r.replace(/,?\s*moonbag kept:.*$/i, '')) : '';
  return rest ? `Sold: ${rest}` : 'Sold';
}

/** The first transaction hash in the journal data (data_json.txHash), else in the reason text, or null. */
export function txHashOf(dataJson: unknown, reason: unknown): string | null {
  try {
    const d = typeof dataJson === 'string' ? (JSON.parse(dataJson) as unknown) : null;
    const h = d && typeof d === 'object' ? (d as { txHash?: unknown }).txHash : null;
    if (isTxHash(h)) return h.toLowerCase();
  } catch {
    // not JSON: fall back to the reason
  }
  const m = typeof reason === 'string' ? /0x[0-9a-fA-F]{64}/.exec(reason) : null;
  return m ? m[0].toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// the journal, one line per buy attempt

export interface JournalRow {
  id: number;
  at: number;
  token: string | null;
  action: string;
  stage: string;
  reason: string;
  dry_run: number;
  size_wei: string | null;
  size_usd: number | null;
  data_json: string | null;
}

export type JournalKind =
  | 'bought'
  | 'buy_sent'
  | 'planned'
  | 'not_bought'
  | 'waiting'
  | 'buy_failed'
  | 'sold'
  | 'holding'
  | 'parked'
  | 'sale_not_sent'
  | 'stopped'
  | 'builders';

export interface JournalEntry {
  /** The newest journal id of this line (pagination: ask for before = minId). */
  id: number;
  minId: number;
  at: number;
  token: string | null;
  dryRun: boolean;
  kind: JournalKind;
  /** "Bought", "Planned, not bought", "Sold", ... */
  label: string;
  /** The plain sentence after the label. */
  text: string;
  sizeWei: string | null;
  sizeUsd: number | null;
  txHash: string | null;
  /** An exit made before EXIT_RULES_SINCE, under the older exit rules. */
  oldRules: boolean;
}

const BOUGHT_RE = /^(pending )?buy confirmed|^buy simulated/i;

/** "Copy buy, following 2 top wallets: " when the evaluation was a copy buy (src/agent/copy.ts), else "". */
function copyPrefix(steps: JournalRow[]): string {
  const step = steps.find((s) => s.stage === 'copy');
  const m = step ? /^copy buy: following (\d+) top wallets?/i.exec(step.reason) : null;
  if (!m || steps[0]!.stage === 'copy') return '';
  return `Copy buy, following ${m[1]} top wallet${m[1] === '1' ? '' : 's'}: `;
}

function entryOf(steps: JournalRow[]): JournalEntry {
  const e = journalEntryOf(steps);
  const prefix = copyPrefix(steps);
  return prefix ? { ...e, text: `${prefix}${e.text}` } : e;
}

function journalEntryOf(steps: JournalRow[]): JournalEntry {
  // steps are newest first; the final step decides the line.
  const final = steps[0]!;
  const first = steps[steps.length - 1]!;
  const sized = steps.find((s) => s.size_wei !== null);
  const base = {
    id: final.id,
    minId: first.id,
    at: final.at,
    token: final.token,
    dryRun: final.dry_run === 1,
    sizeWei: sized?.size_wei ?? null,
    sizeUsd: typeof sized?.size_usd === 'number' ? sized.size_usd : null,
    txHash: null as string | null,
    oldRules: false,
  };
  const plain = plainReason(final.reason);

  // A Builders List status change (src/builder/list.ts): its own plain line.
  if (final.stage === 'builders') return { ...base, kind: 'builders', label: 'Builders List', text: plain };
  if (final.token === null) return { ...base, kind: 'stopped', label: 'Agent', text: plain };

  if (final.stage === 'exit') {
    const old = final.at < EXIT_RULES_SINCE;
    const tx = txHashOf(final.data_json, final.reason);
    if (final.action === 'sell') return { ...base, kind: 'sold', label: 'Sold', text: plain, txHash: tx, oldRules: old };
    if (final.action === 'refused') return { ...base, kind: 'sale_not_sent', label: 'Sale not sent', text: plain, oldRules: old };
    if (/^parked after /i.test(final.reason)) return { ...base, kind: 'parked', label: 'Parked', text: plain.replace(/^parked /i, ''), oldRules: false };
    return { ...base, kind: 'holding', label: 'Holding', text: plain.replace(/^holding(:\s*|\s+)/i, ''), oldRules: old };
  }

  if (final.stage === 'send' && final.action === 'buy' && BOUGHT_RE.test(final.reason)) {
    const gate = steps.find((s) => s.stage === 'gate' && s.action === 'buy');
    const size = gate ? plainReason(gate.reason) : null;
    const bought = plain.replace(/^bought /, '');
    return { ...base, kind: 'bought', label: 'Bought', text: size && size !== UNKNOWN ? `${bought}, ${size}` : bought, txHash: txHashOf(final.data_json, final.reason) };
  }
  if (final.stage === 'send' && final.action === 'buy') {
    return { ...base, kind: 'buy_sent', label: 'Buy sent', text: 'waiting for the receipt', txHash: txHashOf(final.data_json, final.reason) };
  }
  if (final.stage === 'send' && final.action === 'refused' && /^pending buy/i.test(final.reason)) {
    return { ...base, kind: 'buy_failed', label: 'Buy failed', text: plain, txHash: txHashOf(final.data_json, final.reason) };
  }
  if (final.action === 'hold') return { ...base, kind: 'waiting', label: 'Not bought yet', text: plain };
  // Every other attempt ended before a confirmed send: planned (the gate said buy) or not bought.
  const planned = steps.some((s) => s.action === 'buy');
  return { ...base, kind: planned ? 'planned' : 'not_bought', label: planned ? 'Planned, not bought' : 'Not bought', text: plain };
}

/**
 * Collapses journal rows (newest first) into one line per evaluation: the steps one
 * evaluation wrote share the token, the time and the mode. Each exit step is its own line.
 */
export function collapseJournal(rows: JournalRow[]): JournalEntry[] {
  const out: JournalEntry[] = [];
  let group: JournalRow[] = [];
  const same = (a: JournalRow, b: JournalRow): boolean =>
    a.stage !== 'exit' && b.stage !== 'exit' && a.stage !== 'builders' && b.stage !== 'builders' && a.token !== null && a.token === b.token && a.at === b.at && a.dry_run === b.dry_run;
  for (const r of rows) {
    if (group.length && !same(group[group.length - 1]!, r)) {
      out.push(entryOf(group));
      group = [];
    }
    group.push(r);
  }
  if (group.length) out.push(entryOf(group));
  return out;
}
