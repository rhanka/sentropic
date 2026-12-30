import type { DriveRule, SessionTurn } from './contract.js';

export type DriveKind = DriveRule['kinds'][number];
export const driveKinds = ['question', 'review', 'result', 'blocker'] as const;
export const maxTagChars = 4_000;

function isQuoted(prefix: string) {
  let fence: string | undefined;
  let depth = 0;
  for (const line of prefix.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    } else if (marker) fence = marker[1];
    else for (const tag of line.matchAll(/<(\/?)(?:blockquote|q|pre|code)\b[^>]*>/gi)) {
      depth = Math.max(0, depth + (tag[1] ? -1 : 1));
    }
  }
  return fence !== undefined || depth > 0;
}

export function findDriveTag(turn: Pick<SessionTurn, 'role' | 'state' | 'text'>, from: string,
  rules: readonly DriveRule[], now: number) {
  if (turn.role !== 'assistant' || turn.state !== 'complete') return;
  const text = turn.text.trimEnd();
  const close = '[[/h2a]]';
  if (!text.endsWith(close)) return;
  const tag = Array.from(text.matchAll(/^ {0,3}\[\[h2a:v1:(question|review|result|blocker) ref=([a-z0-9-]{6,64})\]\]/gm)).at(-1);
  if (!tag || isQuoted(text.slice(0, tag.index))) return;
  const raw = text.slice(tag.index + tag[0].length, -close.length);
  const message = raw.trim();
  if (!message || message.length > maxTagChars || /\[\[\/?h2a\b/i.test(message)) return;
  const kind = tag[1] as DriveKind;
  const rule = rules.find(candidate => candidate.from === from && candidate.ref === tag[2]
    && candidate.kinds.includes(kind) && Date.parse(candidate.until) > now);
  if (rule) return { rule, kind, message };
}
