/**
 * `pnpm builders-reset <token> "<note>"`: a human reset of a Builders List entry
 * back to active ('removed' is otherwise final). The reset is journaled and
 * posted like any status change, and the builder is re-checked at the next
 * jobs tick. Read-only towards the chain: no key, no transaction.
 */
import { getListed, resetBuilder } from '../src/builder/list.js';

const [token, ...rest] = process.argv.slice(2).filter((a) => a !== '--');
if (!token || !/^0x[0-9a-fA-F]{40}$/.test(token)) {
  process.stderr.write('usage: pnpm builders-reset <token address> "<note>"\n');
  process.exit(2);
}
const row = getListed(token);
if (!row) {
  process.stderr.write(`${token} is not on the Builders List\n`);
  process.exit(1);
}
const id = resetBuilder(token, rest.join(' ').trim());
process.stdout.write(id === null ? `${token} is already active\n` : `${token}: ${row.status} -> active (status change ${id})\n`);
