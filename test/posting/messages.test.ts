/**
 * The bot messages for people who trade along: the call, the exit (take profit
 * with a moonbag, partial, plain exits) and the token buttons under them; the
 * terminal button on the other public kinds; the soft context fields that can
 * never refuse a payload; the stored token facts the posts read.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db, now, useTestDb } from '../../src/db.js';
import {
  BUTTON,
  formatBuyback,
  formatCall,
  formatExit,
  formatRecap,
  formatSettlement,
  TG_FOOTER,
  type Formatted,
} from '../../src/posting/format.js';
import { validatePayload } from '../../src/posting/payloads.js';
import type { InlineKeyboard } from '../../src/posting/telegram.js';
import { fmtAge, fmtMultiple, hasLink, safeXUrl, xLength } from '../../src/posting/text.js';
import { launchAgeSec, storedTokenFacts } from '../../src/posting/token-facts.js';
import type { CallPayload, ExitPayload } from '../../src/posting/types.js';
import { DASHES, insertAll, POOL, T } from './fixtures.js';

const ctx = { siteUrl: 'https://elyscope.fun' };
const ENCRYPT = '0xc06a7fab96d47e607d161fad0ceea685d23dba75';
const ENCRYPT_POOL = `0x${'5e'.repeat(32)}`;
const DEX = `https://dexscreener.com/elysium/${ENCRYPT_POOL}`;
const MONTRA = `https://montramarkets.xyz/token/${ENCRYPT}`;
const TERMINAL = 'https://elyscope.fun/terminal';

const rowsOf = (m: InlineKeyboard | null): Array<Array<[string, string]>> =>
  (m?.inline_keyboard ?? []).map((r) => r.map((b) => [b.text, b.url] as [string, string]));

function expectClean(f: Formatted): void {
  for (const text of [f.telegram, f.x ?? '', f.xReply ?? '', ...rowsOf(f.buttons).flat().flat()]) {
    expect(text).not.toMatch(DASHES);
    expect(text.toLowerCase()).not.toContain('buy now');
  }
  for (const [, url] of rowsOf(f.buttons).flat()) expect(url).toMatch(/^https:\/\//);
  if (f.x !== null) {
    expect(xLength(f.x)).toBeLessThanOrEqual(280);
    expect(hasLink(f.x)).toBe(false);
  }
  if (f.xReply !== null) expect(xLength(f.xReply)).toBeLessThanOrEqual(280);
  // Every public Telegram message ends with the short footer.
  expect(f.telegram.endsWith(`<i>${TG_FOOTER}</i>`)).toBe(true);
}

/** The owner's real call from today, with what the agent now adds to it. */
const encrypt: CallPayload = {
  token: ENCRYPT,
  symbol: 'ENCRYPT',
  name: 'Encrypted Finance',
  sizeHype: '0.0816',
  sizeUsd: 4.95,
  entryMcapUsd: 2638.27,
  onchainScore: 81,
  builderScore: null,
  builderVerdict: 'none',
  githubUrl: null,
  dryRun: false,
  poolId: ENCRYPT_POOL,
  xUrl: 'https://twitter.com/EncryptedFi',
  builderReason: null,
  launchAgeSec: 4 * 60 + 12,
  facts: { holders: 41, top10Pct: 28.4, creatorPct: 1.2, liquidityUsd: 3120.5, liquidityHype: null },
};

