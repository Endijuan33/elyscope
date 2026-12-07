import { describe, expect, it } from 'vitest';
import {
  BUTTON,
  buttonsToPlain,
  FOOTER,
  fitX,
  formatAlert,
  formatBuyback,
  formatCall,
  formatExit,
  formatRecap,
  formatSettlement,
  formatSignal,
  htmlToPlain,
  TG_FOOTER,
  type Formatted,
} from '../../src/posting/format.js';
import { extractNumbers, scanPoolId, signalView } from '../../src/posting/signal-view.js';
import {
  cleanText,
  fmtDecimal,
  fmtPct,
  fmtUsd,
  hasDashes,
  hasLink,
  noDashes,
  safeGithubUrl,
  safeName,
  xLength,
} from '../../src/posting/text.js';
import type { InlineKeyboard } from '../../src/posting/telegram.js';
import type { CallPayload } from '../../src/posting/types.js';
import { DASHES, EM_DASH, EN_DASH, POOL, sampleRows, T } from './fixtures.js';

const ctx = { siteUrl: 'https://elyscope.fun' };
const rows = sampleRows(1_796_589_747);
const DEX_GOOD = `https://dexscreener.com/elysium/${POOL.good}`;
const MONTRA_GOOD = `https://montramarkets.xyz/token/${T.good}`;
const GITHUB_GOOD = 'https://github.com/zelysium-labs/zelysium-protocol';
const TERMINAL = 'https://elyscope.fun/terminal';

/** The buttons as [label, url] rows. */
const rowsOf = (m: InlineKeyboard | null): Array<Array<[string, string]>> =>
  (m?.inline_keyboard ?? []).map((r) => r.map((b) => [b.text, b.url] as [string, string]));
const urlsOf = (m: InlineKeyboard | null): string[] => rowsOf(m).flat().map(([, u]) => u);

