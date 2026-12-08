/**
 * Late confirmation in the posts and on the site: a builder ok the project has
 * not confirmed is shown and posted as "not confirmed by the project yet",
 * never as a plain ok; once a re-check confirms it (with a fresh on-chain
 * pass), the "Confirmed by the project" post goes out once. POST_DRY_RUN: no
 * network, dry_run rows only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { db, now } from '../../src/db.js';
import { formatSignal } from '../../src/posting/format.js';
import { publish, resetPostingStateForTest } from '../../src/posting/index.js';
import { CONFIRMED_MAX_AGE_SEC, pendingConfirmations, pendingSignals, postPendingSignals } from '../../src/posting/loop.js';
import { confirmationOf, isUnconfirmedOk, signalView, verdictLabel, type SignalRow } from '../../src/posting/signal-view.js';
import { setRiskOverrideForTest } from '../../src/risk.js';
import { notListedReason, signalsJson } from '../../src/web/data.js';
import { DASHES, insertSignal, sampleRows, T } from './fixtures.js';

vi.stubGlobal(
  'fetch',
  vi.fn(async () => {
    throw new Error('network is off in tests');
  }),
);

const OWNER = { ownerLogin: 'zelysium-labs', ownerType: 'org', ownerCreatedAt: '2022-01-01T00:00:00Z', fork: false, forkOk: true, larp: null };
const UNCONFIRMED = JSON.stringify({ evidence: { strongMatch: false, strongWhy: [], tokenLink: 'claimed', claimed: ['the repo links the project website'], ...OWNER } });
const CONFIRMED = JSON.stringify({ evidence: { strongMatch: true, strongWhy: ['the repo names the token address'], tokenLink: 'acknowledged', claimed: [], ...OWNER } });
const UNCONFIRMED_REASONS = JSON.stringify(['not confirmed: neither the repo nor its website names this token', '4 contributors, commits over 3 months']);

function good(facts: string, at = now(), reasons?: string): SignalRow {
  const r = { ...sampleRows(at).good, builder_facts: facts };
  if (reasons) r.builder_reasons = reasons;
  insertSignal(r);
  return r;
}

const setConfirm = (state: string | null, confirmedAt: number | null, token: string = T.good): void => {
  db().prepare('update signals set confirm_state = ?, confirmed_at = ? where token = ?').run(state, confirmedAt, token);
};
const telegramBodies = (kind: string, ref: string = T.good): string[] =>
  (db().prepare(`select body from posts where kind = ? and ref = ? and channel = 'telegram'`).all(kind, ref) as Array<{ body: string }>).map((r) => r.body);
const stored = (token: string = T.good): SignalRow => db().prepare('select * from signals where token = ?').get(token) as SignalRow;

beforeEach(() => {
  expect(config.postDryRun).toBe(true);
  db().exec('delete from signals; delete from posts; delete from kv; delete from broadcasts; delete from launches;');
  resetPostingStateForTest();
  setRiskOverrideForTest(null);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('reading the confirmation', () => {
  it('confirmed, unconfirmed, or nothing to say (no evidence, bad JSON, the owner switch off)', () => {
    expect(confirmationOf(CONFIRMED)).toBe('confirmed');
    expect(confirmationOf(UNCONFIRMED)).toBe('unconfirmed');
    expect(confirmationOf(null)).toBeNull();
    expect(confirmationOf('not json')).toBeNull();
    // requireTokenAck off makes the one-way match strong again: not "unconfirmed".
    expect(confirmationOf(JSON.stringify({ evidence: { strongMatch: true, tokenLink: 'claimed' } }))).toBeNull();
    expect(isUnconfirmedOk('ok', UNCONFIRMED)).toBe(true);
    expect(isUnconfirmedOk('weak', UNCONFIRMED)).toBe(false);
    expect(verdictLabel('ok', 'unconfirmed')).toBe('builder not confirmed by the project');
    expect(verdictLabel('ok', 'confirmed')).toBe('builder ok');
  });
});

describe('an unconfirmed ok is shown and posted as unconfirmed', () => {
  it('the signal post says "not confirmed by the project yet" with a warning, never "Builder: ok"', async () => {
    good(UNCONFIRMED, now(), UNCONFIRMED_REASONS);
    expect(pendingSignals()).toEqual([T.good]);
    const r = await publish('signal', T.good, { token: T.good });
    expect(r.posted).toBe(true);
    const [body] = telegramBodies('signal');
    expect(body).toContain('<b>Builder: not confirmed by the project yet, score 72/100</b>');
    expect(body).toContain('neither the repo nor its website names this token yet');
    expect(body).not.toContain('Builder: ok');
    // The stored "not confirmed: ..." reason is not repeated under the warning.
    expect(body).not.toContain('not confirmed: neither');
    expect(body).toContain('4 contributors, commits over 3 months');
    expect(body).not.toMatch(DASHES);

    const x = formatSignal(signalView(stored()), { siteUrl: 'https://elyscope.fun' }).x!;
    expect(x).toContain('Builder not confirmed by the project yet, score 72/100');
    expect(x).not.toMatch(/Builder ok/);
  });

  it('the site: label, warning tone data and plain text instead of an ok; not listed for that reason', () => {
    good(UNCONFIRMED, now(), UNCONFIRMED_REASONS);
    db().prepare(`insert into launches (token, launched_at, source, first_seen_at) values (?, ?, 'chain', ?)`).run(T.good, now() - 3600, now() - 3600);
    const row = signalsJson({ status: 'signal', limit: 10, chain: 'elysium' }).signals.find((s) => s.token === T.good) as unknown as {
      builder: { verdict: string; label: string; confirmation: string | null; confirmText: string | null };
    };
    expect(row.builder).toMatchObject({ verdict: 'ok', label: 'builder not confirmed by the project', confirmation: 'unconfirmed' });
    expect(row.builder.confirmText).toBe(
      'Not confirmed by the project yet: neither the repo nor its website names this token, so the agent does not buy it. Checked again every 10 min until 6 h after the launch.',
    );
    expect(notListedReason(stored())).toBe('not confirmed by the project yet: neither the repo nor its website names this token');

    // Past the window it says so.
    db().prepare('update launches set launched_at = ? where token = ?').run(now() - 7 * 3600, T.good);
    const late = signalsJson({ status: 'signal', limit: 10, chain: 'elysium' }).signals.find((s) => s.token === T.good) as unknown as { builder: { confirmText: string } };
    expect(late.builder.confirmText).toBe('Not confirmed by the project within 6 h of the launch: never bought.');
  });

  it('a token confirmed at its first check reads as confirmed, in the post and on the site', async () => {
    good(CONFIRMED);
    await publish('signal', T.good, { token: T.good });
    const [body] = telegramBodies('signal');
    expect(body).toContain('<b>Builder: ok, score 72/100</b>');
    expect(body).toContain('Confirmed by the project: the repo names the token address');
    const row = signalsJson({ status: 'signal', limit: 10, chain: 'elysium' }).signals.find((s) => s.token === T.good) as unknown as { builder: { label: string; confirmText: string } };
    expect(row.builder).toMatchObject({ label: 'builder ok', confirmText: 'Confirmed by the project (the repo names the token address).' });
  });
});

describe('a late confirmation is posted once', () => {
  it('"Confirmed by the project" goes out once, never again, and the plain signal is not posted on top of it', async () => {
    const t = now();
    good(CONFIRMED, t);
    setConfirm('confirmed', t);
    db().prepare(`insert into launches (token, launched_at, source, first_seen_at) values (?, ?, 'chain', ?)`).run(T.good, t - 2 * 3600 - 300, t - 2 * 3600 - 300);
    expect(pendingSignals()).toEqual([]);
    expect(pendingConfirmations()).toEqual([T.good]);

    const pass = await postPendingSignals();
    expect(pass).toMatchObject({ posted: 1, stoppedBy: null });
    const bodies = telegramBodies('confirmed');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('<b>Confirmed by the project: Zelysium ($ZELYSIUM)</b>');
    expect(bodies[0]).toContain('The project confirmed this token 2 h 5 min after launch. On-chain checks run again at the confirmation: passed.');
    expect(bodies[0]).not.toMatch(DASHES);
    // Telegram only: no X post for a confirmation.
    expect(db().prepare(`select count(*) n from posts where kind = 'confirmed' and channel <> 'telegram'`).get()).toEqual({ n: 0 });

    expect(pendingConfirmations()).toEqual([]);
    expect((await postPendingSignals()).posted).toBe(0);
    expect((await publish('confirmed', T.good, { token: T.good })).reason).toBe('duplicate');
    expect((await publish('signal', T.good, { token: T.good })).reason).toBe('confirmed by the project later: posted as the confirmation');
    expect(telegramBodies('confirmed')).toHaveLength(1);
    expect(telegramBodies('signal')).toHaveLength(0);

    const row = signalsJson({ status: 'signal', limit: 10, chain: 'elysium' }).signals.find((s) => s.token === T.good) as unknown as { builder: { confirmText: string } };
    expect(row.builder.confirmText).toBe('Confirmed by the project 2 h 5 min after the launch (the repo names the token address). The on-chain checks ran again at that moment and passed.');
  });

  it('an unconfirmed signal already posted still gets its one confirmation post', async () => {
    const t = now();
    good(UNCONFIRMED, t - 1800, UNCONFIRMED_REASONS);
    await postPendingSignals();
    expect(telegramBodies('signal')).toHaveLength(1);
    // the re-check confirms it later
    db().prepare('update signals set builder_facts = ?, builder_checked_at = ?, scanned_at = ? where token = ?').run(CONFIRMED, t, t, T.good);
    setConfirm('confirmed', t);
    await postPendingSignals();
    expect(telegramBodies('confirmed')).toHaveLength(1);
    expect(telegramBodies('signal')).toHaveLength(1);
  });

  it('never without a fresh on-chain pass, and not hours later', async () => {
    const t = now();
    good(CONFIRMED, t);
    setConfirm('onchain_failed', null);
    expect(pendingConfirmations()).toEqual([]);
    expect(pendingSignals()).toEqual([]);
    expect((await publish('confirmed', T.good, { token: T.good })).reason).toBe('not a late confirmation with a fresh on-chain pass');
    expect((await publish('signal', T.good, { token: T.good })).reason).toBe('confirmed by the project, but the fresh on-chain re-check refused it');

    setConfirm('confirmed', t - CONFIRMED_MAX_AGE_SEC - 1);
    expect(pendingConfirmations()).toEqual([]);
    expect(telegramBodies('confirmed')).toHaveLength(0);
  });
});