describe('call message', () => {
  it('everything a reader needs to trade along, links as buttons', () => {
    const f = formatCall(encrypt, ctx);
    expect(f.telegram).toBe(
      [
        `${String.fromCodePoint(0x1f3af)} <b>Call: the agent is buying Encrypted Finance ($ENCRYPT)</b>`,
        `<code>${ENCRYPT}</code>`,
        '',
        'Size: 0.0816 HYPE (about $4.95)',
        'Entry market cap: $2,638.27',
        'Launch age: 4 min',
        '',
        '<b>On-chain score: 81/100</b>',
        'Holders 41 | Top 10 28.4% | Creator 1.2%',
        'Liquidity $3,120.50',
        '',
        '<b>Builder: no builder evidence</b>',
        '',
        `<i>${TG_FOOTER}</i>`,
      ].join('\n'),
    );
    expect(rowsOf(f.buttons)).toEqual([
      [
        [BUTTON.dexscreener, DEX],
        [BUTTON.montra, MONTRA],
      ],
      [[BUTTON.x, 'https://x.com/EncryptedFi']],
      [[BUTTON.terminal, TERMINAL]],
    ]);
    expectClean(f);
  });

  it('builder verdict, score and top reason, the repo as copyable text, GitHub and X buttons', () => {
    const f = formatCall(
      {
        ...encrypt,
        builderVerdict: 'ok',
        builderScore: 72,
        builderReason: '4 contributors, commits over 3 months',
        githubUrl: 'https://github.com/encrypted-fi/core.git',
        dryRun: true,
      },
      ctx,
    );
    expect(f.telegram).toContain('<b>Builder: ok, score 72/100</b>\n• 4 contributors, commits over 3 months\nRepo: <code>encrypted-fi/core</code>');
    expect(f.telegram).toContain('<i>Dry run: simulated trade, no transaction is sent.</i>');
    expect(rowsOf(f.buttons)[1]).toEqual([
      [BUTTON.github, 'https://github.com/encrypted-fi/core'],
      [BUTTON.x, 'https://x.com/EncryptedFi'],
    ]);
    expectClean(f);
  });

  it('a red flag is marked; its reason is escaped and defanged', () => {
    const f = formatCall({ ...encrypt, builderVerdict: 'red_flag', builderScore: 12, builderReason: 'copied <b>repo</b> from https://evil.example' }, ctx);
    expect(f.telegram).toContain(`${String.fromCodePoint(0x26a0, 0xfe0f)} <b>Builder red flag, score 12/100</b>`);
    expect(f.telegram).toContain('copied &lt;b&gt;repo&lt;/b&gt; from evil[.]example');
    expect(f.telegram).not.toContain('https://evil');
    expectClean(f);
  });

  it('unknown values are left out, never guessed', () => {
    const bare: CallPayload = { ...encrypt, sizeUsd: null, entryMcapUsd: null, poolId: null, xUrl: null, launchAgeSec: null, facts: null };
    const f = formatCall(bare, ctx);
    expect(f.telegram).toContain('Size: 0.0816 HYPE\n');
    for (const word of ['about $', 'Entry market cap', 'Launch age', 'Holders', 'Liquidity', 'unknown']) expect(f.telegram).not.toContain(word);
    expect(rowsOf(f.buttons)).toEqual([[[BUTTON.montra, MONTRA]], [[BUTTON.terminal, TERMINAL]]]);
    // Partly known facts: only the known ones.
    const part = formatCall({ ...bare, facts: { holders: 12, top10Pct: null, creatorPct: null, liquidityUsd: null, liquidityHype: '19.7' } }, ctx);
    expect(part.telegram).toContain('Holders 12\nLiquidity 19.7 HYPE');
    expect(part.telegram).not.toContain('Top 10');
    // Older payloads without any of the new fields still format.
    const old = formatCall({ ...encrypt, poolId: undefined, xUrl: undefined, facts: undefined, launchAgeSec: undefined, builderReason: undefined }, ctx);
    expect(old.telegram).toContain('<b>On-chain score: 81/100</b>');
    expectClean(f);
    expectClean(part);
  });

  it('junk in the context fields never becomes a link or a number', () => {
    const junk = {
      ...encrypt,
      poolId: 'javascript:alert(1)',
      xUrl: 'https://x.com/i/web/status/1',
      launchAgeSec: -5,
      facts: { holders: Number.NaN, top10Pct: null, creatorPct: null, liquidityUsd: null, liquidityHype: '1e9' },
    } as CallPayload;
    const f = formatCall(junk, ctx);
    expect(rowsOf(f.buttons).flat().map(([l]) => l)).toEqual([BUTTON.montra, BUTTON.terminal]);
    expect(f.telegram).not.toContain('Launch age');
    expect(f.telegram).not.toContain('Holders');
    expect(f.telegram).not.toContain('Liquidity');
  });

  it('escapes the token name in the title', () => {
    const f = formatCall({ ...encrypt, name: '<script>x</script> @scam', symbol: '<b>' }, ctx);
    expect(f.telegram).not.toContain('<script>');
    expect(f.telegram).not.toContain('@scam');
    expect(f.telegram.split('\n')[0]).toContain('&lt;script&gt;');
  });

  it('X: the main post is unchanged and link-free, the reply adds DexScreener after Montra', () => {
    const f = formatCall(encrypt, ctx);
    expect(f.x).toContain('Call: the agent is buying Encrypted Finance ($ENCRYPT)');
    expect(f.x!.toLowerCase()).not.toContain('dexscreener');
    expect(f.xReply!.split('\n')).toEqual([`Montra: ${MONTRA}`, `DexScreener: ${DEX}`, 'Live terminal: https://elyscope.fun']);
    const longest = formatCall(
      { ...encrypt, name: 'N'.repeat(400), githubUrl: `https://github.com/${'a'.repeat(39)}/${'b'.repeat(100)}` },
      { siteUrl: `https://${'s'.repeat(200)}.example` },
    );
    expect(longest.xReply!.split('\n').map((l) => l.split(': ')[0])).toEqual(['Montra', 'DexScreener', 'GitHub', 'Live terminal']);
    expect(xLength(longest.xReply!)).toBe(8 + 13 + 8 + 15 + 4 * 23 + 3);
    expect(xLength(longest.x!)).toBeLessThanOrEqual(280);
    expectClean(longest);
  });
});

