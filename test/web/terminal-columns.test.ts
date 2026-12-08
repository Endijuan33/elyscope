/**
 * The terminal's Elysium columns: the Hot rule (on-chain passes of the last 12 hours by
 * on-chain score; unknown never ranked), the Running rule (TRENDING_RULE: live market cap,
 * up since the call or the scan, near its peak, recent; unknown never ranked), the Safe rule
 * (a signal with a confirmed builder of score 70+, not flagged or removed), the /signals.json
 * statuses that serve them, and the tabbed page. No network.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { now, useTestDb } from '../../src/db.js';
import { HOT_RULE, isConfirmedBuilderRow, rankHot, rankTrending, SAFE_MIN_BUILDER_SCORE, signalsJson, TRENDING_RULE, trendingMultiple, type HotFacts, type SafeFacts, type TrendingFacts } from '../../src/web/data.js';
import { setLiveMarket } from '../../src/web/live-market.js';
import { DASHES, insertSignal, sampleRows, T } from '../posting/fixtures.js';

vi.stubGlobal(
  'fetch',
  vi.fn(async () => {
    throw new Error('network is off in tests');
  }),
);

const AT = 1_800_000_000;

function row(token: string, multiple: unknown, opts: { cap?: unknown; peak?: unknown; ageSec?: number | null } = {}): TrendingFacts {
  const age = opts.ageSec === undefined ? 600 : opts.ageSec;
  return {
    token,
    launchedAt: age === null ? 'unknown' : AT - age,
    scannedAt: 'unknown',
    numbers: { marketCapNowUsd: opts.cap === undefined ? 5_000 : opts.cap, multiple, peakMultiple: opts.peak === undefined ? multiple : opts.peak },
  };
}

describe('Trending', () => {
  it('ranks launches that are up and still near their peak, highest multiple first', () => {
    const rows = [row('0xa', 1.4), row('0xb', 3.2), row('0xc', 1.06), row('0xd', 2.0, { peak: 2.1 })];
    expect(rankTrending(rows, AT, 10).map((r) => r.token)).toEqual(['0xb', '0xd', '0xa', '0xc']);
    expect(rankTrending(rows, AT, 2).map((r) => r.token)).toEqual(['0xb', '0xd']);
  });

  it('leaves out flat or falling launches and ones that faded from their peak', () => {
    expect(trendingMultiple(row('0xa', 1.0), AT)).toBeNull();
    expect(trendingMultiple(row('0xa', 0.4), AT)).toBeNull();
    expect(trendingMultiple(row('0xa', TRENDING_RULE.minMultiple), AT)).toBe(TRENDING_RULE.minMultiple);
    // 2x now after a 5x peak: more than 30% under it, no longer running.
    expect(trendingMultiple(row('0xa', 2, { peak: 5 }), AT)).toBeNull();
    expect(trendingMultiple(row('0xa', 2, { peak: 2.8 }), AT)).toBe(2);
  });

  it('never ranks unknown numbers: no live market cap, no multiple, no launch time', () => {
    expect(trendingMultiple(row('0xa', 'unknown'), AT)).toBeNull();
    expect(trendingMultiple(row('0xa', 2, { cap: 'unknown' }), AT)).toBeNull();
    expect(trendingMultiple(row('0xa', 2, { cap: 0 }), AT)).toBeNull();
    expect(trendingMultiple(row('0xa', 2, { ageSec: null }), AT)).toBeNull();
    // An unknown peak does not block a known move.
    expect(trendingMultiple(row('0xa', 2, { peak: 'unknown' }), AT)).toBe(2);
  });

  it('only launches of the last 24 hours, each token once', () => {
    expect(trendingMultiple(row('0xa', 2, { ageSec: TRENDING_RULE.windowSec + 60 }), AT)).toBeNull();
    expect(trendingMultiple(row('0xa', 2, { ageSec: TRENDING_RULE.windowSec - 60 }), AT)).toBe(2);
    const out = rankTrending([row('0xAA', 2), row('0xaa', 9)], AT, 10);
    expect(out).toHaveLength(1);
    expect(out[0]!.numbers.multiple).toBe(2);
  });
});

function hotRow(token: string, score: unknown, opts: { status?: string; ageSec?: number | null } = {}): HotFacts {
  const age = opts.ageSec === undefined ? 600 : opts.ageSec;
  return { token, launchedAt: age === null ? 'unknown' : AT - age, scannedAt: 'unknown', onchain: { status: opts.status ?? 'pass', score } };
}

describe('Hot', () => {
  it('ranks the passes of the last 12 hours by on-chain score, highest first', () => {
    const rows = [hotRow('0xa', 72), hotRow('0xb', 91), hotRow('0xc', 80, { ageSec: 3600 }), hotRow('0xd', 80)];
    // A tie goes to the newer launch.
    expect(rankHot(rows, AT, 10).map((r) => r.token)).toEqual(['0xb', '0xd', '0xc', '0xa']);
    expect(rankHot(rows, AT, 1).map((r) => r.token)).toEqual(['0xb']);
  });

  it('only passes, only the last 12 hours, never an unknown score or launch time, each token once', () => {
    expect(HOT_RULE.windowSec).toBe(12 * 3600);
    expect(rankHot([hotRow('0xa', 95, { status: 'refused' }), hotRow('0xb', 95, { status: 'skip' })], AT, 10)).toEqual([]);
    expect(rankHot([hotRow('0xa', 95, { ageSec: HOT_RULE.windowSec + 60 })], AT, 10)).toEqual([]);
    expect(rankHot([hotRow('0xa', 95, { ageSec: HOT_RULE.windowSec - 60 })], AT, 10)).toHaveLength(1);
    expect(rankHot([hotRow('0xa', 'unknown'), hotRow('0xb', 90, { ageSec: null })], AT, 10)).toEqual([]);
    expect(rankHot([hotRow('0xAA', 70), hotRow('0xaa', 99)], AT, 10).map((r) => r.onchain.score)).toEqual([70]);
  });
});

function safe(over: Partial<SafeFacts['builder']> = {}, rest: Partial<Omit<SafeFacts, 'builder'>> = {}): SafeFacts {
  return { isSignal: true, onchain: { status: 'pass' }, builder: { verdict: 'ok', score: 80, confirmation: 'confirmed', listStatus: 'active', ...over }, ...rest };
}

describe('Safe (confirmed builders)', () => {
  it('a signal with an ok builder of score 70+ that the project confirmed', () => {
    expect(isConfirmedBuilderRow(safe())).toBe(true);
    expect(isConfirmedBuilderRow(safe({ score: SAFE_MIN_BUILDER_SCORE }))).toBe(true);
    expect(isConfirmedBuilderRow(safe({ listStatus: null }))).toBe(true);
  });

  it('never a weak, low, unconfirmed, flagged or removed builder, never a non signal', () => {
    expect(isConfirmedBuilderRow(safe({ score: SAFE_MIN_BUILDER_SCORE - 1 }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({ score: 'unknown' }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({ verdict: 'weak' }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({ confirmation: 'unconfirmed' }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({ confirmation: null }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({ listStatus: 'flagged' }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({ listStatus: 'removed' }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({}, { isSignal: false }))).toBe(false);
    expect(isConfirmedBuilderRow(safe({}, { onchain: { status: 'refused' } }))).toBe(false);
  });
});

describe('/signals.json status=trending, status=hot and status=safe', () => {
  beforeEach(() => {
    useTestDb();
    const at = now();
    const rows = sampleRows(at);
    insertSignal({ ...rows.good, builder_score: 82, builder_facts: JSON.stringify({ evidence: { tokenLink: 'acknowledged', strongMatch: true } }) });
    insertSignal({ ...rows.noGithub, scanned_at: at - 10 });
    insertSignal({ ...rows.redFlag, scanned_at: at - 20 });
  });
  afterEach(() => setLiveMarket(null));

  it('safe: only the confirmed builder, in the usual shape', () => {
    const out = signalsJson({ status: 'safe', limit: 20 });
    expect(out.status).toBe('safe');
    expect(out.signals.map((s) => s.token)).toEqual([T.good]);
    expect(out.signals[0]!.builder).toMatchObject({ verdict: 'ok', confirmation: 'confirmed', score: 82 });
    expect(out.counts).toBeTruthy();
    expect(signalsJson({ status: 'safe', limit: 20, chain: 'hyperliquid' }).signals).toEqual([]);
  });

  it('hot: the recent passes by on-chain score, Elysium only', () => {
    const out = signalsJson({ status: 'hot', limit: 20 });
    expect(out.status).toBe('hot');
    expect(out.signals.length).toBeGreaterThan(0);
    for (const sg of out.signals) expect(sg.onchain.status).toBe('pass');
    const scores = out.signals.map((sg) => sg.onchain.score as number);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(signalsJson({ status: 'hot', limit: 20, chain: 'hyperliquid' }).signals).toEqual([]);
  });

  it('trending: nothing without a live market cap (unknown is never ranked)', () => {
    setLiveMarket(null);
    const out = signalsJson({ status: 'trending', limit: 20 });
    expect(out.status).toBe('trending');
    expect(out.signals).toEqual([]);
  });
});

describe('the terminal page', () => {
  const pub = (f: string): string => readFileSync(join(__dirname, '..', '..', 'src', 'web', 'public', f), 'utf8');
  const html = pub('terminal.html');
  const js = pub('terminal.js');
  const docs = readFileSync(join(__dirname, '..', '..', 'src', 'web', 'docs-src', 'terminal.html'), 'utf8');

  it('browser-style tabs on top, one panel per view, nothing stacked below', () => {
    expect(html).toMatch(/<div class="tabs" id="tabs" role="tablist"/);
    for (const v of ['elysium', 'signals', 'perps', 'agent', 'builders', 'journal']) {
      expect(html, v).toMatch(new RegExp(`role="tab" class="tab" id="tab-${v}" data-view="${v}" aria-controls="view-${v}"`));
      expect(html, v).toMatch(new RegExp(`<section class="view" id="view-${v}" role="tabpanel" aria-labelledby="tab-${v}"`));
    }
    // Only the first view is visible before the script runs; the rest are hidden panels.
    expect(html.match(/<section class="view"[^>]*hidden>/g)).toHaveLength(5);
    expect(html).toContain('<div class="tpanel">');
    // The old closed sections and the about text are gone.
    expect(html).not.toContain('<details class="more"');
    expect(html).not.toContain('How this page works');
    for (const k of ['new', 'hot', 'running', 'safe']) {
      expect(html, k).toContain(`id="col-${k}" data-col="${k}"`);
      expect(html, k).toContain(`data-col="${k}" aria-controls="col-${k}"`);
      expect(html, k).toContain(`id="list-${k}"`);
    }
  });

  it('every view and older hash is deep-linkable, remembered and keyboard accessible', () => {
    for (const k of ['elysium', 'perps', 'agent', 'builders', 'journal', 'signals', 'trending', 'safe', 'feed', 'wallet', 'decisions', 'holdings', 'trades', 'rules', 'backtest', 'liquidations']) {
      expect(js, k).toMatch(new RegExp(`\\n    '?${k}'?: \\{ v: '`));
    }
    expect(js).toMatch(/trending: \{ v: 'elysium', col: 'running' \}/);
    // Signals have their own tab (owner, 2026-12-08); the old /signals page sends visitors there.
    expect(js).toMatch(/signals: \{ v: 'signals', status: 'signal' \}/);
    expect(js).toMatch(/scans: \{ v: 'signals', status: 'all' \}/);
    const sig = pub('signals.js');
    expect(sig).toContain("location.replace('/terminal#' + (old === 'all' ? 'scans' : old === 'pass' ? 'passes' : 'signals'))");
    expect(html).toContain('<script src="/signals.js" defer></script>');
    for (const id of ['sig', 'sig-list', 'sig-search', 'sig-counts']) expect(html, id).toContain(`id="${id}"`);
    expect(pub('signals.html')).toContain('<a href="/terminal#signals">Open the Signals tab</a>');
    expect(js).toMatch(/feed: \{ v: 'journal', sub: 'launches' \}/);
    expect(js).toMatch(/wallet: \{ v: 'agent', sub: 'wallet' \}/);
    expect(js).toMatch(/decisions: \{ v: 'journal', sub: 'decisions' \}/);
    expect(js).toContain("window.localStorage.getItem(key)");
    expect(js).toMatch(/try \{\n      window\.localStorage\.setItem/);
    for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) expect(js, key).toContain(`'${key}'`);
    // Data loads only for the open view.
    expect(js).toContain('function needed()');
    expect(js).toContain("'/signals.json?status=hot&limit='");
    expect(js).toContain("'/signals.json?status=trending&limit='");
    expect(js).toContain("'/signals.json?status=safe&limit='");
  });

  it('short column labels; the rules are in the docs and match the code', () => {
    for (const sub of [...html.matchAll(/<p class="col-sub">([^<]+)<\/p>/g)].map((m) => m[1]!)) expect(sub.split(' ').length, sub).toBeLessThanOrEqual(5);
    expect(docs).toContain(`at least ${TRENDING_RULE.minMultiple}x`);
    expect(docs).toContain(`at most ${TRENDING_RULE.maxOffPeak * 100}% under their highest multiple`);
    expect(docs).toContain(`Launches of the last ${TRENDING_RULE.windowSec / 3600} hours`);
    expect(docs).toContain(`On-chain passes of the last ${HOT_RULE.windowSec / 3600} hours, highest on-chain score first`);
    expect(docs).toContain(`a score of ${SAFE_MIN_BUILDER_SCORE} or more`);
    expect(html).toContain('href="/docs/terminal"');
    expect(js).toMatch(/running: \['Nothing is running right now'/);
    expect(js).toMatch(/safe: \['No confirmed builder right now'/);
  });

  it('follows the visitor rules: no data links, no dashes, no HTML from strings, one disclaimer', () => {
    for (const [name, text] of [['terminal.html', html], ['terminal.js', js], ['app.css', pub('app.css')]] as const) {
      expect(text, name).not.toMatch(DASHES);
      expect(text, name).not.toMatch(/href="[^"]*\.json/);
    }
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|\.style\./);
    expect(html).not.toMatch(/<script>|style="/);
    expect(html.match(/Not financial advice/g)).toHaveLength(1);
  });
});