function expectClean(f: Formatted): void {
  for (const text of [f.telegram, f.x ?? '', f.xReply ?? '', ...rowsOf(f.buttons).flat().flat()]) {
    expect(text).not.toMatch(DASHES);
    expect(text.toLowerCase()).not.toContain('buy now');
  }
  // Links live in the buttons: only https, never a link in a token-message text.
  for (const u of urlsOf(f.buttons)) expect(u).toMatch(/^https:\/\//);
  if (f.x !== null) {
    expect(xLength(f.x)).toBeLessThanOrEqual(280);
    expect(hasLink(f.x)).toBe(false);
  }
  // The reply carries the links; X counts each one as 23 characters.
  if (f.xReply !== null) expect(xLength(f.xReply)).toBeLessThanOrEqual(280);
}

describe('text helpers', () => {
  it('removes em and en dashes', () => {
    expect(noDashes(`a ${EM_DASH} b`)).toBe('a, b');
    expect(noDashes(`1${EN_DASH}2 days`)).toBe('1-2 days');
    expect(noDashes(`score${EM_DASH}${EM_DASH}high`)).toBe('score, high');
    expect(hasDashes(noDashes(`x ${EN_DASH} y ${EM_DASH} z`))).toBe(false);
  });

  it('formats decimals without floats or exponents, unknown stays unknown', () => {
    expect(fmtDecimal('1234567.891234')).toBe('1,234,567.8912');
    expect(fmtDecimal('0.000012345')).toBe('0.0000123');
    expect(fmtDecimal('0.16')).toBe('0.16');
    expect(fmtDecimal('-0.050')).toBe('-0.05');
    expect(fmtDecimal(31.2, 1)).toBe('31.2');
    expect(fmtDecimal(null)).toBe('unknown');
    expect(fmtDecimal('1e5')).toBe('unknown');
    expect(fmtPct(31.25)).toBe('31.3%');
    expect(fmtPct(-35, 1, true)).toBe('-35%');
    expect(fmtPct(12.5, 1, true)).toBe('+12.5%');
    expect(fmtUsd(1234.5)).toBe('$1,234.50');
    expect(fmtUsd(0.01234)).toBe('$0.0123');
    expect(fmtUsd(null)).toBe('unknown');
  });

  it('only links plain github repositories', () => {
    expect(safeGithubUrl('https://github.com/foo/bar')).toBe('https://github.com/foo/bar');
    expect(safeGithubUrl('https://github.com/foo/bar.git')).toBe('https://github.com/foo/bar');
    expect(safeGithubUrl('https://github.com/foo/bar/tree/main/src')).toBe('https://github.com/foo/bar');
    expect(safeGithubUrl('javascript:alert(1)')).toBeNull();
    expect(safeGithubUrl('https://github.com.evil.io/foo/bar')).toBeNull();
    expect(safeGithubUrl('https://gitlab.com/foo/bar')).toBeNull();
  });

  it('cleans names from launch metadata: no tags survive escaping, no mentions, no domains, no bidi', () => {
    const n = safeName(rows.nasty.name, 60)!;
    expect(n).not.toContain('@');
    expect(n).toContain('scam[.]io');
    expect(n).not.toMatch(new RegExp('[\u202a-\u202e]', 'u'));
    expect(cleanText('a\nb\tc')).toBe('a b c');
  });

  it('counts X length with the weighted rule', () => {
    expect(xLength('abc')).toBe(3);
    expect(xLength(String.fromCodePoint(0x1f600))).toBe(2);
    // A link counts 23 whatever its length (X wraps it in t.co).
    expect(xLength(`DexScreener: ${DEX_GOOD}`)).toBe(13 + 23);
    expect(xLength('a http://x.io b')).toBe(4 + 23);
  });

  it('fitX drops optional lines first and never exceeds 280', () => {
    const long = 'x'.repeat(300);
    const out = fitX([
      { text: 'Title', drop: 0 },
      { text: long, drop: 2 },
      { text: 'Keep me', drop: 0 },
    ]);
    expect(out).toBe('Title\nKeep me');
    const forced = fitX([{ text: 'y'.repeat(400), drop: 0 }]);
    expect(xLength(forced)).toBeLessThanOrEqual(280);
  });
});

describe('signal numbers', () => {
  it('reads holders, top 10, creator and liquidity from checks_json and raw_json', () => {
    const n = extractNumbers(rows.good.checks_json, rows.good.raw_json);
    expect(n).toEqual({ holders: 34, top10Pct: 31.2, creatorPct: 2.1, liquidityUsd: 1234.56, marketCapUsd: null, liquidityHype: '19.7' });
  });

  it('leaves what it cannot find as null, never 0: left out on Telegram, "unknown" on X', () => {
    const n = extractNumbers('{}', '{}');
    expect(n).toEqual({ holders: null, top10Pct: null, creatorPct: null, liquidityUsd: null, marketCapUsd: null, liquidityHype: null });
    const f = formatSignal(signalView({ ...rows.good, checks_json: '{}', raw_json: '{}' }), ctx);
    for (const word of ['Holders', 'Top 10', 'Creator', 'Liquidity', 'Market cap', 'Launch age']) expect(f.telegram).not.toContain(word);
    expect(f.telegram).not.toMatch(/\b0 holders|\$0\.00/);
    expect(f.x).toContain('holders unknown, top 10 unknown, creator unknown, liquidity unknown');
  });
});

describe('signal pool id', () => {
  it('is the pool id the scan read on chain, lowercased; anything else stays null', () => {
    expect(signalView(rows.good).poolId).toBe(POOL.good);
    expect(scanPoolId(JSON.stringify({ pool: { poolId: `0x${POOL.good.slice(2).toUpperCase()}` } }))).toBe(POOL.good);
    expect(signalView(rows.noGithub).poolId).toBeNull(); // an older row with none stored
    expect(signalView(rows.nasty).poolId).toBeNull(); // a malformed one
    const none = ['{}', 'not json', '{"pool":null}', '{"pool":{"poolId":12}}', JSON.stringify({ poolId: POOL.good }), JSON.stringify({ pool: { poolId: T.good } })];
    for (const raw of none) expect(scanPoolId(raw), raw).toBeNull();
  });
});

describe('formatSignal', () => {
  it('a builder ok signal: every field the spec asks for', () => {
    const f = formatSignal(signalView(rows.good), ctx);
    const t = f.telegram;
    expect(t).toContain('<b>Signal: Zelysium ($ZELYSIUM)</b>');
    expect(t.split('\n')[0]).toMatch(/^\S+ <b>Signal: /); // one small marker in front of the title
    expect(t).toContain(`<code>${T.good}</code>`); // tap to copy
    expect(t).toContain('On-chain: pass, score 84/100');
    expect(t).toContain('Builder: ok, score 72/100');
    expect(t).toContain('4 contributors, commits over 3 months');
    expect(t).toContain('repo created 5 months before launch');
    expect(t).not.toContain('CI passing'); // only 1-2 builder reasons
    expect(t).toContain('Holders 34 | Top 10 31.2% | Creator 2.1%\nLiquidity $1,234.56');
    expect(t).not.toContain('• 34 holders'); // a reason that only repeats a fact line is left out
    expect(t).toContain('no bundled buys in the first blocks');
    expect(t).toContain('sell quote ok for 0.16 HYPE');
    expect(t).toContain('fee tier 3%');
    expect(t).toContain('Repo: <code>zelysium-labs/zelysium-protocol</code>');
    expect(t).not.toContain('<a href'); // the links are buttons
    expect(t.endsWith(`<i>${TG_FOOTER}</i>`)).toBe(true);
    expect(rowsOf(f.buttons)).toEqual([
      [
        [BUTTON.dexscreener, DEX_GOOD],
        [BUTTON.montra, MONTRA_GOOD],
      ],
      [[BUTTON.github, GITHUB_GOOD]],
      [[BUTTON.terminal, TERMINAL]],
    ]);
    expect(f.x).toContain('Signal: Zelysium ($ZELYSIUM)');
    expect(f.x).toContain(`CA: ${T.good}`);
    expect(f.x).toContain('Builder ok, score 72/100');
    expect(f.x).toContain(FOOTER);
    expect(f.xReply).toContain(`https://montramarkets.xyz/token/${T.good}`);
    expect(f.xReply).toContain(DEX_GOOD);
    expect(f.xReply).toContain('https://github.com/zelysium-labs/zelysium-protocol');
    expectClean(f);
  });

  it('DexScreener: first button on Telegram, on X in the reply, never in the main post', () => {
    const f = formatSignal(signalView(rows.good), ctx);
    expect(f.buttons!.inline_keyboard[0]![0]).toEqual({ text: BUTTON.dexscreener, url: DEX_GOOD });
    expect(f.x!.toLowerCase()).not.toContain('dexscreener');
    expect(f.xReply!.split('\n')).toEqual([
      `Montra: https://montramarkets.xyz/token/${T.good}`,
      `DexScreener: ${DEX_GOOD}`,
      'GitHub: https://github.com/zelysium-labs/zelysium-protocol',
      'All signals: https://elyscope.fun/signals',
    ]);
    expectClean(f);
  });

  it('no stored pool id, or a malformed one: no DexScreener link anywhere, the rest unchanged', () => {
    for (const row of [rows.noGithub, rows.nasty, { ...rows.good, raw_json: '{}' }, { ...rows.good, raw_json: 'not json' }]) {
      const f = formatSignal(signalView(row), ctx);
      const all = [f.telegram, f.x ?? '', f.xReply ?? '', ...urlsOf(f.buttons), ...rowsOf(f.buttons).flat().map(([l]) => l)];
      for (const text of all) expect(text.toLowerCase(), row.token).not.toContain('dexscreener');
      expect(f.buttons!.inline_keyboard[0]).toEqual([{ text: BUTTON.montra, url: `https://montramarkets.xyz/token/${row.token}` }]);
      expect(f.buttons!.inline_keyboard.at(-1)).toEqual([{ text: BUTTON.terminal, url: TERMINAL }]);
      expect(f.xReply).toContain(`Montra: https://montramarkets.xyz/token/${row.token}`);
      expectClean(f);
    }
  });

  it('the project X profile and the launch age when the poster knows them', () => {
    const f = formatSignal(signalView({ ...rows.good, raw_json: JSON.stringify({ ...JSON.parse(rows.good.raw_json), card: { marketCapUsd: 5321.5 } }) }), ctx, {
      xUrl: 'https://twitter.com/Zelysium_HQ?s=20',
      launchAgeSec: 3 * 3600 + 125,
    });
    expect(f.telegram).toContain('Market cap at scan: $5,321.50\nLaunch age: 3 h 2 min\nHolders 34');
    expect(f.buttons!.inline_keyboard[1]).toEqual([
      { text: BUTTON.github, url: GITHUB_GOOD },
      { text: BUTTON.x, url: 'https://x.com/Zelysium_HQ' },
    ]);
    // Only a real profile link becomes a button.
    for (const bad of ['https://x.com/i/status/1', 'javascript:alert(1)', 'https://evil.example/x.com/a', 'http://x.com/abc']) {
      const g = formatSignal(signalView(rows.good), ctx, { xUrl: bad });
      expect(urlsOf(g.buttons).some((u) => u.includes('x.com/')), bad).toBe(false);
    }
  });

  it('the X reply stays inside 280 with every link at its longest: X counts each link as 23', () => {
    const longRepo = `https://github.com/${'a'.repeat(39)}/${'b'.repeat(100)}`;
    const f = formatSignal(signalView({ ...rows.good, github_url: longRepo }), { siteUrl: `https://${'s'.repeat(200)}.example` });
    expect(f.xReply!.split('\n').map((l) => l.split(': ')[0])).toEqual(['Montra', 'DexScreener', 'GitHub', 'All signals']);
    expect(xLength(f.xReply!)).toBe(8 + 13 + 8 + 13 + 4 * 23 + 3); // labels, four links, three line breaks
  });

  it('no GitHub: says "no builder evidence" clearly and still posts', () => {
    const f = formatSignal(signalView(rows.noGithub), ctx);
    expect(f.telegram).toContain('<b>Builder: no builder evidence</b>');
    expect(f.telegram).toContain('No GitHub link was found for this project.');
    expect(f.telegram).not.toContain('Repo:');
    expect(rowsOf(f.buttons).flat().map(([l]) => l)).not.toContain(BUTTON.github);
    expect(f.telegram).toContain('Liquidity 19.7 HYPE');
    expect(f.x).toContain('No builder evidence (no GitHub found)');
    expect(f.xReply).not.toContain('github.com');
    expectClean(f);
  });

  it('red flag: shown clearly, with the reason, in both channels', () => {
    const f = formatSignal(signalView(rows.redFlag), ctx);
    expect(f.telegram).toContain('<b>Builder red flag, score 12/100</b>');
    expect(f.telegram).toContain(String.fromCodePoint(0x26a0));
    expect(f.telegram).toContain('repo forked yesterday, one commit');
    expect(f.telegram).toContain('22 holders, just above the minimum'); // the stored em dash is gone
    expect(f.x).toContain('Builder red flag, score 12/100');
    expect(f.x).toContain('repo forked yesterday, one commit');
    expectClean(f);
  });

  it('unknown builder result is labelled unknown, numbers it cannot find are unknown', () => {
    const f = formatSignal(signalView(rows.unknown), ctx);
    expect(f.telegram).toContain('<b>Builder: unknown</b>');
    expect(f.telegram).toContain('github api failed: 502');
    expect(f.telegram).not.toContain('Liquidity'); // unknown: left out
    expect(f.x).toContain('liquidity unknown');
    expectClean(f);
  });

  it('escapes everything that came from the launch metadata', () => {
    const f = formatSignal(signalView(rows.nasty), ctx);
    expect(f.telegram).not.toContain('<script>');
    expect(f.telegram).not.toContain('<i>SCAM');
    expect(f.telegram).toContain('&lt;b&gt;FREE&lt;/b&gt;');
    expect(f.telegram).not.toContain('@scamchannel');
    expect(f.telegram).not.toContain('javascript:');
    expect(f.telegram).toContain('see evil[.]example/x for details'); // reasons are defanged, never clickable
    expect(f.telegram).not.toContain('https://evil.example');
    expect(f.x).not.toContain('https://evil.example');
    expectClean(f);
  });

  it('prints readable plain text and the buttons for POST_DRY_RUN', () => {
    const f = formatSignal(signalView(rows.good), ctx);
    const plain = htmlToPlain(f.telegram);
    expect(plain).not.toMatch(/<\/?(b|i|code|a)\b/);
    expect(plain).toContain('Repo: zelysium-labs/zelysium-protocol');
    expect(buttonsToPlain(f.buttons).split('\n')).toEqual([
      `[ ${BUTTON.dexscreener} (${DEX_GOOD}) | ${BUTTON.montra} (${MONTRA_GOOD}) ]`,
      `[ ${BUTTON.github} (${GITHUB_GOOD}) ]`,
      `[ ${BUTTON.terminal} (${TERMINAL}) ]`,
    ]);
    expect(buttonsToPlain(null)).toBe('');
  });
});

const call: CallPayload = {
  token: T.good,
  symbol: 'ZELYSIUM',
  name: 'Zelysium',
  sizeHype: '0.16',
  sizeUsd: 10.03,
  onchainScore: 84,
  builderScore: 72,
  builderVerdict: 'ok',
  githubUrl: 'https://github.com/zelysium-labs/zelysium-protocol',
  dryRun: true,
};

describe('the other formatters', () => {
  it('call: says the agent is buying, with size, scores, verdict and the dry-run note', () => {
    const f = formatCall(call, ctx);
    expect(f.telegram).toContain('<b>Call: the agent is buying Zelysium ($ZELYSIUM)</b>');
    expect(f.telegram).toContain('Size: 0.16 HYPE (about $10.03)');
    expect(f.telegram).toContain('On-chain score: 84/100');
    expect(f.telegram).toContain('Builder: ok, score 72/100');
    expect(f.telegram).toContain('Dry run: simulated trade, no transaction is sent.');
    expect(f.x).toContain('On-chain 84/100, builder ok 72/100');
    expect(f.xReply).toContain('https://elyscope.fun');
    expectClean(f);
    const none = formatCall({ ...call, builderVerdict: 'none', builderScore: null, githubUrl: null, dryRun: false }, ctx);
    expect(none.telegram).toContain('Builder: no builder evidence');
    expect(none.telegram).not.toContain('Dry run');
    expectClean(none);
  });

  it('exit: reason, amounts, realized PnL, tx link', () => {
    const f = formatExit({
      positionId: 7,
      token: T.good,
      symbol: 'ZELYSIUM',
      reason: 'stop loss -35%',
      soldTokens: '3785000.5',
      proceedsHype: '0.104',
      pnlHype: '-0.056',
      pnlPct: -35,
      txHash: `0x${'ab'.repeat(32)}`,
      dryRun: false,
    });
    expect(f.telegram).toContain('<b>Exit: $ZELYSIUM, stop loss -35%</b>');
    expect(f.telegram).toContain('Sold 3,785,000.5 tokens for 0.104 HYPE');
    expect(f.telegram).toContain('Realized PnL: -0.056 HYPE (-35%)');
    expect(f.telegram).toContain(`https://elysium.kinetiq.xyz/explorer/tx/0x${'ab'.repeat(32)}`);
    expect(f.x).toBeNull();
    expectClean(f);
    const partial = formatExit({ positionId: 8, token: T.good, symbol: null, reason: 'take profit 2x (50%)', soldTokens: '10', proceedsHype: null, pnlHype: null, pnlPct: null, txHash: null, dryRun: true });
    expect(partial.telegram).toContain('for unknown HYPE');
    expect(partial.telegram).not.toContain('Realized PnL');
    expect(partial.telegram).toContain('Dry run');
  });

  it('buyback: both tx hashes', () => {
    const f = formatBuyback({ runId: 'r1', source: 'buyback', hypeIn: '0.5', tokensBurned: '1234567.89', swapTx: `0x${'11'.repeat(32)}`, burnTx: `0x${'22'.repeat(32)}`, dryRun: false });
    expect(f.telegram).toContain('Spent 0.5 HYPE, burned 1,234,567.89 $ESCOPE');
    expect(f.telegram).toContain(`tx/0x${'11'.repeat(32)}`);
    expect(f.telegram).toContain(`tx/0x${'22'.repeat(32)}`);
    expectClean(f);
  });

  it('settlement: settle, roll and skip, with the configured split', () => {
    const split = { buybackPct: 60, costsPct: 10, staysPct: 30 };
    const settle = formatSettlement(
      { settlementId: 3, week: '2026-W49', action: 'settle', profitHype: '0.96', buybackHype: '0.576', costsHype: '0.096', staysHype: '0.288', reason: 'profit above the high-water mark', txs: [`0x${'33'.repeat(32)}`], dryRun: false },
      split,
    );
    expect(settle.telegram).toContain('60% buyback and burn: 0.576 HYPE');
    expect(settle.telegram).toContain('10% running costs: 0.096 HYPE');
    expect(settle.telegram).toContain('30% stays in the agent wallet: 0.288 HYPE');
    const roll = formatSettlement({ settlementId: 4, week: '2026-W50', action: 'roll', profitHype: '0.2', buybackHype: null, costsHype: null, staysHype: null, reason: `under $20 ${EM_DASH} rolls over`, txs: [], dryRun: true }, split);
    expect(roll.telegram).toContain('the profit rolls over to next week');
    expect(roll.telegram).not.toMatch(DASHES);
    const skip = formatSettlement({ settlementId: 5, week: '2026-W51', action: 'skip', profitHype: null, buybackHype: null, costsHype: null, staysHype: null, reason: 'open positions', txs: [], dryRun: true }, split);
    expect(skip.telegram).toContain('skipped');
    expect(skip.telegram).toContain('open positions');
    for (const f of [settle, roll, skip]) expectClean(f);
  });

  it('recap: numbers from the payload only, link only in the X reply', () => {
    const f = formatRecap(
      { week: '2026-W49', trades: 7, winRatePct: 57.14, realizedHype: '0.42', realizedUsd: 26.1, feesInHype: '0.8', burnedWeek: '1234567', burnedTotal: '9876543', walletValueHype: '2.1', nextSettlement: 'Sun 20:00 (Tunis)' },
      ctx,
    );
    expect(f.telegram).toContain('Trades: 7, win rate 57%');
    expect(f.telegram).toContain('Realized profit: +0.42 HYPE ($26.10)');
    expect(f.telegram).toContain('$ESCOPE burned: 1,234,567 this week, 9,876,543 in total');
    expect(f.x).toContain('Weekly recap, week 2026-W49');
    expect(f.xReply).toBe('Live terminal: https://elyscope.fun');
    expectClean(f);
    const empty = formatRecap({ week: 'W', trades: 0, winRatePct: null, realizedHype: null, realizedUsd: null, feesInHype: null, burnedWeek: null, burnedTotal: null, walletValueHype: null, nextSettlement: '' }, ctx);
    expect(empty.telegram).toContain('win rate unknown');
    expect(empty.telegram).toContain('Wallet value: unknown HYPE');
  });

  it('alert: escaped, multi-line, no X', () => {
    const f = formatAlert({ level: 'error', message: `KILL tripped <drawdown>\nline two ${EM_DASH} ok` });
    expect(f.telegram).toContain('<b>Elyscope alert (error)</b>');
    expect(f.telegram).toContain('KILL tripped &lt;drawdown&gt;\nline two, ok');
    expect(f.x).toBeNull();
    expectClean(f);
  });
});
