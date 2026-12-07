/**
 * publish() in POST_DRY_RUN mode (the default): prints, records dry_run = 1
 * rows, never touches the network. A file database (not :memory:) so a
 * "restart" (fresh modules, same file) can be tested.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const paths = vi.hoisted(() => {
  const tag = `${process.pid}-${Date.now()}`;
  process.env.DB_PATH = `/tmp/elyscope-publish-test-${tag}.sqlite`;
  process.env.KILL_FILE = `/tmp/elyscope-publish-test-KILL-${tag}`;
  return { db: process.env.DB_PATH, kill: process.env.KILL_FILE, signals: `/tmp/elyscope-publish-test-signals-${tag}.json` };
});

import { config } from '../../src/config.js';
import { db, now } from '../../src/db.js';
import { publish, resetPostingStateForTest } from '../../src/posting/index.js';
import { pendingSignals, postPendingSignals, SIGNAL_MAX_AGE_SEC } from '../../src/posting/loop.js';
import type { CallPayload } from '../../src/posting/types.js';
import { loadRisk, setRiskOverrideForTest } from '../../src/risk.js';
import { setPaused } from '../../src/state.js';
import { subscribe } from '../../src/posting/subscribers.js';
import { resetSignalsFileStateForTest, syncSignalsFile } from '../../src/web/signals-file.js';
import { DASHES, insertAll, insertSignal, POOL, sampleRows, T } from './fixtures.js';

const fetchMock = vi.fn(async () => {
  throw new Error('network is off in tests');
});
vi.stubGlobal('fetch', fetchMock);

let printed = '';
beforeEach(() => {
  expect(config.postDryRun).toBe(true);
  db().exec('delete from signals; delete from posts; delete from kv; delete from settlements; delete from subscribers; delete from broadcasts;');
  resetPostingStateForTest();
  setRiskOverrideForTest(null);
  printed = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    printed += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setRiskOverrideForTest(null);
  rmSync(paths.kill, { force: true });
});

afterAll(() => {
  for (const p of [paths.db, `${paths.db}-wal`, `${paths.db}-shm`, paths.kill, paths.signals]) rmSync(p, { force: true });
});

const postRows = (kind: string, ref: string) =>
  db().prepare('select * from posts where kind = ? and ref = ? order by id').all(kind, ref) as Array<{
    id: number;
    channel: string;
    dry_run: number;
    body: string;
    message_id: string | null;
  }>;

const call: CallPayload = {
  token: T.good,
  symbol: 'ZELYSIUM',
  name: 'Zelysium',
  sizeHype: '0.16',
  sizeUsd: 10,
  onchainScore: 84,
  builderScore: 72,
  builderVerdict: 'ok',
  githubUrl: null,
  dryRun: true,
};

describe('signals in POST_DRY_RUN', () => {
  it('prints the passing samples with a GitHub link, records dry_run rows, and never posts the others', async () => {
    insertAll();
    for (const token of [T.good, T.unknown]) {
      const r = await publish('signal', token, { token });
      expect(r.posted, token).toBe(true);
      const rows = postRows('signal', token);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ channel: 'telegram', dry_run: 1, message_id: null });
    }
    const refused = await publish('signal', T.refused, { token: T.refused });
    expect(refused.posted).toBe(false);
    expect(refused.reason).toBe('on-chain refused: never posted');
    expect(postRows('signal', T.refused)).toHaveLength(0);

    const low = await publish('signal', T.lowScore, { token: T.lowScore });
    expect(low.posted).toBe(false);
    expect(low.reason).toContain('below the posting minimum 60');

    // Owner rule: no GitHub link, no signal; a red flag is never a signal.
    const noGithub = await publish('signal', T.noGithub, { token: T.noGithub });
    expect(noGithub).toMatchObject({ posted: false, reason: 'no GitHub link: signals need one' });
    const redFlag = await publish('signal', T.redFlag, { token: T.redFlag });
    expect(redFlag).toMatchObject({ posted: false, reason: 'builder red flag: never posted as a signal' });
    expect(postRows('signal', T.noGithub)).toHaveLength(0);
    expect(postRows('signal', T.redFlag)).toHaveLength(0);

    expect(printed).toContain('[POST_DRY_RUN] telegram signal');
    expect(printed).toContain('Signal: Zelysium ($ZELYSIUM)');
    expect(printed).toContain(`DexScreener (https://dexscreener.com/elysium/${POOL.good}) | Montra (https://montramarkets.xyz/token/${T.good})`);
    expect(printed).not.toContain('Builder: no builder evidence');
    expect(printed).not.toContain('Bundled Coin');
    expect(printed).not.toMatch(DASHES);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for the builder check: a pass without a stored verdict is not posted', async () => {
    const row = { ...sampleRows().good, builder_verdict: null, builder_score: null, builder_checked_at: null };
    insertSignal(row);
    expect(pendingSignals()).toEqual([]);
    const r = await publish('signal', T.good, { token: T.good });
    expect(r).toMatchObject({ posted: false, reason: 'builder check not stored yet' });
  });

  it('one post per token ever, also after a restart', async () => {
    insertAll();
    expect((await publish('signal', T.good, { token: T.good })).posted).toBe(true);
    const again = await publish('signal', T.good.toUpperCase().replace('0X', '0x'), { token: T.good });
    expect(again).toMatchObject({ posted: false, reason: 'duplicate' });

    // Restart: fresh modules (a new db handle on the same file).
    vi.resetModules();
    const fresh = await import('../../src/posting/index.js');
    const freshLoop = await import('../../src/posting/loop.js');
    const r = await fresh.publish('signal', T.good, { token: T.good });
    expect(r).toMatchObject({ posted: false, reason: 'duplicate' });
    expect(freshLoop.pendingSignals()).not.toContain(T.good);
    expect(postRows('signal', T.good)).toHaveLength(1);
  });

  it('respects the hourly limit and the loop stops there', async () => {
    const risk = loadRisk();
    setRiskOverrideForTest({ ...risk, posting: { ...risk.posting, maxPostsPerHour: 1 } });
    insertAll();
    const pass = await postPendingSignals();
    expect(pass.posted).toBe(1);
    expect(pass.stoppedBy).toContain('rate limited');
    const first = postRows('signal', T.good).length === 1 ? T.good : T.unknown;
    const other = first === T.good ? T.unknown : T.good;
    const second = await publish('signal', other, { token: other });
    expect(second.posted).toBe(false);
    expect(second.reason).toContain('rate limited');
    const posted = db().prepare(`select count(*) n from posts where kind = 'signal' and channel = 'telegram'`).get() as { n: number };
    expect(posted.n).toBe(1);
  });

  it('the loop picks fresh, unposted, eligible signals only (oldest first)', () => {
    const t = now();
    const rows = sampleRows(t);
    insertSignal({ ...rows.good, scanned_at: t - 100, builder_checked_at: t - 90 });
    insertSignal({ ...rows.noGithub, scanned_at: t - 50, builder_checked_at: t - 40 });
    insertSignal({ ...rows.redFlag, scanned_at: t - SIGNAL_MAX_AGE_SEC - 60, builder_checked_at: t - SIGNAL_MAX_AGE_SEC - 50 });
    insertSignal(rows.refused);
    insertSignal(rows.lowScore);
    expect(pendingSignals()).toEqual([T.good]);
  });
});

describe('PAUSED, KILL, calls and payloads', () => {
  it('PAUSED stops signal, call and recap posts; exits and alerts still go', async () => {
    insertAll();
    setPaused(true, 'test');
    try {
      expect(await publish('signal', T.good, { token: T.good })).toMatchObject({ posted: false, reason: 'paused' });
      expect(await publish('call', T.good, call)).toMatchObject({ posted: false, reason: 'paused' });
      const recap = await publish('recap', '2026-W49', {
        week: '2026-W49',
        trades: 1,
        winRatePct: 100,
        realizedHype: '0.1',
        realizedUsd: null,
        feesInHype: '0',
        burnedWeek: null,
        burnedTotal: null,
        walletValueHype: '1',
        nextSettlement: 'Sun 20:00 (Tunis)',
      });
      expect(recap).toMatchObject({ posted: false, reason: 'paused' });
      expect((await postPendingSignals()).stoppedBy).toBe('paused');
      const alert = await publish('alert', 'kill-1', { level: 'error', message: 'KILL tripped' });
      expect(alert.posted).toBe(true);
      const exit = await publish('exit', '7', {
        positionId: 7,
        token: T.good,
        symbol: 'ZELYSIUM',
        reason: 'stop loss -35%',
        soldTokens: '10',
        proceedsHype: '0.1',
        pnlHype: '-0.06',
        pnlPct: -37.5,
        txHash: null,
        dryRun: true,
      });
      expect(exit.posted).toBe(true);
    } finally {
      setPaused(false, 'test');
    }
  });

  it('a call records its posts row before publish() returns, the way sendTx() looks for it', async () => {
    const r = await publish('call', T.good, call);
    expect(r.posted).toBe(true);
    const risk = loadRisk();
    const row = db()
      .prepare(`select id from posts where kind = 'call' and ref = ? and created_at >= ? limit 1`)
      .get(T.good.toLowerCase(), now() - risk.callMaxAgeSec) as { id: number } | undefined;
    expect(row?.id).toBe(r.postIds[0]);
    expect(printed).toContain('Call: the agent is buying Zelysium ($ZELYSIUM)');
  });

  it('KILL blocks calls (no buy can follow), not signals', async () => {
    insertAll();
    writeFileSync(paths.kill, 'test\n');
    const r = await publish('call', T.good, call);
    expect(r.posted).toBe(false);
    expect(r.reason).toContain('KILL');
    expect(postRows('call', T.good)).toHaveLength(0);
    expect((await publish('signal', T.good, { token: T.good })).posted).toBe(true);
  });

  it('refuses malformed payloads instead of posting them', async () => {
    const wei = await publish('call', T.good, { ...call, sizeHype: '160000000000000000000000000000' });
    expect(wei.posted).toBe(false);
    expect(wei.reason).toContain('looks like wei');
    const badRef = await publish('call', T.noGithub, call);
    expect(badRef).toMatchObject({ posted: false, reason: 'ref does not match the payload token' });
    const notAddress = await publish('signal', 'hello', { token: 'hello' as `0x${string}` });
    expect(notAddress.posted).toBe(false);
    const alert = await publish('alert', 'a1', { level: 'loud', message: 'x' } as never);
    expect(alert.posted).toBe(false);
    expect(postRows('call', T.good)).toHaveLength(0);
  });

  it('prints the would-be broadcast once, not once per subscriber, and sends nothing', async () => {
    insertAll();
    for (const id of [1001, 1002, 1003]) subscribe(id);
    const r = await publish('signal', T.good, { token: T.good });
    expect(r.posted).toBe(true);
    expect(printed.split('[POST_DRY_RUN] telegram signal').length - 1).toBe(1);
    expect(printed).toContain('(to 3 bot subscribers)');
    expect((db().prepare('select count(*) n from broadcasts').get() as { n: number }).n).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a dry-run call with zero subscribers still counts for the dry-run gate', async () => {
    const r = await publish('call', T.good, call);
    expect(r.posted).toBe(true);
    expect(postRows('call', T.good)).toEqual([expect.objectContaining({ channel: 'telegram', dry_run: 1 })]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('alerts dedupe on their ref', async () => {
    expect((await publish('alert', 'gas-low-1', { level: 'warn', message: 'balance below the gas reserve' })).posted).toBe(true);
    expect(await publish('alert', 'gas-low-1', { level: 'warn', message: 'balance below the gas reserve' })).toMatchObject({
      posted: false,
      reason: 'duplicate',
    });
    expect(printed).toContain('(to owner chat)');
  });
});

describe('data/signals.json', () => {
  it('writes the latest passes with builder fields, and only rewrites on change', async () => {
    resetSignalsFileStateForTest();
    insertAll();
    expect(syncSignalsFile(paths.signals)).toBe(true);
    const j = JSON.parse(readFileSync(paths.signals, 'utf8')) as {
      signals: Array<{
        token: string;
        builder: { verdict: string; score: unknown; reasons: string[]; githubUrl: string | null };
        dexscreenerUrl: string | null;
      }>;
    };
    const tokens = j.signals.map((s) => s.token);
    expect(tokens).toContain(T.good);
    expect(tokens).not.toContain(T.refused);
    const good = j.signals.find((s) => s.token === T.good)!;
    expect(good.builder).toMatchObject({ verdict: 'ok', score: 72, githubUrl: 'https://github.com/zelysium-labs/zelysium-protocol' });
    expect(good.builder.reasons[0]).toBe('4 contributors, commits over 3 months');
    expect(good.dexscreenerUrl).toBe(`https://dexscreener.com/elysium/${POOL.good}`);
    const none = j.signals.find((s) => s.token === T.noGithub)!;
    expect(none.builder).toMatchObject({ verdict: 'none', githubUrl: null });
    expect(none.dexscreenerUrl).toBeNull();
    expect(syncSignalsFile(paths.signals)).toBe(false);
    await publish('signal', T.good, { token: T.good });
    expect(syncSignalsFile(paths.signals)).toBe(true);
    expect(existsSync(paths.signals)).toBe(true);
  });
});