/** The new exit rule: at 3x sell the initial + 10% and keep a moonbag. */
const moonbagExit: ExitPayload = {
  positionId: 7,
  token: ENCRYPT,
  symbol: 'ENCRYPT',
  reason: 'take profit 3x (the initial + 10%)',
  soldTokens: '2950000',
  proceedsHype: '0.0898',
  pnlHype: '0.0082',
  pnlPct: 10.05,
  txHash: `0x${'ab'.repeat(32)}`,
  dryRun: false,
  name: 'Encrypted Finance',
  exitKind: 'take_profit',
  poolId: ENCRYPT_POOL,
  githubUrl: null,
  xUrl: 'https://x.com/EncryptedFi',
  multiple: 3.1234,
  costHype: '0.0816',
  proceedsTotalHype: '0.0898',
  tokensLeft: '1050000',
  closed: true,
  moonbag: true,
  mcapUsd: 8231.4,
  usdPerHype: 60.5,
};

describe('exit message', () => {
  it('take profit with a moonbag: what happened, multiple, HYPE in and out, PnL in HYPE and USD, market cap, moonbag', () => {
    const f = formatExit(moonbagExit, ctx);
    expect(f.telegram).toBe(
      [
        `${String.fromCodePoint(0x1f4b0)} <b>Took profit: Encrypted Finance ($ENCRYPT)</b>`,
        `<code>${ENCRYPT}</code>`,
        'Took profit at 3.12x: sold the initial + 10%, moonbag kept',
        '',
        'Multiple vs entry: 3.12x',
        'Sold 2,950,000 tokens for 0.0898 HYPE',
        'HYPE in: 0.0816 | HYPE out: 0.0898',
        'Realized PnL: +0.0082 HYPE (+10.1%), about +$0.50',
        'Market cap: $8,231.40',
        'Moonbag kept: 1,050,000 tokens',
        '',
        `Position #7 | Transaction: <a href="https://elysium.kinetiq.xyz/explorer/tx/0x${'ab'.repeat(32)}">0xababab...ababab</a>`,
        '',
        `<i>${TG_FOOTER}</i>`,
      ].join('\n'),
    );
    expect(rowsOf(f.buttons)).toEqual([
      [
        [BUTTON.dexscreener, DEX],
        [BUTTON.montra, MONTRA],
      ],
      [[BUTTON.x, 'https://x.com/EncryptedFi']],
      [[BUTTON.terminal, TERMINAL]],
    ]);
    expect(f.x).toBeNull();
    expectClean(f);
  });

  it('a take profit that leaves the position open: HYPE out so far and the tokens left, no realized PnL', () => {
    const f = formatExit(
      { ...moonbagExit, reason: 'take profit 2x (50%)', pnlHype: null, pnlPct: null, closed: false, moonbag: false, multiple: 2.04, proceedsTotalHype: '0.0832' },
      ctx,
    );
    expect(f.telegram).toContain('Took profit at 2.04x: sold 50% of the tokens');
    expect(f.telegram).toContain('HYPE in: 0.0816 | HYPE out so far: 0.0832');
    expect(f.telegram).toContain('Tokens left: 1,050,000');
    expect(f.telegram).not.toContain('Realized PnL');
    expect(f.telegram).not.toContain('moonbag');
    expectClean(f);
  });

  it('other exits name the rule in the title and say the position is closed', () => {
    const f = formatExit(
      { ...moonbagExit, reason: 'trailing stop', exitKind: 'trailing_stop', multiple: 0.81, tokensLeft: '0', moonbag: false, pnlHype: '-0.0155', pnlPct: -19 },
      ctx,
    );
    expect(f.telegram.split('\n')[0]).toBe(`${String.fromCodePoint(0x1f4e4)} <b>Exit: Encrypted Finance ($ENCRYPT), trailing stop</b>`);
    expect(f.telegram).toContain('Realized PnL: -0.0155 HYPE (-19%), about -$0.94');
    expect(f.telegram).toContain('Position closed.');
    expectClean(f);
  });

  it('unknown values are left out or "unknown", never 0', () => {
    const bare: ExitPayload = {
      positionId: 8,
      token: ENCRYPT,
      symbol: null,
      reason: 'take profit 3x (the initial + 10%)',
      soldTokens: '10',
      proceedsHype: null,
      pnlHype: null,
      pnlPct: null,
      txHash: null,
      dryRun: true,
    };
    const f = formatExit(bare, ctx);
    expect(f.telegram).toContain('<b>Took profit: 0xc06a...ba75</b>'); // no name or symbol: the short address
    expect(f.telegram).toContain('\nTook profit: sold the initial + 10%\n'); // no multiple known: no "at"
    expect(f.telegram).toContain('Position #8\n');
    expect(f.telegram).toContain('Sold 10 tokens for unknown HYPE');
    for (const word of ['Multiple', 'HYPE in', 'Realized PnL', 'Market cap', 'Moonbag', 'Tokens left', 'about']) expect(f.telegram).not.toContain(word);
    expect(f.telegram).toContain('<i>Dry run: simulated, no transaction was sent.</i>');
    expect(rowsOf(f.buttons)).toEqual([[[BUTTON.montra, MONTRA]], [[BUTTON.terminal, TERMINAL]]]);
    // PnL without a USD rate: no USD.
    const noUsd = formatExit({ ...moonbagExit, usdPerHype: null }, ctx);
    expect(noUsd.telegram).toContain('Realized PnL: +0.0082 HYPE (+10.1%)\n');
    expectClean(f);
  });
});

