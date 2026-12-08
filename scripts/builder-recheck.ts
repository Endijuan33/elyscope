/**
 * `pnpm builder-recheck <token>`: runs the builder check again for one token that
 * passed on chain, with today's rules, and stores the result like the scanner does.
 * For a verdict made under an older rule (for example "brand-new account" was a red
 * flag before it became a plain failed check). Read-only towards the chain: no key,
 * no transaction; GitHub is read with GITHUB_TOKEN when it is set.
 */
import { runBuilderCheck } from '../src/builder/index.js';
import { getSignal } from '../src/scan/store.js';

const token = process.argv.slice(2).find((a) => a !== '--');
if (!token || !/^0x[0-9a-fA-F]{40}$/.test(token)) {
  process.stderr.write('usage: pnpm builder-recheck <token address>\n');
  process.exit(2);
}
const before = getSignal(token.toLowerCase());
if (!before) {
  process.stderr.write(`${token} was never scanned\n`);
  process.exit(1);
}
const out = await runBuilderCheck(token);
const after = getSignal(token.toLowerCase());
process.stdout.write(
  `${before.symbol ?? token}: ${before.builder_verdict ?? 'none'} ${before.builder_score ?? ''} -> ${after?.builder_verdict ?? 'none'} ${after?.builder_score ?? ''}\n` +
    `${JSON.stringify(out.reasons ?? [], null, 0)}\n`,
);
