/**
 * Regression tests for core bugs found while building (all fixed in the core):
 * - safety flags parsed fail-open (DRY_RUN=yes and POST_DRY_RUN=1 meant "off"),
 * - a dry-run simulation was refused when the answering RPC does not serve state
 *   overrides (rpc.montramarkets.xyz answers -32602).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendTx } from '../../src/sender.js';
import * as S from './support.js';

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  const { fakePublicClient } = await import('./support.js');
  return { ...actual, publicClient: fakePublicClient };
});
vi.mock('../../src/montra/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/montra/core.js')>();
  const { fakeCore } = await import('./support.js');
  return { ...actual, ...fakeCore };
});

describe('src/config.ts: safety flags fail safe (only the exact string "false" turns one off)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('DRY_RUN=yes means dry-run', async () => {
    vi.stubEnv('DRY_RUN', 'yes');
    vi.resetModules();
    const { config } = await import('../../src/config.js');
    expect(config.dryRun).toBe(true);
  });

  it('POST_DRY_RUN=1 means print-only', async () => {
    vi.stubEnv('POST_DRY_RUN', '1');
    vi.resetModules();
    const { config } = await import('../../src/config.js');
    expect(config.postDryRun).toBe(true);
  });

  it('DRY_RUN=false (any case, spaces trimmed) is the only way off', async () => {
    vi.stubEnv('DRY_RUN', ' FALSE ');
    vi.resetModules();
    const { config } = await import('../../src/config.js');
    expect(config.dryRun).toBe(false);
  });

  it('X_ENABLED=1 does not enable X (enable switches need exactly "true")', async () => {
    vi.stubEnv('X_ENABLED', '1');
    vi.resetModules();
    const { config } = await import('../../src/config.js');
    expect(config.xEnabled).toBe(false);
  });

  it('sending also needs exactly DRY_RUN=false in .env at send time', async () => {
    vi.stubEnv('DRY_RUN', 'yes');
    vi.resetModules();
    const { liveAllowedNow } = await import('../../src/sender.js');
    expect(liveAllowedNow()).toBe(false);
  });
});

describe('src/sender.ts: dry-run simulation on an RPC that does not serve state overrides', () => {
  beforeAll(() => S.quietLogs());
  beforeEach(() => {
    vi.clearAllMocks();
    S.useFixedClock();
    S.resetWorld();
    S.insertCapital(S.hype(4));
    S.chainState.noStateOverride = true; // rpc.montramarkets.xyz answers -32602 to eth_call + stateOverride
  });
  afterEach(() => S.cleanupWorld());

  it('a dry-run self_test still simulates: the eth_call is retried without the override', async () => {
    const out = await sendTx(S.selfTestReq());
    expect(out.status).toBe('simulated');
    expect(out.note).toMatch(/without a balance override/);
    expect(S.fakePublicClient.call).toHaveBeenCalledTimes(2);
  });
});