describe('the other public kinds', () => {
  it('buyback, settlement and recap end with the footer and carry the terminal button, no text link', () => {
    const buyback = formatBuyback({ runId: 'r1', source: 'buyback', hypeIn: '0.5', tokensBurned: '1000', swapTx: null, burnTx: null, dryRun: true }, ctx);
    const settlement = formatSettlement(
      { settlementId: 1, week: '2026-W49', action: 'skip', profitHype: null, buybackHype: null, costsHype: null, staysHype: null, reason: 'open positions', txs: [], dryRun: true },
      { buybackPct: 60, costsPct: 10, staysPct: 30 },
      ctx,
    );
    const recap = formatRecap(
      { week: '2026-W49', trades: 2, winRatePct: 50, realizedHype: '0.1', realizedUsd: 6, feesInHype: '0.2', burnedWeek: '1', burnedTotal: '2', walletValueHype: '1', nextSettlement: 'Sun 20:00' },
      ctx,
    );
    for (const f of [buyback, settlement, recap]) {
      expect(rowsOf(f.buttons)).toEqual([[[BUTTON.terminal, TERMINAL]]]);
      expect(f.telegram).not.toContain('<a href="https://elyscope.fun');
      expectClean(f);
    }
    expect(recap.xReply).toBe('Live terminal: https://elyscope.fun');
  });
});

