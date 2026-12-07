/**
 * Monitoring (phase 7). Every alert goes to the owner through
 * publish('alert', ...) (alerts always go out, PAUSED or not) and is written to
 * the `alerts` table, posted or not.
 *
 * Alerts, each once per incident (state kept in kv under monitor:*):
 * - a job error: the jobs service calls alertJobError(); at most one per job per 30 min
 * - a missed settlement: no settlements row for the latest weekly slot 30 min after it
 *   (only slots after the jobs service first started), a settlement waiting for
 *   /approve for more than 12 h, a settlement marked failed
 * - AGENT or BUYBACK below the gas reserve, live only, once per dip
 * - a new KILL file, once per trip (with the line written into it), and once when removed
 * - a stale heartbeat: kv 'heartbeat:<service>', or the trading agent's 'agent:heartbeat',
 *   older than 10 min, once per stall (services other than the jobs service itself;
 *   inert until a service writes one)
 */
import { readFileSync, statSync } from 'node:fs';
import { formatEther, parseEther } from 'viem';
import { config } from '../config.js';
import { db, kvGet, kvSet, now } from '../db.js';
import { walletBalanceWei } from '../ledger.js';
import { errMsg, logger } from '../log.js';
import type { AlertPayload } from '../posting/types.js';
import { loadRisk, type Risk } from '../risk.js';
import { isKilled } from '../state.js';
import { formatSlot, isoWeekLabel, parseSchedule, prevRun } from './schedule.js';
import { configuredLive, plain, safePublish } from './util.js';

const log = logger('jobs.monitor');

const JOB_ERROR_EVERY_SEC = 1800;
const MISSED_GRACE_SEC = 1800;
const PENDING_REMIND_SEC = 12 * 3600;
const HEARTBEAT_STALE_SEC = 600;
/** The trading agent's heartbeat row (HEARTBEAT_KEY in src/agent/loop.ts): JSON, `at` in unix seconds. */
const AGENT_HEARTBEAT_KEY = 'agent:heartbeat';

