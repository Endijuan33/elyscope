/**
 * Phase 5: re-run the launch read-back checks on a deployed FeeSplitter.
 * Read-only: no key, no transaction.
 *
 *   pnpm verify-splitter <splitter> [--token <address>]
 *   pnpm verify-splitter <splitter> --expect <recipient1>,<recipient2>
 *   pnpm verify-splitter <splitter> --test      (expects TEST_BUYBACK, TEST_AGENT; needs them in the environment)
 *
 * Default expectation: recipients() = [BUYBACK_ADDRESS, AGENT_ADDRESS] in that
 * order, shares() = [5000, 5000]; then the pool pays the splitter, its fee is
 * locked, it is HYPE-paired with a known hook, and the Montra API reports
 * recipientKind 'splitter' for the token.
 *
 * Exit code: 0 when every check passes, 1 when one fails, 2 when one could not be read.
 */
import { isAddress } from 'viem';
import { config, type Address } from '../src/config.js';
import { isEntryPoint } from '../src/jobs/util.js';
import { errMsg } from '../src/log.js';
import { checkLines, verifySplitter } from './launch.js';

const USAGE = 'usage: pnpm verify-splitter <splitter> [--token <address>] [--expect <a>,<b> | --test]';

export async function main(argv: string[], out: (line: string) => void = (l) => console.log(l)): Promise<number> {
  const [splitter, ...rest] = argv;
  if (!splitter || !isAddress(splitter)) {
    out(USAGE);
    return 2;
  }
  let token: Address | null = null;
  let expected: [Address, Address] | null = null;
  let labels: [string, string] = ['BUYBACK', 'AGENT'];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--token') {
      const t = rest[++i];
      if (!t || !isAddress(t)) {
        out(USAGE);
        return 2;
      }
      token = t;
    } else if (a === '--expect') {
      const parts = (rest[++i] ?? '').split(',').map((s) => s.trim());
      if (parts.length !== 2 || !parts.every((p) => isAddress(p))) {
        out(USAGE);
        return 2;
      }
      expected = [parts[0] as Address, parts[1] as Address];
      labels = ['recipient 1', 'recipient 2'];
    } else if (a === '--test') {
      const b = config.wallets.TEST_BUYBACK;
      const g = config.wallets.TEST_AGENT;
      if (!b || !g) {
        out('TEST_BUYBACK_ADDRESS / TEST_AGENT_ADDRESS are not in the environment: pass --expect <test-buyback>,<test-agent>');
        return 2;
      }
      expected = [b, g];
      labels = ['TEST_BUYBACK', 'TEST_AGENT'];
    } else {
      out(USAGE);
      return 2;
    }
  }
  if (!expected) {
    const b = config.wallets.BUYBACK;
    const g = config.wallets.AGENT;
    if (!b || !g) {
      out('BUYBACK_ADDRESS / AGENT_ADDRESS are not set: pass --expect <a>,<b>');
      return 2;
    }
    expected = [b, g];
  }

  const res = await verifySplitter({ splitter: splitter as Address, expected, labels, token });
  out(`FeeSplitter ${splitter}${res.token ? `, token ${res.token}` : ''}`);
  for (const line of checkLines(res.checks)) out(line);
  if (res.ok) {
    out('RESULT OK');
    return 0;
  }
  const failed = res.checks.some((c) => c.ok === false);
  out(failed ? 'RESULT FAILED' : 'RESULT INCOMPLETE: some checks could not be read, run it again later');
  return failed ? 1 : 2;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e: unknown) => {
      console.error(`verify-splitter error: ${errMsg(e)}`);
      process.exit(1);
    });
}