describe('payload checks', () => {
  it('the context fields never refuse a call or an exit: a bad value only drops out', () => {
    const bad = { poolId: 42, xUrl: { a: 1 }, builderReason: 7, launchAgeSec: 'soon', facts: 'many' };
    expect(validatePayload('call', { ...encrypt, ...bad })).toEqual({ ok: true });
    expect(validatePayload('call', { ...encrypt, facts: { holders: 'x', top10Pct: null, creatorPct: null, liquidityUsd: null, liquidityHype: '1e5' } })).toEqual({ ok: true });
    expect(validatePayload('exit', { ...moonbagExit, multiple: 'big', costHype: 'wei?', closed: 'yes', mcapUsd: Number.POSITIVE_INFINITY })).toEqual({ ok: true });
    // The core fields are still checked.
    expect(validatePayload('call', { ...encrypt, sizeHype: '81600000000000000000000' }).ok).toBe(false);
    expect(validatePayload('exit', { ...moonbagExit, token: 'nope' }).ok).toBe(false);
  });
});

describe('text helpers for the posts', () => {
  it('multiples, ages and X profile links', () => {
    expect(fmtMultiple(3.1234)).toBe('3.12x');
    expect(fmtMultiple(3)).toBe('3x');
    expect(fmtMultiple(20)).toBe('20x');
    expect(fmtMultiple(0.5)).toBe('0.5x');
    expect(fmtMultiple(null)).toBe('unknown');
    expect(fmtAge(30)).toBe('under 1 min');
    expect(fmtAge(252)).toBe('4 min');
    expect(fmtAge(3 * 3600)).toBe('3 h');
    expect(fmtAge(26 * 3600 + 60)).toBe('1 d 2 h');
    expect(fmtAge(-1)).toBe('unknown');
    expect(safeXUrl('https://twitter.com/EncryptedFi/')).toBe('https://x.com/EncryptedFi');
    expect(safeXUrl('https://x.com/home')).toBeNull();
    expect(safeXUrl('x.com/abc')).toBeNull();
  });
});

describe('stored token facts', () => {
  beforeEach(() => {
    useTestDb();
  });

  it('pool id, X profile, launch time and numbers from the stored rows', () => {
    insertAll();
    const at = now() - 600;
    db()
      .prepare(`insert into launches (token, pool_id, launched_at, source, api_json, first_seen_at) values (?, ?, ?, 'api', ?, ?)`)
      .run(T.good, POOL.redFlag, at, JSON.stringify({ links: { twitter: 'https://twitter.com/Zelysium' } }), at);
    const f = storedTokenFacts(T.good);
    expect(f.poolId).toBe(POOL.good); // the pool the scan read on chain comes first
    expect(f.xUrl).toBe('https://x.com/Zelysium');
    expect(f.launchedAt).toBe(at);
    expect(launchAgeSec(f.launchedAt, at + 252)).toBe(252);
    expect(f.numbers).toMatchObject({ holders: 34, top10Pct: 31.2, creatorPct: 2.1, liquidityUsd: 1234.56 });
    expect(f.builderReason).toBe('4 contributors, commits over 3 months');
  });

  it('nothing stored, a bad X link or a bad address: all null, never a throw', () => {
    expect(storedTokenFacts(ENCRYPT)).toMatchObject({ poolId: null, xUrl: null, launchedAt: null, builderReason: null });
    expect(storedTokenFacts('not an address').xUrl).toBeNull();
    db()
      .prepare(`insert into launches (token, source, api_json, first_seen_at) values (?, 'api', ?, ?)`)
      .run(ENCRYPT, JSON.stringify({ links: { twitter: 'https://evil.example/x' } }), now());
    expect(storedTokenFacts(ENCRYPT).xUrl).toBeNull();
    expect(launchAgeSec(null, now())).toBeNull();
    expect(launchAgeSec(now() + 60, now())).toBeNull();
  });
});
