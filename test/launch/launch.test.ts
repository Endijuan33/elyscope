/**
 * scripts/launch.ts and scripts/verify-splitter.ts with every Montra call and
 * the send function mocked. Nothing here can launch, upload or send.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.TEST_BUYBACK_ADDRESS = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  process.env.TEST_AGENT_ADDRESS = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
});

const HOOK = '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC';
const E18 = 10n ** 18n;

const m = vi.hoisted(() => ({
  rows: [] as unknown[],
  status: { enabled: true, fee: 0n },
  live: false,
  held: [] as string[],
  sends: [] as Array<{ role: string; purpose: string; value?: bigint; to: string }>,
  inputs: [] as Array<Record<string, unknown>>,
  uploads: [] as string[],
  meta: null as Record<string, unknown> | null,
  outcome: null as Record<string, unknown> | null,
  parsed: null as Record<string, unknown> | null,
  splitterState: null as Record<string, unknown> | null,
  pool: null as Record<string, unknown> | null,
  apiToken: null as Record<string, unknown> | null,
}));

vi.mock('../../src/montra/launch.js', () => ({
  listRows: vi.fn(async () => m.rows),
  launchStatus: vi.fn(async () => m.status),
  predictToken: vi.fn(async () => '0x9999999999999999999999999999999999999999'),
  buildLaunch: vi.fn((input: Record<string, unknown>, value: bigint) => {
    m.inputs.push(input);
    return { to: '0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15', data: '0x1aunch', value };
  }),
  parseLaunchLogs: vi.fn(() => m.parsed),
}));

vi.mock('../../src/montra/api.js', () => ({
  uploadImage: vi.fn(async () => {
    m.uploads.push('image');
    return { uri: 'ipfs://image-cid' };
  }),
  uploadMetadata: vi.fn(async (doc: Record<string, unknown>) => {
    m.uploads.push('metadata');
    m.meta = doc;
    return { uri: 'ipfs://metadata-cid' };
  }),
  getToken: vi.fn(async () => m.apiToken),
}));

vi.mock('../../src/montra/pool.js', () => ({ getPoolInfo: vi.fn(async () => m.pool) }));
vi.mock('../../src/montra/splitter.js', () => ({
  readSplitter: vi.fn(async () => {
    if (!m.splitterState) throw new Error('no splitter');
    return m.splitterState;
  }),
}));

vi.mock('../../src/sender.js', () => ({
  liveAllowedNow: () => m.live,
  sendTx: vi.fn(async (req: { role: string; purpose: string; value?: bigint; to: string }) => {
    m.sends.push(req);
    return m.outcome ?? { ok: true, status: 'simulated', dryRun: true, sendId: 1 };
  }),
}));

vi.mock('../../src/env.js', async (orig) => ({
  ...(await orig<typeof import('../../src/env.js')>()),
  heldRoles: () => m.held,
}));

import { buildPlan, confirmRecipients, formatTable, parseArgs, runLaunch, verifySplitter, type LaunchDeps } from '../../scripts/launch.js';
import { main as verifyMain } from '../../scripts/verify-splitter.js';

const AGENT = '0x1111111111111111111111111111111111111111';
const BUYBACK = '0x2222222222222222222222222222222222222222';
const SPLITTER = '0x7777777777777777777777777777777777777777';
const TOKEN = '0x9999999999999999999999999999999999999999';

const row = (configId: number, tierPct: number, over: Record<string, unknown> = {}) => ({
  configId: BigInt(configId),
  moduleSetId: 0n,
  quote: '0x0000000000000000000000000000000000000000',
  quoteIsNative: true,
  totalFeePips: tierPct * 10_000,
  tierPct,
  enabled: true,
  hook: HOOK,
  tokenMaster: '0x00000000000000000000000000000000000000a1',
  splitterMaster: '0x00000000000000000000000000000000000000a2',
  baseSupply: 1_000_000_000n * E18,
  earlyBuyFeeStartPips: 0,
  earlyBuyFeeWindow: 0,
  ...over,
});

let dir = '';
let out: string[] = [];
let answers: string[] = [];
let asked: string[] = [];

function deps(): LaunchDeps {
  return {
    ask: async (q) => {
      asked.push(q);
      return answers.shift() ?? '';
    },
    out: (l) => out.push(l),
    readImage: () => new Uint8Array([137, 80, 78, 71]),
    launchDocPath: (test) => join(dir, test ? 'LAUNCH-TEST.md' : 'LAUNCH.md'),
    apiRetries: 0,
    apiDelayMs: 0,
  };
}

beforeEach(() => {
  m.rows = [
    row(0, 1),
    row(1, 2),
    row(2, 2, { quoteIsNative: false, quote: '0x00000000000000000000000000000000000000c1' }), // KNTQ pair: never picked
    row(3, 3, { enabled: false }),
    row(4, 5),
    row(5, 10),
    // like the live factory: the same tiers again with anti-snipe windows (never picked by default)
    row(7, 2, { earlyBuyFeeStartPips: 990_000, earlyBuyFeeWindow: 60 }),
    row(8, 2, { earlyBuyFeeStartPips: 990_000, earlyBuyFeeWindow: 300 }),
    row(9, 1, { earlyBuyFeeStartPips: 990_000, earlyBuyFeeWindow: 60 }),
    row(10, 3, { earlyBuyFeeStartPips: 990_000, earlyBuyFeeWindow: 60 }),
  ];
  m.status = { enabled: true, fee: E18 / 10n };
  m.live = false;
  m.held = [];
  m.sends = [];
  m.inputs = [];
  m.uploads = [];
  m.meta = null;
  m.outcome = null;
  m.parsed = null;
  m.splitterState = null;
  m.pool = null;
  m.apiToken = null;
  dir = mkdtempSync(join(tmpdir(), 'elyscope-launch-test-'));
  out = [];
  answers = [];
  asked = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('arguments', () => {
  it('requires --tier, with no default', () => {
    expect(() => parseArgs([])).toThrow(/--tier <pct> is required/);
    expect(() => parseArgs(['--tier'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--tier', 'two'])).toThrow(/percentage/);
  });

  it('defaults to a dry run of Elyscope / ESCOPE with no first buy', () => {
    const a = parseArgs(['--tier', '2']);
    expect(a).toMatchObject({ tier: 2, confirm: false, test: false, name: 'Elyscope', symbol: 'ESCOPE', firstBuyHype: '0', supplyTokens: 0n, salt: null });
  });

  it('refuses contradictions and unknown flags', () => {
    expect(() => parseArgs(['--tier', '2', '--dry-run', '--confirm'])).toThrow(/cannot be used together/);
    expect(() => parseArgs(['--tier', '2', '--test', '--name', 'Other'])).toThrow(/TESTSPLIT/);
    expect(() => parseArgs(['--tier', '2', '--first-buy', '-1'])).toThrow(/first-buy/);
    expect(() => parseArgs(['--tier', '2', '--recipient', AGENT])).toThrow(/unknown argument/);
  });

  it('--test always launches TESTSPLIT', () => {
    expect(parseArgs(['--tier', '1', '--test'])).toMatchObject({ test: true, name: 'TESTSPLIT', symbol: 'TESTSPLIT' });
  });
});

describe('the plan and its table', () => {
  it('picks the enabled HYPE-paired row of the tier and splits 5000 / 5000 to [BUYBACK, AGENT]', async () => {
    const p = await buildPlan(parseArgs(['--tier', '2']));
    expect(p.row.configId).toBe(1n);
    expect(p.recipients).toEqual([BUYBACK, AGENT]);
    expect(p.labels).toEqual(['BUYBACK', 'AGENT']);
    expect(p.shares).toEqual([5000, 5000]);
    expect(p.firstBuy).toBe(0n);
    expect(p.value).toBe(E18 / 10n); // the launch fee alone
    expect(p.salt).toMatch(/^0x[0-9a-f]{64}$/);
    expect(p.problems).toEqual([]);
    expect(p.warnings).toEqual([]);
    const again = await buildPlan(parseArgs(['--tier', '2']));
    expect(again.salt).not.toBe(p.salt); // a fresh random salt each run
  });

  it('--test uses the throwaway wallets', async () => {
    const p = await buildPlan(parseArgs(['--tier', '1', '--test']));
    expect(p.recipients).toEqual(['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']);
    expect(p.labels).toEqual(['TEST_BUYBACK', 'TEST_AGENT']);
  });

  it('refuses a tier with no enabled HYPE-paired row and says which exist', async () => {
    await expect(buildPlan(parseArgs(['--tier', '3']))).rejects.toThrow(
      /no enabled HYPE-paired 3% row without an anti-snipe fee\. Enabled HYPE-paired rows without an anti-snipe fee: 1% \(config id 0\), 2% \(config id 1\), 5% \(config id 4\), 10% \(config id 5\)\. Anti-snipe windows offered for 3%: 60 s/,
    );
  });

  it('asks for --config-id when several rows match, and only accepts one of them', async () => {
    m.rows.push(row(6, 2));
    await expect(buildPlan(parseArgs(['--tier', '2']))).rejects.toThrow(/2 rows match .*config ids 1, 6\): review them and pass --config-id/);
    expect((await buildPlan(parseArgs(['--tier', '2', '--config-id', '6']))).row.configId).toBe(6n);
    await expect(buildPlan(parseArgs(['--tier', '2', '--config-id', '2']))).rejects.toThrow(/is not an enabled HYPE-paired 2% row/);
    await expect(buildPlan(parseArgs(['--tier', '2', '--config-id', '7']))).rejects.toThrow(/is not an enabled HYPE-paired 2% row/); // anti-snipe row
  });

  it('an anti-snipe window is used only when asked for, and then exactly that one', async () => {
    const p = await buildPlan(parseArgs(['--tier', '2', '--anti-snipe', '60']));
    expect(p.row.configId).toBe(7n);
    expect(p.warnings.join(' ')).toMatch(/anti-snipe fee: buys pay up to 99% right after launch, falling to 2% over 60 s/);
    expect(formatTable(p).join('\n')).toContain('starts at 99% and falls to the tier over 60 s');
    await expect(buildPlan(parseArgs(['--tier', '2', '--anti-snipe', '45']))).rejects.toThrow(/Anti-snipe windows offered for 2%: 60 s, 300 s/);
    expect(() => parseArgs(['--tier', '2', '--anti-snipe', '0'])).toThrow(/whole seconds/);
  });

  it('warns for 5% and above: our own scanner refuses such pools', async () => {
    const p = await buildPlan(parseArgs(['--tier', '5']));
    expect(p.warnings.join(' ')).toMatch(/5% or more: Elyscope's own scanner refuses/);
  });

  it('blocks a first buy above risk.launch.maxFirstBuyHype and launches that are switched off', async () => {
    m.status = { enabled: false, fee: 0n };
    const p = await buildPlan(parseArgs(['--tier', '2', '--first-buy', '0.5']));
    expect(p.problems.join(' ')).toMatch(/maxFirstBuyHype/);
    expect(p.problems.join(' ')).toMatch(/launchEnabled\(\) is false/);
    expect(p.value).toBe(E18 / 2n); // fee 0 + first buy
  });

  it('prints every launch argument in a readable table', async () => {
    const p = await buildPlan(parseArgs(['--tier', '2', '--salt', `0x${'ab'.repeat(32)}`, '--twitter', 'https://x.com/elyscope']));
    const t = formatTable(p).join('\n');
    for (const needle of [
      'name                 Elyscope',
      'symbol               ESCOPE',
      'metadataURI          ipfs://dry-run-placeholder-metadata (placeholder)',
      'profile.logo         ipfs://dry-run-placeholder-image (placeholder)',
      'profile.description',
      'socials.twitter      https://x.com/elyscope',
      'socials.telegram     (empty)',
      'configId             1',
      'fee tier             2% (20000 pips), HYPE-paired',
      `hook                 ${HOOK} (the pinned LaunchHook)`,
      "supply               0 = the row's own: 1,000,000,000 tokens",
      `salt                 0x${'ab'.repeat(32)}`,
      `feeRecipients[0]     ${BUYBACK}  BUYBACK`,
      `feeRecipients[1]     ${AGENT}  AGENT`,
      'feeShares            [5000, 5000] = 50% / 50%, permanent',
      'firstBuyAmount       0 HYPE (no first buy)',
      'firstBuyMinOut       0',
      'permit               none',
      'launch fee           0.1 HYPE',
      'value                0.1 HYPE = launch fee + first buy',
      `predicted token      ${TOKEN}`,
    ]) {
      expect(t).toContain(needle);
    }
    expect(t).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('dry run', () => {
  it('simulates through sendTx with placeholder URIs and uploads nothing', async () => {
    const res = await runLaunch(parseArgs(['--tier', '2']), deps());
    expect(res.status).toBe('simulated');
    expect(m.sends).toEqual([expect.objectContaining({ role: 'DEPLOYER', purpose: 'launch', value: E18 / 10n })]);
    expect(m.inputs[0]).toMatchObject({
      metadataURI: 'ipfs://dry-run-placeholder-metadata',
      logo: 'ipfs://dry-run-placeholder-image',
      feeRecipients: [BUYBACK, AGENT],
      feeShares: [5000, 5000],
      configId: 1n,
      firstBuyAmount: 0n,
    });
    expect(m.uploads).toEqual([]);
    expect(asked).toEqual([]);
    expect(out.join('\n')).toMatch(/DRY RUN OK/);
  });

  it('refuses without --confirm when DRY_RUN is false (sendTx would really send)', async () => {
    m.live = true;
    const res = await runLaunch(parseArgs(['--tier', '2']), deps());
    expect(res.status).toBe('refused');
    expect(res.reason).toMatch(/DRY_RUN is false/);
    expect(m.sends).toEqual([]);
    expect(m.uploads).toEqual([]);
  });

  it('reports the send function refusing the simulation', async () => {
    m.outcome = { ok: false, status: 'refused', dryRun: true, sendId: 1, reason: 'fee recipients must be exactly [BUYBACK, AGENT]' };
    const res = await runLaunch(parseArgs(['--tier', '2']), deps());
    expect(res.status).toBe('refused');
    expect(res.reason).toMatch(/fee recipients must be exactly/);
  });
});

describe('live launch (everything mocked)', () => {
  beforeEach(() => {
    m.live = true;
    m.held = ['DEPLOYER'];
  });

  it('refuses --confirm while DRY_RUN is in force, or without the DEPLOYER key, before asking anything', async () => {
    m.live = false;
    expect((await runLaunch(parseArgs(['--tier', '2', '--confirm']), deps())).reason).toMatch(/DRY_RUN is not false/);
    m.live = true;
    m.held = [];
    expect((await runLaunch(parseArgs(['--tier', '2', '--confirm']), deps())).reason).toMatch(/does not hold the DEPLOYER key/);
    expect(asked).toEqual([]);
    expect(m.sends).toEqual([]);
  });

  it('refuses when a typed recipient does not match: no upload, no send', async () => {
    answers = [BUYBACK, '0x1111111111111111111111111111111111111112'];
    const res = await runLaunch(parseArgs(['--tier', '2', '--confirm']), deps());
    expect(res.status).toBe('refused');
    expect(res.reason).toMatch(/fee recipient 2 \(AGENT\) does not match/);
    expect(asked).toHaveLength(2);
    expect(m.uploads).toEqual([]);
    expect(m.sends).toEqual([]);
  });

  it('refuses a mixed-case address with a broken checksum', async () => {
    const p = await buildPlan(parseArgs(['--tier', '2', '--confirm']));
    p.recipients = ['0x52908400098527886E0F7030069857D2E4169EE7', AGENT]; // EIP-55 example address
    const typos = ['0x52908400098527886e0F7030069857D2E4169EE7', AGENT]; // one letter case flipped
    const answersFor = [...typos];
    const r = await confirmRecipients(p, async () => answersFor.shift() ?? '');
    expect(r.ok).toBe(false);
    const good = ['0x52908400098527886E0F7030069857D2E4169EE7', AGENT.toLowerCase()];
    expect((await confirmRecipients(p, async () => good.shift() ?? '')).ok).toBe(true);
  });

  it('refuses a blocked plan before asking anything', async () => {
    m.status = { enabled: false, fee: 0n };
    const res = await runLaunch(parseArgs(['--tier', '2', '--confirm']), deps());
    expect(res.status).toBe('refused');
    expect(res.reason).toMatch(/launchEnabled\(\) is false/);
    expect(asked).toEqual([]);
  });

  it('uploads right before sending, then reads everything back and records it in LAUNCH.md', async () => {
    answers = [BUYBACK.toLowerCase(), AGENT];
    const txHash = `0x${'c'.repeat(64)}`;
    m.outcome = { ok: true, status: 'confirmed', dryRun: false, sendId: 1, txHash, logs: [{}] };
    m.parsed = {
      token: TOKEN,
      poolId: `0x${'d'.repeat(64)}`,
      creator: '0x3333333333333333333333333333333333333333',
      configId: 1n,
      feeRecipient: SPLITTER,
      feeLocked: true,
      firstBuyIn: 0n,
      firstBuyOut: 0n,
      splitter: SPLITTER,
      splitterRecipients: [BUYBACK, AGENT],
      splitterShares: [5000, 5000],
    };
    m.splitterState = { address: SPLITTER, recipients: [BUYBACK, AGENT], shares: [5000, 5000], token: TOKEN, quote: '0x0000000000000000000000000000000000000000' };
    m.pool = { recipient: SPLITTER, feeLocked: true, quoteIsNative: true, quote: '0x0000000000000000000000000000000000000000', hookKnown: true, hook: HOOK };
    m.apiToken = { recipientKind: 'splitter', splitter: SPLITTER, raw: { pool: { feeFixed: true } } };

    const res = await runLaunch(parseArgs(['--tier', '2', '--confirm', '--telegram', 'https://t.me/elyscope']), deps());
    expect(res.status).toBe('launched');
    expect(res.verify?.ok).toBe(true);
    expect(m.uploads).toEqual(['image', 'metadata']);
    expect(m.meta).toEqual({
      name: 'Elyscope',
      symbol: 'ESCOPE',
      description: expect.any(String),
      image: 'ipfs://image-cid',
      website: 'https://elyscope.fun',
      telegram: 'https://t.me/elyscope',
    });
    expect(m.inputs[0]).toMatchObject({ metadataURI: 'ipfs://metadata-cid', logo: 'ipfs://image-cid', feeRecipients: [BUYBACK, AGENT], feeShares: [5000, 5000] });
    expect(m.sends).toHaveLength(1);

    const doc = readFileSync(join(dir, 'LAUNCH.md'), 'utf8');
    for (const needle of [txHash, TOKEN, SPLITTER, 'PASS    recipients()', 'PASS    shares(): [5000, 5000]', 'PASS    fee locked', 'PASS    API recipientKind: splitter', `TOKEN_ADDRESS=${TOKEN}`, `SPLITTER_ADDRESS=${SPLITTER}`]) {
      expect(doc).toContain(needle);
    }
    expect(doc).not.toMatch(/[\u2013\u2014]/);
    expect(out.join('\n')).toContain(`Set TOKEN_ADDRESS=${TOKEN} and SPLITTER_ADDRESS=${SPLITTER} in .env`);
  });

  it('an upload failure refuses cleanly: nothing is sent', async () => {
    answers = [BUYBACK, AGENT];
    const api = await import('../../src/montra/api.js');
    vi.mocked(api.uploadMetadata).mockRejectedValueOnce(new Error('uploadMetadata failed: HTTP 429'));
    const res = await runLaunch(parseArgs(['--tier', '2', '--confirm']), deps());
    expect(res.status).toBe('refused');
    expect(res.reason).toMatch(/upload failed: uploadMetadata failed: HTTP 429\. Nothing was sent/);
    expect(m.sends).toEqual([]);
  });

  it('a launch call that cannot be built, or is not for the pinned factory, is refused', async () => {
    const launch = await import('../../src/montra/launch.js');
    m.live = false; // the dry run
    vi.mocked(launch.buildLaunch).mockImplementationOnce(() => {
      throw new Error('buildLaunch: duplicate fee recipient');
    });
    const dry = await runLaunch(parseArgs(['--tier', '2']), deps());
    expect(dry.reason).toMatch(/could not be built: buildLaunch: duplicate fee recipient/);
    m.live = true; // the live launch
    vi.mocked(launch.buildLaunch).mockImplementationOnce((_i, value) => ({ to: '0x000000000000000000000000000000000000dEaD', data: '0x', value }));
    answers = [BUYBACK, AGENT];
    const live = await runLaunch(parseArgs(['--tier', '2', '--confirm']), deps());
    expect(live.reason).toMatch(/not the pinned LaunchFactory\. Nothing was sent/);
    expect(m.sends).toEqual([]);
  });

  it('a reverted launch is still recorded with its tx hash', async () => {
    answers = [BUYBACK, AGENT];
    m.outcome = { ok: false, status: 'failed', dryRun: false, sendId: 1, reason: 'reverted on chain', txHash: `0x${'e'.repeat(64)}` };
    const res = await runLaunch(parseArgs(['--tier', '2', '--confirm']), deps());
    expect(res.status).toBe('failed');
    expect(readFileSync(join(dir, 'LAUNCH.md'), 'utf8')).toContain(`0x${'e'.repeat(64)}`);
  });
});

describe('verifySplitter and pnpm verify-splitter', () => {
  beforeEach(() => {
    m.splitterState = { address: SPLITTER, recipients: [BUYBACK, AGENT], shares: [5000, 5000], token: TOKEN, quote: '0x0000000000000000000000000000000000000000' };
    m.pool = { recipient: SPLITTER, feeLocked: true, quoteIsNative: true, quote: '0x0000000000000000000000000000000000000000', hookKnown: true, hook: HOOK };
    m.apiToken = { recipientKind: 'splitter', splitter: SPLITTER, raw: {} };
  });

  it('fails on recipients in the wrong order', async () => {
    m.splitterState = { ...m.splitterState!, recipients: [AGENT, BUYBACK] };
    const r = await verifySplitter({ splitter: SPLITTER, expected: [BUYBACK, AGENT] });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === 'recipients()')?.ok).toBe(false);
  });

  it('marks an API that has not indexed the token yet as unknown, not as a pass', async () => {
    m.apiToken = null;
    const r = await verifySplitter({ splitter: SPLITTER, expected: [BUYBACK, AGENT], apiRetries: 0 });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === 'API recipientKind')?.ok).toBeNull();
  });

  it('exit codes: 0 all pass, 1 a failure, 2 unreadable or bad usage', async () => {
    const lines: string[] = [];
    expect(await verifyMain([SPLITTER], (l) => lines.push(l))).toBe(0);
    expect(lines.join('\n')).toMatch(/RESULT OK/);
    m.pool = { ...m.pool!, feeLocked: false };
    expect(await verifyMain([SPLITTER], () => undefined)).toBe(1);
    m.pool = { ...m.pool!, feeLocked: true };
    m.apiToken = null;
    expect(await verifyMain([SPLITTER], () => undefined)).toBe(2);
    expect(await verifyMain(['not-an-address'], () => undefined)).toBe(2);
    expect(await verifyMain([SPLITTER, '--expect', `${AGENT},${BUYBACK}`], () => undefined)).toBe(1);
  });
});