function agentHeartbeatAt(json: string): number | null {
  try {
    const at = (JSON.parse(json) as { at?: unknown }).at;
    return typeof at === 'number' && Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/**
 * Sends one alert to the owner and records it. `ref` makes it unique: the posts
 * table refuses a second post with the same kind and ref, so a repeated call is
 * a no-op on the channels. Never throws.
 */
export async function sendAlert(
  kind: string,
  ref: string,
  level: AlertPayload['level'],
  message: string,
): Promise<boolean> {
  const text = plain(message).slice(0, 1000);
  const res = await safePublish('alert', `${kind}:${ref}`, { level, message: text });
  try {
    db().prepare('insert into alerts (at, kind, message, sent) values (?, ?, ?, ?)').run(now(), kind, text, res.posted ? 1 : 0);
  } catch (e) {
    log.error('could not record alert', { kind, error: errMsg(e) });
  }
  const data = { kind, level, message: text, posted: res.posted, reason: res.reason };
  if (level === 'info') log.info('alert', data);
  else log.warn('alert', data);
  return res.posted;
}

/** A job threw or failed. At most one alert per job per 30 minutes. */
export async function alertJobError(job: string, error: unknown): Promise<void> {
  const key = `monitor:joberr:${job}`;
  const last = Number(kvGet(key) ?? 0);
  const t = now();
  const msg = errMsg(error);
  if (t - last < JOB_ERROR_EVERY_SEC) {
    log.warn('job error (alert throttled)', { job, error: msg });
    return;
  }
  kvSet(key, String(t));
  await sendAlert('job_error', `${job}:${t}`, 'error', `Job ${job} failed: ${msg}`);
}

export interface KillState {
  /** Changes when the KILL file is created again (its mtime). */
  marker: string;
  /** First line of the file (who tripped it and why). */
  text: string;
}

export interface MonitorDeps {
  nowMs(): number;
  killState(): KillState | null;
  /** Live as configured (DRY_RUN=false). Gas checks only run live. */
  live(): boolean;
  balance(role: 'AGENT' | 'BUYBACK'): Promise<bigint | null>;
}

function readKillState(): KillState | null {
  if (!isKilled()) return null;
  try {
    const st = statSync(config.killFile);
    const text = (readFileSync(config.killFile, 'utf8').split('\n')[0] ?? '').trim().slice(0, 200);
    return { marker: String(Math.floor(st.mtimeMs)), text };
  } catch {
    return { marker: 'unreadable', text: '' };
  }
}

const defaultDeps: MonitorDeps = {
  nowMs: () => Date.now(),
  killState: readKillState,
  live: configuredLive,
  balance: (role) => walletBalanceWei(role, false),
};

export interface MonitorReport {
  alerts: string[];
  notes: string[];
}

export async function runMonitor(partial: Partial<MonitorDeps> = {}): Promise<MonitorReport> {
  const d: MonitorDeps = { ...defaultDeps, ...partial };
  const report: MonitorReport = { alerts: [], notes: [] };
  const nowSec = Math.floor(d.nowMs() / 1000);
  const fire = async (kind: string, ref: string, level: AlertPayload['level'], message: string): Promise<void> => {
    report.alerts.push(`${kind}: ${plain(message)}`);
    await sendAlert(kind, ref, level, message);
  };

  // KILL: once per trip, once when removed.
  const kill = d.killState();
  const seen = kvGet('monitor:kill') ?? '';
  if (kill && seen !== kill.marker) {
    kvSet('monitor:kill', kill.marker);
    await fire(
      'kill',
      kill.marker,
      'error',
      `KILL is set${kill.text ? ` (${kill.text})` : ''}. Every transaction is blocked, sells included, until a human removes the KILL file.`,
    );
  } else if (!kill && seen) {
    kvSet('monitor:kill', '');
    await fire('kill_cleared', seen, 'info', 'The KILL file was removed. Transactions can go out again if DRY_RUN=false.');
  }

  let risk: Risk;
  try {
    risk = loadRisk();
  } catch (e) {
    report.notes.push(`risk config invalid: ${errMsg(e)}`);
    return report;
  }

  // Gas reserve (live only).
  if (d.live()) {
    const reserve = parseEther(String(risk.gasReserveHype));
    for (const role of ['AGENT', 'BUYBACK'] as const) {
      if (!config.wallets[role]) continue;
      const key = `monitor:low:${role}`;
      let balance: bigint | null = null;
      try {
        balance = await d.balance(role);
      } catch (e) {
        report.notes.push(`${role} balance read failed: ${errMsg(e)}`);
      }
      if (balance === null) continue;
      if (balance < reserve) {
        if (kvGet(key) !== '1') {
          kvSet(key, '1');
          const dip = Number(kvGet(`${key}:count`) ?? 0) + 1;
          kvSet(`${key}:count`, String(dip));
          await fire(
            'low_gas',
            `${role}:${dip}`,
            'warn',
            `${role} holds ${formatEther(balance)} HYPE, under the ${risk.gasReserveHype} HYPE gas reserve. Its transactions are refused until it is funded.`,
          );
        }
      } else if (kvGet(key) === '1') {
        kvSet(key, '0');
      }
    }
  }

  // Settlements: missed slot, waiting for approval, failed.
  try {
    const tz = risk.timezone;
    const slot = prevRun(parseSchedule(risk.settlement.schedule), new Date(d.nowMs()), tz);
    const slotSec = Math.floor(slot.getTime() / 1000);
    const week = isoWeekLabel(slot, tz);
    const firstStart = Number(kvGet('jobs:first_start') ?? NaN);
    if (Number.isFinite(firstStart) && slotSec > firstStart && nowSec > slotSec + MISSED_GRACE_SEC) {
      const row = db().prepare('select id from settlements where week = ? limit 1').get(week);
      const key = `monitor:missed:${week}`;
      if (!row && kvGet(key) !== '1') {
        kvSet(key, '1');
        await fire(
          'missed_settlement',
          week,
          'error',
          `No settlement was recorded for ${week} (due ${formatSlot(slot, tz)}). Check the jobs service, then run it by hand: tsx src/jobs/run.ts settle`,
        );
      }
    }
    const pending = db()
      .prepare(`select id, week, at from settlements where status = 'pending_approval'`)
      .all() as Array<{ id: number; week: string; at: number }>;
    for (const p of pending) {
      const key = `monitor:pending:${p.id}`;
      if (nowSec - p.at > PENDING_REMIND_SEC && kvGet(key) !== '1') {
        kvSet(key, '1');
        await fire('settlement_waiting', String(p.id), 'warn', `Settlement ${p.week} (#${p.id}) has waited more than 12 hours for /approve.`);
      }
    }
    const failed = db()
      .prepare(`select id, week, reason from settlements where status = 'failed'`)
      .all() as Array<{ id: number; week: string; reason: string | null }>;
    for (const f of failed) {
      const key = `monitor:failed:${f.id}`;
      if (kvGet(key) !== '1') {
        kvSet(key, '1');
        await fire('settlement_failed', String(f.id), 'error', `Settlement ${f.week} (#${f.id}) failed: ${f.reason ?? 'no reason recorded'}`);
      }
    }
  } catch (e) {
    report.notes.push(`settlement checks failed: ${errMsg(e)}`);
  }

  // Heartbeats of the other services: 'heartbeat:<service>' (unix seconds), and the trading
  // agent's own row 'agent:heartbeat' (JSON with `at`, written after every loop). The agent
  // holds the positions, so a stalled agent must never go unnoticed.
  const beats = db().prepare(`select k, v from kv where k like 'heartbeat:%' or k = ?`).all(AGENT_HEARTBEAT_KEY) as Array<{ k: string; v: string }>;
  for (const b of beats) {
    const isAgent = b.k === AGENT_HEARTBEAT_KEY;
    const service = isAgent ? 'agent' : b.k.slice('heartbeat:'.length);
    if (service === 'jobs') continue; // this process: it cannot report its own stall
    const at = isAgent ? agentHeartbeatAt(b.v) : Number(b.v);
    if (at === null || !Number.isFinite(at)) continue;
    const key = `monitor:stale:${service}`;
    if (nowSec - at > HEARTBEAT_STALE_SEC) {
      if (kvGet(key) !== '1') {
        kvSet(key, '1');
        await fire('stale', `${service}:${at}`, 'error', `The ${service} service has not reported for ${Math.round((nowSec - at) / 60)} minutes. Is it running?`);
      }
    } else if (kvGet(key) === '1') {
      kvSet(key, '0');
      await fire('stale_cleared', `${service}:${at}`, 'info', `The ${service} service is reporting again.`);
    }
  }

  return report;
}
