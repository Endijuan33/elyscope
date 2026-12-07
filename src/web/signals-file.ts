/**
 * data/signals.json: the latest 100 on-chain passes, the same JSON as
 * GET /signals.json. Rewritten (atomically) only when the signals table or
 * the signal posts changed. Called by the poster loop.
 */
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { signalsJson, signalsVersion } from './data.js';

export const SIGNALS_FILE = join(config.root, 'data', 'signals.json');

let lastVersion: string | null = null;

/** Writes the file when something changed. Returns true when it wrote. */
export function syncSignalsFile(path = SIGNALS_FILE): boolean {
  const version = signalsVersion();
  if (version === lastVersion) return false;
  const body = `${JSON.stringify(signalsJson({ status: 'pass', limit: 100 }), null, 2)}\n`;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o644 });
  renameSync(tmp, path);
  lastVersion = version;
  return true;
}

/** Tests only. */
export function resetSignalsFileStateForTest(): void {
  lastVersion = null;
}
