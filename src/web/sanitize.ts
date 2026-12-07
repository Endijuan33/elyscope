/**
 * Defense in depth for free text that other modules wrote into the database
 * (decision reasons, burn notes, settlement reasons) before it is served
 * publicly: one clean line, no URLs, no IP addresses, nothing shaped like a
 * token or key. Addresses and tx hashes stay (they are public proof).
 */
import { cleanText } from '../posting/text.js';

const PATTERNS: Array<[RegExp, string]> = [
  [/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted]'],
  [/\b\d{5,}:[A-Za-z0-9_-]{25,}\b/g, '[redacted]'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[ip]'],
  [/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, '[ip]'],
  [/(?:\/(?:root|home|etc|var|opt|srv|Users)\/)\S*/g, '[path]'],
  // Long opaque strings that are not 0x addresses or hashes.
  [/\b(?!0x)[A-Za-z0-9_-]{40,}\b/g, '[redacted]'],
];

export function publicText(s: unknown, max = 300): string | null {
  if (typeof s !== 'string' || !s.trim()) return null;
  let out = s;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  const clean = cleanText(out, max);
  return clean || null;
}
