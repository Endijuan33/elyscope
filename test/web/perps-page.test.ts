/**
 * The terminal's Hyperliquid perps tab (calls, account, record, market, backtest), the script
 * served under the strict CSP, /perps.json with unknown for what is not
 * known, the docs page in the nav, and the visitor rules (no data links, no
 * internal terms, no em or en dashes, the disclaimer).
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, now, useTestDb } from '../../src/db.js';
import { insertCall } from '../../src/perps/store.js';
import { perpsJson } from '../../src/perps/web.js';
import { buildDocs } from '../../src/web/docs-build.js';
import { createWebServer } from '../../src/web/server.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUB = join(ROOT, 'src', 'web', 'public');
const read = (p: string): string => readFileSync(p, 'utf8');
const DASHES = /[–—]/;

function get(port: number, path: string): Promise<{ status: number; type: string; body: string }> {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (c) => (body += String(c)));
      res.on('end', () => ok({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body }));
    });
    req.on('error', fail);
    req.end();
  });
}

describe('terminal perps tab', () => {
  const html = read(join(PUB, 'terminal.html'));
  const js = read(join(PUB, 'perps.js'));
  const term = read(join(PUB, 'terminal.js'));

  it('has its own tab with the calls in three columns, the account, record, market and backtest, and loads perps.js before terminal.js', () => {
    expect(html).toContain('id="tab-perps" data-view="perps" aria-controls="view-perps"');
    expect(html).toContain('<section class="view" id="view-perps" role="tabpanel" aria-labelledby="tab-perps" hidden>');
    for (const k of ['pnew', 'longs', 'shorts']) expect(html, k).toContain(`id="list-${k}"`);
    for (const k of ['calls', 'account', 'record', 'market', 'backtest']) expect(html, k).toContain(`data-sub="${k}"`);
    for (const id of ['pp-account', 'pp-mode', 'pp-record', 'pp-past', 'pp-liqs', 'pp-whales', 'pp-maps', 'pp-bt']) expect(html, id).toContain(`id="${id}"`);
    expect(html.indexOf('/perps.js')).toBeGreaterThan(-1);
    expect(html.indexOf('/perps.js')).toBeLessThan(html.indexOf('/terminal.js'));
    expect(term).toContain("perps: ['/perps.json'");
    expect(term).toContain('window.ElyPerps.render(d)');
    // Signal only and traded calls are told apart on every card.
    expect(term).toContain("'Signal only'");
    expect(term).toContain("'Traded'");
  });

  it('follows the visitor rules: no data links, no internal terms, no dashes, one disclaimer', () => {
    for (const [name, text] of [['terminal.html', html], ['perps.js', js]] as const) {
      expect(text, name).not.toMatch(DASHES);
      expect(text, name).not.toMatch(/href="[^"]*\.json/);
      expect(text, name).not.toMatch(/\b(DRY_RUN|PERPS_DRY_RUN|kv|perps_calls|perps_positions|sqlite)\b/);
    }
    expect(html).toContain('Public testing. Not financial advice.');
    expect(js).not.toMatch(/Not financial advice/);
    expect(js).not.toMatch(/innerHTML|style\s*=|\.style\./);
  });

  it('labels simulated positions and keeps live and simulated totals apart', () => {
    expect(js).toContain("'Simulated'");
    expect(js).toContain("'Live result'");
    expect(js).toContain("'Simulated result'");
  });
});

describe('/perps.json and /perps.js', () => {
  let port = 0;
  let close: () => Promise<void> = async () => undefined;

  beforeAll(async () => {
    useTestDb();
    const web = createWebServer({ rateLimitPerMin: 10_000, cacheTtlMs: 1, publicDir: PUB });
    await new Promise<void>((r) => web.server.listen(0, '127.0.0.1', () => r()));
    port = (web.server.address() as AddressInfo).port;
    close = () => new Promise((r) => web.server.close(() => r()));
  });
  afterAll(async () => close());

  it('serves the script', async () => {
    const r = await get(port, '/perps.js');
    expect(r.status).toBe(200);
    expect(r.type).toContain('javascript');
    expect(r.body).toContain('window.ElyPerps');
  });

  it('with nothing recorded: empty lists and unknown, never 0', async () => {
    const r = await get(port, '/perps.json');
    expect(r.status).toBe(200);
    const d = JSON.parse(r.body) as ReturnType<typeof perpsJson>;
    expect(d.openCalls).toEqual([]);
    expect(d.pastCalls).toEqual([]);
    expect(d.record.all).toEqual({ calls: 0, hits: 0, hitRatePct: 'unknown', avg24hPct: 'unknown' });
    expect(d.service.running).toBe(false);
    expect(d.service.lastHeartbeat).toBe('unknown');
    expect(d.positions.live.closed).toBe(0);
    expect(d.positions.live.pnlUsd).toBeNull();
    expect(d.market.liquidations.exchanges).toEqual([]);
    expect(d.backtest.bands.length).toBeGreaterThan(0);
  });

  it('a running call shows its entry and unknown outcomes; a finished one its outcome', () => {
    const t = now();
    const id = insertCall({ coin: 'ETH', hourAt: t - (t % 3600), direction: 'long', score: 55, momentum: 30, whaleFlow: 25, band: '50-59', reasons: ['Price up 2.0% over 24 h'], raw: {}, context: null, entryPx: 1500, entryAt: t, trade: 'trade' })!;
    db().prepare(`insert into perps_ctx (coin, asset, sz_decimals, mark_px, updated_at) values ('ETH', 1, 4, 1530, ?)`).run(t);
    let d = perpsJson(t);
    expect(d.openCalls).toHaveLength(1);
    expect(d.openCalls[0]).toMatchObject({ coin: 'ETH', side: 'long', entryPx: 1500, markNow: 1530, moveNowPct: 2, move24hPct: 'unknown', hit: 'unknown', traded: true });
    db().prepare('update perps_calls set done = 1, move_1h = 0.5, move_4h = 1.2, move_24h = 6.1, max_fav = 7, max_adv = -1.5, hit = 1, price_24h = 1591.5 where id = ?').run(id);
    d = perpsJson(t);
    expect(d.pastCalls[0]).toMatchObject({ move24hPct: 6.1, bestPct: 7, worstPct: -1.5, hit: true, done: true });
    expect(d.record.all).toEqual({ calls: 1, hits: 1, hitRatePct: 100, avg24hPct: 6.1 });
    expect(d.record.short).toEqual({ calls: 0, hits: 0, hitRatePct: 'unknown', avg24hPct: 'unknown' });
  });
});

describe('perps docs page', () => {
  it('is in the nav, explains the score, the trading rules and the sources, with no dashes', () => {
    const nav = read(join(ROOT, 'src', 'web', 'docs-src', 'nav.json'));
    expect(nav).toContain('"perps-signals"');
    const src = read(join(ROOT, 'src', 'web', 'docs-src', 'perps-signals.html'));
    expect(src).not.toMatch(DASHES);
    for (const s of ['50 trades', 'funding', '0.7', '1.1', '12 hours', '$10 margin at 3x', 'reduce-only', 'SQD Network', 'hyperliquid-fills', 'Binance', 'Bybit', 'OKX', '/perps off', 'no liquidation flag']) {
      expect(src, s).toContain(s);
    }
    expect(src).not.toMatch(/liquidate\.fun/i);
    const built = buildDocs(join(ROOT, 'src', 'web', 'docs-src'));
    const page = built.get('docs/perps-signals.html');
    expect(page).toBeDefined();
    expect(read(join(PUB, 'docs', 'perps-signals.html'))).toBe(page);
  });
});
