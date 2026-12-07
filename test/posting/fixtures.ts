/**
 * Sample signals rows for the posting and web tests: five tokens that cover
 * the cases the spec asks for (a refused token that must not post, one with
 * no builder evidence, one with a builder red flag), plus helpers.
 */
import { db, now } from '../../src/db.js';
import type { SignalRow } from '../../src/posting/signal-view.js';

export const EM_DASH = String.fromCodePoint(0x2014);
export const EN_DASH = String.fromCodePoint(0x2013);
const RLO = String.fromCodePoint(0x202e);

export const T = {
  good: '0x48218ed56adb7cf91293e48087524c4d855845e0',
  noGithub: '0x06ff3c82ef4d757e40aba187ef2b66d059d3c759',
  redFlag: '0x31be8288a06414926442848c1b08452377828e97',
  unknown: '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a',
  refused: '0x7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b',
  lowScore: '0x9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c',
  nasty: '0xabababababababababababababababababababab',
} as const;

/**
 * Montra pool ids the sample scans read on chain (raw_json.pool.poolId). noGithub
 * stands for an older row with none stored, nasty stores a malformed one.
 */
export const POOL = {
  good: '0xeb4e2c321ba3cd3900228ace5ac995276a107f7671abbe31f68c5ee696243979',
  redFlag: '0xf2fcc9d637c7029971912e78cfa261ebc1ffb1be217ad3d84283549dde23cbb4',
  unknown: '0x31d2413860858af00264ba640d25d76b582339e1ae0517bb2e273e09d8580ded',
} as const;

const checks = (holders: number, top10: number, creator: number) =>
  JSON.stringify({
    holders: { pass: holders >= 20, value: holders, reason: `${holders} holders` },
    top10: { pass: top10 < 50, value: top10, reason: `top 10 hold ${top10}%` },
    creator: { pass: creator < 10, value: creator, reason: `creator holds ${creator}%` },
    bundles: { pass: true, value: 3.1, reason: 'bundled buys 3.1%' },
  });

const raw = (holders: number, top10: number, creator: number, liqUsd: number | null, poolId: string | null = null) =>
  JSON.stringify({
    holders: { count: holders, top10Pct: top10, creatorPct: creator, inPoolPct: 41.2 },
    liquidity: { liquidityUsd: liqUsd, quoteReserve: '19700000000000000000' },
    ...(poolId === null ? {} : { pool: { poolId } }),
  });

