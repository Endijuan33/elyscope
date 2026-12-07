/**
 * The "Builders List update" message (a status change from the scheduled
 * re-checks, src/builder/recheck.ts) and the stored repo snapshot lines for
 * the signal and call posts. Everything comes from stored rows; repo text and
 * reasons are untrusted: cleaned, defanged and escaped here.
 */
import { db } from '../db.js';
import { parseSnapshot, repoLines } from '../builder/snapshot.js';
import { montraTokenUrl } from '../chain.js';
import type { Formatted, FormatContext } from './format.js';
import { TG_FOOTER } from './format.js';
import { cleanKeyboard } from './telegram.js';
import { cleanText, defang, escapeHtml, safeGithubUrl, tokenLabel } from './text.js';
import type { BuildersUpdatePayload } from './types.js';

const STATUS_WORD: Record<string, string> = { active: 'Active', flagged: 'Flagged', removed: 'Removed' };
const MARK: Record<string, string> = {
  active: String.fromCodePoint(0x2705), // check mark button
  flagged: String.fromCodePoint(0x26a0, 0xfe0f), // warning
  removed: String.fromCodePoint(0x274c), // cross mark
};

export function formatBuildersUpdate(p: BuildersUpdatePayload, ctx: FormatContext): Formatted {
  const token = p.token.toLowerCase();
  const label = tokenLabel(p.name, p.symbol, token);
  const to = STATUS_WORD[p.to] ?? 'Unknown';
  const from = p.from ? (STATUS_WORD[p.from] ?? null) : null;
  const reason = defang(cleanText(p.reason, 300));
  const github = safeGithubUrl(p.githubUrl);
  const site = ctx.siteUrl.replace(/\/+$/, '');
  const what =
    p.to === 'removed'
      ? 'Removed from the Builders List. The agent never buys it.'
      : p.to === 'flagged'
        ? 'Flagged on the Builders List. The agent does not buy it while flagged.'
        : 'Back to active on the Builders List.';
  const telegram = [
    `${MARK[p.to] ?? ''} <b>Builders List update: ${escapeHtml(label)}</b>`,
    `<code>${escapeHtml(token)}</code>`,
    '',
    `${from ? `${escapeHtml(from)} to ` : ''}<b>${escapeHtml(to)}</b>${reason ? `: ${escapeHtml(reason)}` : ''}`,
    escapeHtml(what),
    '',
    `<i>${TG_FOOTER}</i>`,
  ].join('\n');
  const buttons = cleanKeyboard({
    inline_keyboard: [
      [{ text: 'Builders List', url: `${site}/builders` }, github ? { text: 'GitHub', url: github } : null, { text: 'Montra', url: montraTokenUrl(token) }].filter(Boolean),
    ],
  });
  return { telegram, x: null, xReply: null, buttons };
}

/**
 * The repo snapshot lines for a token's signal or call post: the Builders List
 * snapshot (refreshed by each re-check) when it is listed, else the one stored
 * with its builder check. Empty when there is none. Never throws.
 */
export function storedRepoLines(token: string, nowSec: number): string[] {
  try {
    const t = token.toLowerCase();
    const listed = db().prepare('select snapshot_json from builders_list where token = ?').get(t) as { snapshot_json: string | null } | undefined;
    let snap = parseSnapshot(listed?.snapshot_json ?? null);
    if (!snap) {
      const row = db()
        .prepare(`select case when json_valid(builder_facts) then json_extract(builder_facts, '$.snapshot') end s from signals where token = ?`)
        .get(t) as { s: string | null } | undefined;
      snap = parseSnapshot(row?.s ?? null);
    }
    return repoLines(snap, nowSec);
  } catch {
    return [];
  }
}
