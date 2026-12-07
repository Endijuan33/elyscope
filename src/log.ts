/**
 * Minimal JSON-lines logger. Every line goes through redact(), which removes
 * the exact values of known secrets (bot token, GitHub token, X keys, the
 * Alchemy key, the SQD key) and any wallet key this process holds. Use errMsg() to turn an
 * error into a safe string: viem errors include RPC URLs, which can carry a key.
 */
import { redactHeldKeys } from './env.js';
import { secrets } from './config.js';

const SECRET_VALUES = [
  secrets.telegramBotToken,
  secrets.githubToken,
  secrets.alchemyKey,
  secrets.sqdApiKey,
  secrets.x.apiKey,
  secrets.x.apiSecret,
  secrets.x.accessToken,
  secrets.x.accessSecret,
].filter((v): v is string => typeof v === 'string' && v.length >= 6);

export function redact(text: string): string {
  let out = redactHeldKeys(text);
  for (const s of SECRET_VALUES) out = out.split(s).join('[redacted]');
  return out;
}

export function errMsg(e: unknown): string {
  const raw = e instanceof Error ? (e as Error & { shortMessage?: string }).shortMessage ?? e.message : String(e);
  return redact(raw).slice(0, 600);
}

type Level = 'debug' | 'info' | 'warn' | 'error';

function emit(level: Level, scope: string, msg: string, data?: Record<string, unknown>): void {
  const line = JSON.stringify(
    { t: new Date().toISOString(), level, scope, msg, ...(data ? { data } : {}) },
    (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
  );
  const safe = redact(line);
  if (level === 'error' || level === 'warn') process.stderr.write(`${safe}\n`);
  else process.stdout.write(`${safe}\n`);
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export function logger(scope: string): Logger {
  return {
    debug: (m, d) => {
      if (process.env.LOG_DEBUG === '1') emit('debug', scope, m, d);
    },
    info: (m, d) => emit('info', scope, m, d),
    warn: (m, d) => emit('warn', scope, m, d),
    error: (m, d) => emit('error', scope, m, d),
  };
}
