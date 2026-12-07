/**
 * The "What a builder needs" panel on /builders is static text for visitors.
 * These tests keep its numbers in step with the rules the code really uses:
 * the scan rules, the builder rules and score, and config/risk.json.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUILDER_RULES } from '../../src/builder/checks.js';
import { BUILDER_SCORE } from '../../src/builder/score.js';
import { SCAN_RULES } from '../../src/scan/rules.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const html = readFileSync(join(ROOT, 'src', 'web', 'public', 'builders.html'), 'utf8');
const risk = JSON.parse(readFileSync(join(ROOT, 'config', 'risk.json'), 'utf8')) as { minOnchainScore: number };

const section = (id: string): string => new RegExp(`<ul class="b-rules" id="${id}">([\\s\\S]*?)</ul>`).exec(html)?.[1] ?? '';

describe('/builders: what a builder needs', () => {
  it('the on-chain rules match the scanner', () => {
    const onchain = section('rules-onchain');
    expect(onchain).toContain(`At least ${SCAN_RULES.minHolders} holders`);
    expect(onchain).toContain(`top 10 wallets hold under ${SCAN_RULES.maxTop10Pct}% of the supply`);
    expect(onchain).toContain(`creator holds under ${SCAN_RULES.maxCreatorPct}% of the supply`);
    expect(onchain).toContain(`Under ${SCAN_RULES.maxBundlePct}% of the supply bought in the launch block and the ${SCAN_RULES.bundleWindowBlocks} blocks after it`);
    expect(onchain).toContain(`A pool fee under ${SCAN_RULES.maxFeePips / 10_000}%`);
    expect(onchain).toContain(`A market cap at most ${SCAN_RULES.maxEntryMultiple}x the launch price when it passes`);
    expect(onchain).toMatch(/Paired with HYPE/);
    expect(onchain).toMatch(/no token tax/);
    expect(onchain).toMatch(/buy and sell test/);
    expect(html).toContain(`score at least <span class="num">${risk.minOnchainScore}</span> of 100 on chain`);
  });

  it('the GitHub rules match the builder check and its score', () => {
    const builder = section('rules-builder');
    expect(builder).toContain(`${BUILDER_RULES.matureRepoDays} days or more counts fully, under ${BUILDER_RULES.youngRepoDays} days does not count`);
    expect(builder).toContain(
      `${BUILDER_RULES.goodCommits} or more commits on at least ${BUILDER_RULES.goodDays} days, across ${BUILDER_RULES.goodSpanDays} days or more`,
    );
    expect(builder).toContain('a fork needs 10 or more commits of its own');
    for (const step of ['public', 'matches the project', 'contributors', 'releases', 'README', 'CI', 'license']) expect(builder).toContain(step);
    expect(html).toContain(`score of at least <span class="num">${BUILDER_SCORE.ok}</span> of 100 and no red flag`);
  });
});
