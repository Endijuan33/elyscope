/**
 * The terminal's four columns: the Trending rule (live market cap, up since the call or
 * the scan, near its peak, recent; unknown never ranked), the Safe rule (a signal with a
 * confirmed builder of score 70+, not flagged or removed) and the /signals.json statuses
 * that serve them. No network.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { now, useTestDb } from '../../src/db.js';
import { isConfirmedBuilderRow, rankTrending, SAFE_MIN_BUILDER_SCORE, signalsJson, TRENDING_RULE, trendingMultiple, type SafeFacts, type TrendingFacts } from '../../src/web/data.js';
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

describe('/signals.json status=trending and status=safe', () => {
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

  it('four columns with a phone picker, the rest in closed sections', () => {
    for (const k of ['signals', 'trending', 'safe', 'perps']) {
      expect(html, k).toContain(`id="col-${k}" data-col="${k}"`);
      expect(html, k).toContain(`id="ctab-${k}" data-col="${k}"`);
      expect(html, k).toContain(`id="list-${k}"`);
    }
    for (const k of ['holdings', 'feed', 'perps', 'decisions', 'builders', 'wallet', 'about']) {
      expect(html, k).toMatch(new RegExp(`<details class="more" id="sec-${k}" data-sec="${k}">`));
      expect(html, k).not.toMatch(new RegExp(`<details[^>]*id="sec-${k}"[^>]*open`));
    }
    // The old tab strip is gone.
    expect(html).not.toContain('m-tabs');
    expect(html).not.toContain('data-tab-panel');
    // The slim status line and the links to the full pages.
    for (const id of ['kpi-wallet', 'kpi-open', 'kpi-scan', 'badges']) expect(html, id).toContain(`id="${id}"`);
    expect(html).toMatch(/<p class="t-links"><a href="\/builders">Builders List<\/a><a href="\/wallet">Wallet<\/a><a href="\/docs">Docs<\/a><\/p>/);
  });

  it('the column rules in the header tooltips match the code', () => {
    expect(html).toContain(`at least ${TRENDING_RULE.minMultiple}x`);
    expect(html).toContain(`at most ${TRENDING_RULE.maxOffPeak * 100}% under their highest multiple`);
    expect(html).toContain(`Launches of the last ${TRENDING_RULE.windowSec / 3600} hours`);
    expect(html).toContain(`a score of ${SAFE_MIN_BUILDER_SCORE} or more`);
    expect(js).toContain("'/signals.json?status=' + k");
    expect(js).toMatch(/trending: \['Nothing is running right now'/);
    expect(js).toMatch(/safe: \['No confirmed builder right now'/);
  });

  it('follows the visitor rules: no data links, no dashes, no HTML from strings', () => {
    for (const [name, text] of [['terminal.html', html], ['terminal.js', js], ['app.css', pub('app.css')]] as const) {
      expect(text, name).not.toMatch(DASHES);
      expect(text, name).not.toMatch(/href="[^"]*\.json/);
    }
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|\.style\./);
    expect(html).not.toMatch(/<script>|style="/);
  });
});
