/**
 * A websocket that stays up (ported from Glint's apps/indexer-hl/src/ws.ts):
 * reconnects with exponential back-off and jitter (capped at 60 s), sends a
 * heartbeat, re-subscribes after every reconnect, and remembers since when it
 * has been connected without a break (so a data source counts as covered for
 * an hour only when it really was). Public streams only, no keys.
 */
import WebSocket from 'ws';
import { errMsg, logger } from '../log.js';

export interface SocketOptions {
  name: string;
  url: string;
  /** Messages sent after every (re)connect. */
  subscribe: () => unknown[];
  /** Heartbeat payload (string or JSON) and interval; null for none (the server pings). */
  ping?: { every: number; payload: string | object } | null;
  onMessage: (msg: unknown) => void;
}

export class ReconnectingSocket {
  private ws: WebSocket | null = null;
  private attempts = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private closed = false;
  /** ms since the current unbroken connection started; null while down. */
  connectedSince: number | null = null;
  messages = 0;
  private readonly log;

  constructor(private readonly o: SocketOptions) {
    this.log = logger(`perps-ws-${o.name}`);
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    this.connectedSince = null;
  }

  send(payload: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
    } catch (e) {
      this.log.warn('send failed', { error: errMsg(e) });
    }
  }

  /** Re-sends the subscriptions (after the coin list changed). */
  resubscribe(): void {
    for (const m of this.o.subscribe()) this.send(m);
  }

  private connect(): void {
    const ws = new WebSocket(this.o.url, { handshakeTimeout: 15_000 });
    this.ws = ws;
    ws.on('open', () => {
      this.attempts = 0;
      this.connectedSince = Date.now();
      this.log.info('connected');
      this.resubscribe();
      if (this.o.ping) {
        const { every, payload } = this.o.ping;
        this.heartbeat = setInterval(() => this.send(payload), every);
      }
    });
    ws.on('message', (raw: WebSocket.RawData) => {
      this.messages++;
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : Array.isArray(raw) ? Buffer.concat(raw).toString('utf8') : Buffer.from(raw).toString('utf8');
      if (text === 'pong') return;
      let msg: unknown;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      try {
        this.o.onMessage(msg);
      } catch (e) {
        this.log.warn('message handler failed', { error: errMsg(e) });
      }
    });
    ws.on('error', (e: Error) => this.log.warn('socket error', { error: e.message }));
    ws.on('close', () => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.ws = null;
      this.connectedSince = null;
      if (this.closed) return;
      this.attempts++;
      const base = Math.min(60_000, 1_000 * 2 ** Math.min(this.attempts, 6));
      const delay = base / 2 + Math.random() * (base / 2);
      this.log.warn('closed, reconnecting', { attempt: this.attempts, delayMs: Math.round(delay) });
      setTimeout(() => {
        if (!this.closed) this.connect();
      }, delay).unref();
    });
  }

  /** True when connected without a break for at least `ms`. */
  coveredFor(ms: number, nowMs = Date.now()): boolean {
    return this.connectedSince !== null && nowMs - this.connectedSince >= ms;
  }
}
