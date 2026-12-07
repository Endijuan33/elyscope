/**
 * Fetches a public web page as text for link extraction only. Nothing fetched
 * is ever executed, rendered or followed except plain HTTP redirects.
 *
 * - http and https only, default ports only, no credentials in the URL
 * - the host must resolve to public addresses only: loopback, private,
 *   link-local, CGNAT, multicast, documentation and reserved ranges are
 *   refused, and the check runs inside the socket's own DNS lookup, so a
 *   rebinding answer between check and connect cannot slip through
 * - at most 3 redirects, each one re-checked
 * - 10 s for the whole fetch, the body capped at 1 MB (the rest is dropped)
 * - text/html, application/xhtml+xml and text/plain only
 * - no cookies, no auth headers, a generic user agent
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';

export const FETCH_LIMITS = { maxBytes: 1_048_576, timeoutMs: 10_000, maxRedirects: 3 } as const;

export type PageResult =
  | { ok: true; url: string; status: number; contentType: string; text: string; truncated: boolean }
  | { ok: false; url: string; reason: string; /** worth retrying later (network, timeout, 5xx) */ transient: boolean };

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

/** True only for a globally routable unicast address. */
export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, 'ipv4');
  if (v === 6) {
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
    if (mapped?.[1]) return isPublicAddress(mapped[1]);
    if (/^::ffff:/i.test(ip)) return false;
    return globalUnicast.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
  }
  return false;
}

/** Checks a URL before any network use. Returns the parsed URL or why it is refused. */
export function checkUrl(input: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: `scheme ${url.protocol} refused` };
  if (url.username || url.password) return { ok: false, reason: 'credentials in URL refused' };
  if (url.port && url.port !== '80' && url.port !== '443') return { ok: false, reason: `port ${url.port} refused` };
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return { ok: false, reason: 'no host' };
  if (isIP(host)) {
    if (!isPublicAddress(host)) return { ok: false, reason: 'private or reserved address refused' };
  } else if (host === 'localhost' || /\.(localhost|local|internal|lan|home|intranet|corp)$/.test(host) || !host.includes('.')) {
    return { ok: false, reason: 'local host name refused' };
  }
  return { ok: true, url };
}

/** DNS lookup for the socket: every answer must be public, else the connection fails. */
const publicLookup: LookupFunction = (hostname, options, cb) => {
  dnsLookup(hostname, { all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return cb(err, []);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (!addresses.length || bad) {
      const e = new Error('host resolves to a private or reserved address') as NodeJS.ErrnoException;
      e.code = 'EPRIVATEADDR';
      return cb(e, []);
    }
    if (options.all) return cb(null, addresses);
    const first = addresses[0]!;
    cb(null, first.address, first.family);
  });
};

const TEXT_TYPES = ['text/html', 'application/xhtml+xml', 'text/plain'];

/** Reads at most `maxBytes` of a response body, then stops. Exported for tests. */
export async function readCapped(body: Readable, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    if (size + buf.length > maxBytes) {
      chunks.push(buf.subarray(0, maxBytes - size));
      size = maxBytes;
      truncated = true;
      break;
    }
    chunks.push(buf);
    size += buf.length;
  }
  if (truncated && typeof (body as { destroy?: () => void }).destroy === 'function') body.destroy();
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

interface Hop {
  status: number;
  location: string | null;
  contentType: string;
  body: Readable;
}

function requestOnce(url: URL, signal: AbortSignal): Promise<Hop> {
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method: 'GET',
        lookup: publicLookup,
        signal,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; ElyscopeBot/1.0; link check)',
          accept: 'text/html,application/xhtml+xml,text/plain;q=0.8',
          'accept-encoding': 'identity',
        },
      },
      (res) => {
        resolve({
          status: res.statusCode ?? 0,
          location: typeof res.headers.location === 'string' ? res.headers.location : null,
          contentType: String(res.headers['content-type'] ?? '').toLowerCase(),
          body: res,
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

export async function fetchPublicText(
  input: string,
  limits: { maxBytes?: number; timeoutMs?: number; maxRedirects?: number } = {},
): Promise<PageResult> {
  const maxBytes = limits.maxBytes ?? FETCH_LIMITS.maxBytes;
  const maxRedirects = limits.maxRedirects ?? FETCH_LIMITS.maxRedirects;
  const signal = AbortSignal.timeout(limits.timeoutMs ?? FETCH_LIMITS.timeoutMs);
  let current = input;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const checked = checkUrl(current);
    if (!checked.ok) return { ok: false, url: current, reason: checked.reason, transient: false };
    let res: Hop;
    try {
      res = await requestOnce(checked.url, signal);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === 'EPRIVATEADDR') return { ok: false, url: current, reason: 'host resolves to a private or reserved address', transient: false };
      const reason = signal.aborted ? 'timed out' : `network error (${err.code ?? 'unknown'})`;
      return { ok: false, url: current, reason, transient: true };
    }
    if (res.status >= 300 && res.status < 400 && res.location) {
      res.body.resume();
      try {
        current = new URL(res.location, checked.url).toString();
      } catch {
        return { ok: false, url: current, reason: 'bad redirect', transient: false };
      }
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      res.body.resume();
      return { ok: false, url: current, reason: `HTTP ${res.status}`, transient: res.status >= 500 || res.status === 429 };
    }
    if (!TEXT_TYPES.some((t) => res.contentType.startsWith(t))) {
      res.body.resume();
      return { ok: false, url: current, reason: `not a text page (${res.contentType || 'no content type'})`, transient: false };
    }
    try {
      const { text, truncated } = await readCapped(res.body, maxBytes);
      return { ok: true, url: current, status: res.status, contentType: res.contentType, text, truncated };
    } catch {
      return { ok: false, url: current, reason: signal.aborted ? 'timed out' : 'read failed', transient: true };
    }
  }
  return { ok: false, url: current, reason: 'too many redirects', transient: false };
}
