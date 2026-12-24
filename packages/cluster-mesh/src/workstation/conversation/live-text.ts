import { hasInlineImage, inlineImageTail, visibleText } from './claude-record.js';
import { extractText } from './wire-text.js';

export const LIVE_BYTES = 65_536;
export interface LiveText {
  v: 1;
  source: 'claude-code';
  session: string;
  prompt: string;
  step: number;
  attempt: number;
  block: number;
  text: string;
}

const keys = new Set(['v', 'source', 'session', 'prompt', 'step', 'attempt', 'block', 'text']);

export function parseLiveText(bytes: Buffer, session: string): LiveText | null {
  if (!bytes.length || bytes.length > LIVE_BYTES) return null;
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value.v !== 1 || value.source !== 'claude-code' || value.session !== session ||
        typeof value.prompt !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(value.prompt) ||
        ![value.step, value.attempt, value.block].every(n => Number.isSafeInteger(n) && n >= 0) ||
        typeof value.text !== 'string' || !value.text || /[\ud800-\udfff]/u.test(value.text) ||
        Object.keys(value).some(key => !keys.has(key))) return null;
    return value;
  } catch { return null; }
}

/** Hold the last token even at the wire limit. A newline or tab can be
 * inside an image marker, so look through them before releasing a word. */
function complete(text: string): string {
  let end = text.length;
  while (end && !/\s/u.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

function beforeMarker(text: string, tail: string): string {
  const normalized = inlineImageTail(tail + text).toLowerCase();
  for (let i = 0; i < normalized.length; i++) {
    if (!'data:image/'.startsWith(normalized.slice(i))) continue;
    let end = text.length;
    for (let left = normalized.length - i; end && left;) {
      if (!/[\r\n\t]/.test(text[--end]!)) left--;
    }
    return text.slice(0, end);
  }
  return text;
}

/** Screen before cutting a prefix. Both the source and displayed tail
 * matter when an earlier paragraph was withheld. */
export function livePrefix(raw: string, source: string, displayed: string): string | null {
  const text = visibleText(raw);
  if (hasInlineImage(source + text) || hasInlineImage(displayed + text)) return null;
  const open = text.indexOf('<', text.lastIndexOf('>') + 1);
  const safe = open < 0 ? text : text.slice(0, open);
  return complete(beforeMarker(beforeMarker(safe, source), displayed));
}

export function livePiece(rest: string): string {
  const piece = extractText(rest);
  return piece.truncated ? complete(piece.text) : piece.text;
}
