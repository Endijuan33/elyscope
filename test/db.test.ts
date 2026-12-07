/** Every process opens SQLite through openDatabase(): WAL plus a busy timeout, so a short write lock waits instead of failing. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUSY_TIMEOUT_MS, db, migrate, openDatabase, useTestDb } from '../src/db.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('openDatabase', () => {
  it('sets the busy timeout and WAL on a database file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'elyscope-db-'));
    dirs.push(dir);
    const d = openDatabase(join(dir, 'x.sqlite'));
    expect(BUSY_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
    expect(d.pragma('busy_timeout', { simple: true })).toBe(BUSY_TIMEOUT_MS);
    expect(String(d.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
    // a second connection (another process) gets the same settings
    const other = openDatabase(join(dir, 'x.sqlite'));
    expect(other.pragma('busy_timeout', { simple: true })).toBe(BUSY_TIMEOUT_MS);
    d.close();
    other.close();
  });

  it('the shared handle has the busy timeout too', () => {
    useTestDb();
    expect(db().pragma('busy_timeout', { simple: true })).toBe(BUSY_TIMEOUT_MS);
  });

  it('adds positions.parked_at to an older database (migration)', () => {
    const d = useTestDb();
    expect((d.pragma('table_info(positions)') as Array<{ name: string }>).map((c) => c.name)).toContain('parked_at');
    migrate(d); // idempotent
    expect((d.pragma('table_info(positions)') as Array<{ name: string }>).filter((c) => c.name === 'parked_at')).toHaveLength(1);
  });
});