export function sampleRows(at = now()): Record<keyof typeof T, SignalRow> {
  const base = {
    scanned_at: at,
    github_source: null,
    github_others: null,
    builder_facts: null,
    updated_at: at,
  };
  return {
    good: {
      ...base,
      token: T.good,
      name: 'Zelysium',
      symbol: 'ZELYSIUM',
      onchain_status: 'pass',
      onchain_score: 84,
      onchain_reasons: JSON.stringify([
        '34 holders',
        'top 10 hold 31.2%',
        'creator holds 2.1%',
        'no bundled buys in the first blocks',
        'sell quote ok for 0.16 HYPE',
        'quote asset is HYPE, fee tier 3%',
      ]),
      checks_json: checks(34, 31.2, 2.1),
      raw_json: raw(34, 31.2, 2.1, 1234.56, POOL.good),
      github_url: 'https://github.com/zelysium-labs/zelysium-protocol',
      builder_score: 72,
      builder_verdict: 'ok',
      builder_reasons: JSON.stringify(['4 contributors, commits over 3 months', 'repo created 5 months before launch', 'CI passing']),
      builder_checked_at: at,
    },
    noGithub: {
      ...base,
      token: T.noGithub,
      name: 'Stonkmas',
      symbol: 'Stonkmas',
      onchain_status: 'pass',
      onchain_score: 76,
      onchain_reasons: JSON.stringify(['27 holders', 'top 10 hold 38%', 'creator holds 4%']),
      checks_json: checks(27, 38, 4),
      raw_json: raw(27, 38, 4, null),
      github_url: null,
      builder_score: null,
      builder_verdict: 'none',
      builder_reasons: JSON.stringify(['no github link found']),
      builder_checked_at: at,
    },
    redFlag: {
      ...base,
      token: T.redFlag,
      name: 'NotInEmploymentEducationTraining',
      symbol: 'neet',
      onchain_status: 'pass',
      onchain_score: 71,
      // An em dash in stored text must never reach a post.
      onchain_reasons: JSON.stringify([`22 holders ${EM_DASH} just above the minimum`, 'top 10 hold 44%', 'creator holds 6%']),
      checks_json: checks(22, 44, 6),
      raw_json: raw(22, 44, 6, 310.2, POOL.redFlag),
      github_url: 'https://github.com/neet-dev/neet',
      builder_score: 12,
      builder_verdict: 'red_flag',
      builder_reasons: JSON.stringify(['repo forked yesterday, one commit', 'only contributor created this week']),
      builder_checked_at: at,
    },
    unknown: {
      ...base,
      token: T.unknown,
      name: 'Kinetic Cat',
      symbol: 'KCAT',
      onchain_status: 'pass',
      onchain_score: 68,
      onchain_reasons: JSON.stringify(['41 holders', 'top 10 hold 29%', 'creator holds 1.5%']),
      checks_json: checks(41, 29, 1.5),
      raw_json: JSON.stringify({ note: 'numbers stored elsewhere', pool: { poolId: POOL.unknown } }),
      github_url: 'https://github.com/kcat/kcat',
      builder_score: null,
      builder_verdict: 'unknown',
      builder_reasons: JSON.stringify(['github api failed: 502']),
      builder_checked_at: at,
    },
    refused: {
      ...base,
      token: T.refused,
      name: 'Bundled Coin',
      symbol: 'BNDL',
      onchain_status: 'refused',
      onchain_score: 22,
      onchain_reasons: JSON.stringify(['refused: bundles 41% (3 wallets)', '9 holders']),
      checks_json: checks(9, 77, 18),
      raw_json: raw(9, 77, 18, 50),
      github_url: null,
      builder_score: null,
      builder_verdict: null,
      builder_reasons: null,
      builder_checked_at: null,
    },
    lowScore: {
      ...base,
      token: T.lowScore,
      name: 'Low Score',
      symbol: 'LOW',
      onchain_status: 'pass',
      onchain_score: 55,
      onchain_reasons: JSON.stringify(['21 holders']),
      checks_json: checks(21, 49, 9),
      raw_json: raw(21, 49, 9, 80),
      github_url: null,
      builder_score: null,
      builder_verdict: 'none',
      builder_reasons: null,
      builder_checked_at: at,
    },
    nasty: {
      ...base,
      token: T.nasty,
      name: `<b>FREE</b> airdrop at scam.io @scamchannel ${RLO}evil`,
      symbol: '$<i>SCAM</i>',
      onchain_status: 'pass',
      onchain_score: 90,
      onchain_reasons: JSON.stringify(['<script>alert(1)</script> 50 holders']),
      checks_json: checks(50, 20, 1),
      raw_json: raw(50, 20, 1, 999, `${POOL.good}"><b>pool</b>`),
      github_url: 'javascript:alert(1)',
      builder_score: 80,
      builder_verdict: 'ok',
      builder_reasons: JSON.stringify(['see https://evil.example/x for details']),
      builder_checked_at: at,
    },
  };
}

export function insertSignal(row: SignalRow): void {
  db()
    .prepare(
      `insert or replace into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json,
        raw_json, github_url, github_source, github_others, builder_score, builder_verdict, builder_reasons, builder_facts,
        builder_checked_at, updated_at)
       values (@token, @name, @symbol, @scanned_at, @onchain_status, @onchain_score, @onchain_reasons, @checks_json,
        @raw_json, @github_url, @github_source, @github_others, @builder_score, @builder_verdict, @builder_reasons, @builder_facts,
        @builder_checked_at, @updated_at)`,
    )
    .run(row);
}

export function insertAll(at = now()): Record<keyof typeof T, SignalRow> {
  const rows = sampleRows(at);
  for (const r of Object.values(rows)) insertSignal(r);
  return rows;
}

/** Em dash, en dash and their lookalikes. */
export const DASHES = new RegExp('[\\u2012-\\u2015\\u2212\\uFE58\\uFE63\\uFF0D]');
