/**
 * Kill switch and pause flag.
 *
 * KILL (hard stop): a file named KILL in the project root. While it exists the
 * send function refuses EVERY transaction (hard safety rule). Code can create
 * it (Telegram /kill, the drawdown stop) but nothing in the code ever removes
 * it: only a human can.
 *
 * PAUSED (soft stop): a flag in SQLite that survives restarts. While set, no
 * new posts and no new buys; sells and exits stay allowed so positions can be
 * closed. Set and cleared by the owner through Telegram /pause and /resume.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { config } from './config.js';
import { kvGet, kvSet } from './db.js';

export function isKilled(): boolean {
  return existsSync(config.killFile);
}

export function tripKill(reason: string, by: string): void {
  try {
    writeFileSync(config.killFile, `${new Date().toISOString()} ${by}: ${reason}\n`, { flag: 'wx' });
  } catch {
    // Already exists: it stays tripped.
  }
}

export function isPaused(): boolean {
  return kvGet('paused') === '1';
}

export function setPaused(paused: boolean, by: string): void {
  kvSet('paused', paused ? '1' : '0');
  kvSet('paused_by', `${by} ${new Date().toISOString()}`);
}
