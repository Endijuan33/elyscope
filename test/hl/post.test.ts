/**
 * Hyperliquid signal posts (POST_DRY_RUN, the test default): the signal rule
 * (GitHub link, no red flag, min score, fresh), the chain labels and the
 * "signal only" line, the buttons, dedupe, the hourly limit shared with the
 * Montra signals, and that no 'call' is ever written (nothing can be bought).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { db, useTestDb } from '../../src/db.js';
import { formatHlSignal, hlPostRef, HL_SIGNAL_ONLY } from '../../src/hl/format.js';
import { pendingHlSignals, postPendingHlSignals } from '../../src/hl/post.js';
import { getHl, hlKey } from '../../src/hl/store.js';
import { publishHlSignal, resetPostingStateForTest } from '../../src/posting/index.js';
import { postMarkup } from '../../src/posting/store.js';
import { setPaused } from '../../src/state.js';
import { A, insertHl } from './rows.js';
import { NOW } from './mock.js';

let printed = '';
beforeEach(() => {
  useTestDb();
  resetPostingStateForTest();
  setPaused(false, 'test');
  printed = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    printed += String(chunk);
    return true;
  });
  vi.stubGlobal('fetch', async () => {
    throw new Error('network is off in tests');
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const row = (chain: 'hyperevm' | 'hypercore', a: string) => getHl(hlKey(chain, a))!;

describe('Hyperliquid signal posts', () => {
  it('the same rule as Montra: a pass with a GitHub link, no red flag, the min score, fresh', () => {
    insertHl('hyperevm', A.good);
    insertHl('hyperevm', A.noGithub, { github: null, verdict: 'none' });
    insertHl('hyperevm', A.redFlag, { verdict: 'red_flag' });
    insertHl('hyperevm', A.low, { score: 40 });
    insertHl('hyperevm', A.skip, { status: 'skip' });
    insertHl('hypercore', A.core, { at: NOW - 7 * 3600 });
    expect(pendingHlSignals(25, NOW).map((r) => r.address)).toEqual([A.good]);
  });

  it('labels the chain and says the agent does not trade it, with the buttons and no dashes', () => {
    insertHl('hyperevm', A.good);
    insertHl('hypercore', A.core);
    const evm = formatHlSignal(row('hyperevm', A.good), { siteUrl: 'https://elyscope.fun' }, NOW);
    expect(evm.telegram).toContain('Hyperliquid (HyperEVM)');
    expect(evm.telegram).toContain(HL_SIGNAL_ONLY);
    expect(HL_SIGNAL_ONLY).toBe('Signal only, the agent does not trade this.');
    expect(evm.telegram).toContain(A.good);
    expect(evm.telegram).not.toMatch(/[\u2013\u2014]/);
    expect(evm.x).toBeNull();
    const urls = evm.buttons!.inline_keyboard.flat().map((b) => b.url);
    expect(urls).toEqual([
      'https://dexscreener.com/hyperevm/0xaaaa000000000000000000000000000000000001',
      'https://github.com/goodbuilder/good',
      'https://x.com/goodbuilder',
      'https://elyscope.fun/terminal',
    ]);
    const core = formatHlSignal(row('hypercore', A.core), { siteUrl: 'https://elyscope.fun' }, NOW);
    expect(core.telegram).toContain('Hyperliquid (HyperCore spot)');
    expect(core.buttons!.inline_keyboard[0]![0]!.url).toBe('https://dexscreener.com/hyperliquid/0xcccc0000000000000000000000000001');
  });

  it('posts once per token to the bot subscribers (a dry-run row with its buttons), never a call', async () => {
    insertHl('hyperevm', A.good);
    insertHl('hypercore', A.core);
    const r = await postPendingHlSignals(NOW);
    expect(r).toEqual({ candidates: 2, posted: 2, stoppedBy: null });
    const posts = db().prepare(`select * from posts order by id`).all() as Array<{ id: number; kind: string; ref: string; channel: string; dry_run: number }>;
    // same completion time: ordered by key
    expect(posts.map((p) => [p.kind, p.ref, p.channel, p.dry_run])).toEqual([
      ['signal', `hl:hypercore:${A.core}`, 'telegram', 1],
      ['signal', `hl:hyperevm:${A.good}`, 'telegram', 1],
    ]);
    expect(postMarkup(posts[1]!.id)!.inline_keyboard.flat().some((b) => b.text.includes('DexScreener'))).toBe(true);
    expect(printed).toContain('Hyperliquid (HyperEVM)');
    expect((db().prepare(`select count(*) n from posts where kind = 'call'`).get() as { n: number }).n).toBe(0);
    // dedupe: nothing left to post, and a direct second publish is refused
    expect(pendingHlSignals(25, NOW)).toEqual([]);
    const again = await publishHlSignal(hlPostRef(row('hyperevm', A.good)), formatHlSignal(row('hyperevm', A.good), { siteUrl: config.siteUrl }, NOW));
    expect(again).toMatchObject({ posted: false, reason: 'duplicate' });
  });

  it('shares the hourly signal limit with the Montra signals, and stops while paused', async () => {
    const t = Math.floor(Date.now() / 1000);
    const ins = db().prepare(`insert into posts (kind, ref, channel, dry_run, message_id, body, created_at) values ('signal', ?, 'telegram', 1, null, 'x', ?)`);
    for (let i = 0; i < 6; i++) ins.run(`0x${String(i).padStart(40, '0')}`, t - 60);
    insertHl('hyperevm', A.good);
    const r = await postPendingHlSignals(NOW);
    expect(r.posted).toBe(0);
    expect(r.stoppedBy).toMatch(/^rate limited/);
    db().exec('delete from posts');
    setPaused(true, 'test');
    expect(await postPendingHlSignals(NOW)).toMatchObject({ posted: 0, stoppedBy: 'paused' });
  });

  it('refuses a ref that is not a Hyperliquid ref (a bare address could look like a Montra token)', async () => {
    insertHl('hyperevm', A.good);
    const msg = formatHlSignal(row('hyperevm', A.good), { siteUrl: config.siteUrl }, NOW);
    expect(await publishHlSignal(A.good, msg)).toMatchObject({ posted: false, reason: 'invalid Hyperliquid signal ref' });
    expect(await publishHlSignal('hl:elysium:0x1', msg)).toMatchObject({ posted: false });
  });
});
