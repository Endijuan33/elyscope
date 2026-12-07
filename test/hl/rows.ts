/** Stored hl_signals rows for the posting and web tests. */
import { db } from '../../src/db.js';
import { hlKey } from '../../src/hl/store.js';
import { NOW } from './mock.js';

export const A = {
  good: '0xaaaa000000000000000000000000000000000001',
  noGithub: '0xaaaa000000000000000000000000000000000002',
  redFlag: '0xaaaa000000000000000000000000000000000003',
  low: '0xaaaa000000000000000000000000000000000004',
  skip: '0xaaaa000000000000000000000000000000000005',
  core: '0x2ed0d4f4d3ddde3c8da891478c6cb11b',
} as const;

/** Inserts one stored hl_signals row (a scan and a builder check already done). */
export function insertHl(chain: 'hyperevm' | 'hypercore', address: string, o: { status?: string; score?: number; github?: string | null; verdict?: string | null; at?: number; symbol?: string } = {}): void {
  const at = o.at ?? NOW;
  db()
    .prepare(
      `insert into hl_signals (key, chain, address, name, symbol, coin, pool, dex, source, created_at, first_seen_at, status, score, reasons, checks_json,
         market_json, links_json, raw_json, scanned_at, github_url, builder_score, builder_verdict, builder_reasons, builder_checked_at, updated_at)
       values (?, ?, ?, ?, ?, ?, null, 'hyperswap', 'geckoterminal', ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hlKey(chain, address),
      chain,
      address,
      'Good Builder',
      o.symbol ?? 'GOOD',
      chain === 'hypercore' ? '@1201' : null,
      at - 3600,
      at - 3600,
      o.status ?? 'pass',
      o.score ?? 82,
      JSON.stringify(['liquidity $45k', 'volume $30k in 24 h (120 trades)', '320 holders']),
      JSON.stringify({ liquidityUsd: 45000, volume24hUsd: 30000, marketCapUsd: 150000, pair: chain === 'hypercore' ? '0xcccc0000000000000000000000000001' : '0xcccc000000000000000000000000000000000001', dexscreenerUrl: null }),
      JSON.stringify({ website: 'https://good.example/', twitter: 'https://x.com/goodbuilder', telegram: null, discord: null, others: [], description: null }),
      JSON.stringify({ info: { holders: 320, top10Pct: 31.5 } }),
      at,
      o.github === undefined ? 'https://github.com/goodbuilder/good' : o.github,
      72,
      o.verdict === undefined ? 'ok' : o.verdict,
      JSON.stringify(['4 contributors', '120 commits over 5 months']),
      at,
      at,
    );
}
