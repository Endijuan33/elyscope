/**
 * /signals.json with the Hyperliquid rows: a chain field on every row, the
 * Hyperliquid rows with their own links (no Montra link), the chain filter,
 * the per-chain counts and the post links of Hyperliquid signal posts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, now, useTestDb } from '../../src/db.js';
import { signalsJson, signalsVersion } from '../../src/web/data.js';
import { insertAll, T } from '../posting/fixtures.js';
import { A, insertHl } from './rows.js';

vi.stubGlobal('fetch', async () => {
  throw new Error('network is off in tests');
});

beforeEach(() => {
  useTestDb();
});

describe('/signals.json with Hyperliquid', () => {
  it('every row has a chain; Hyperliquid rows carry their own links and say signal only', () => {
    const t = now();
    insertAll(t - 100_000);
    insertHl('hyperevm', A.good, { at: t });
    insertHl('hypercore', A.core, { at: t, verdict: 'red_flag' });
    insertHl('hyperevm', A.skip, { at: t, status: 'skip' });
    db().prepare(`insert into posts (kind, ref, channel, dry_run, message_id, body, created_at) values ('signal', ?, 'telegram', 1, null, 'x', ?)`).run(`hl:hyperevm:${A.good}`, t);

    const all = signalsJson({ status: 'all', limit: 100 });
    expect(all.chain).toBe('all');
    expect(new Set(all.signals.map((s) => s.chain))).toEqual(new Set(['elysium', 'hyperevm', 'hypercore']));
    const ely = all.signals.find((s) => s.token === T.good)!;
    expect(ely).toMatchObject({ chain: 'elysium', chainLabel: 'Elysium (Montra)' });
    const hl = all.signals.find((s) => s.token === A.good)!;
    expect(hl).toMatchObject({
      chain: 'hyperevm',
      chainLabel: 'Hyperliquid (HyperEVM)',
      isSignal: true,
      montraUrl: null,
      dexscreenerUrl: `https://dexscreener.com/hyperevm/${A.good}`,
      xUrl: 'https://x.com/goodbuilder',
      signalOnly: true,
    });
    expect(hl.builder).toMatchObject({ verdict: 'ok', githubUrl: 'https://github.com/goodbuilder/good' });
    expect(hl.numbers).toMatchObject({ holders: 320, liquidityUsd: 45000, marketCapNowUsd: 'unknown', creatorPct: 'unknown' });
    expect(hl.post).toMatchObject({ mode: 'dry_run' });
    expect('ref' in hl).toBe(false);
    // newest launch first across chains: the Hyperliquid rows launched after the Montra samples
    expect(all.signals[0]!.chain).not.toBe('elysium');
    const skip = all.signals.find((s) => s.token === A.skip)!;
    expect(skip.why).toBe('liquidity $45k');
    expect(all.chainCounts.hyperliquid).toMatchObject({ scanned: 3, passed: 2, signals: 1, redFlag: 1, skipped: 1 });
    expect(all.counts).toEqual(all.chainCounts.elysium);
  });

  it('the chain filter and the signal rule', () => {
    const t = now();
    insertAll(t - 100_000);
    insertHl('hyperevm', A.good, { at: t });
    insertHl('hyperevm', A.noGithub, { at: t, github: null, verdict: 'none' });
    const ely = signalsJson({ status: 'all', limit: 100, chain: 'elysium' });
    expect(ely.signals.every((s) => s.chain === 'elysium')).toBe(true);
    const hl = signalsJson({ status: 'all', limit: 100, chain: 'hyperliquid' });
    expect(hl.signals.map((s) => s.token).sort()).toEqual([A.good, A.noGithub].sort());
    const sig = signalsJson({ status: 'signal', limit: 100, chain: 'hyperliquid' });
    expect(sig.signals.map((s) => s.token)).toEqual([A.good]);
    // 'new' and 'old' rows (never scanned) are never shown
    db().prepare(`update hl_signals set status = 'old' where address = ?`).run(A.noGithub);
    expect(signalsJson({ status: 'all', limit: 100, chain: 'hyperliquid' }).signals.map((s) => s.token)).toEqual([A.good]);
  });

  it('data/signals.json is rewritten when a Hyperliquid row changes', () => {
    insertHl('hyperevm', A.good);
    const v1 = signalsVersion();
    db().prepare(`update hl_signals set updated_at = updated_at + 5`).run();
    expect(signalsVersion()).not.toBe(v1);
  });
});
