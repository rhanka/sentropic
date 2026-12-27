import { hasInlineImage, inlineImageTail, visibleText } from './claude-record.js';
import { beforeSecret } from '../../shared/secret-values.js';
import { HIDDEN, screened } from './masking.js';
import { extractText } from './wire-text.js';

export const LIVE_BYTES = 65_536;
interface Publication {
  v: 1;
  source: 'claude-code';
  session: string;
  pid: number;
  procStart: string;
  transcriptPath: string;
  fileKey: string;
  grant: string;
}

export interface LiveText extends Publication {
  prompt: string;
  step: number;
  attempt: number;
  block: number;
  text: string;
  end?: true;
}

export interface LiveAsk extends Publication {
  since: number;
  at: number;
  asks: unknown[];
}

const common = ['v', 'source', 'session', 'pid', 'procStart', 'transcriptPath', 'fileKey', 'grant'];
const keys = new Set([...common, 'prompt', 'step', 'attempt', 'block', 'text', 'end']);
const askKeys = new Set([...common, 'since', 'at', 'asks']);

function envelope(bytes: Buffer, session: string, allowed: Set<string>) {
  if (!bytes.length || bytes.length > LIVE_BYTES) return null;
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value.v !== 1 || value.source !== 'claude-code' || value.session !== session ||
        !Number.isSafeInteger(value.pid) || value.pid < 2 ||
        typeof value.procStart !== 'string' || !/^\d+$/.test(value.procStart) ||
        typeof value.transcriptPath !== 'string' || !value.transcriptPath.startsWith('/') ||
        typeof value.fileKey !== 'string' || !/^\d+:\d+:\d+$/.test(value.fileKey) ||
        typeof value.grant !== 'string' || !/^[a-f0-9]{64}$/.test(value.grant) ||
        Object.keys(value).some(key => !allowed.has(key))) return null;
    return value;
  } catch { return null; }
}

export function parseLiveText(bytes: Buffer, session: string): LiveText | null {
  const value = envelope(bytes, session, keys);
  if (!value || typeof value.prompt !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(value.prompt) ||
      ![value.step, value.attempt, value.block].every(n => Number.isSafeInteger(n) && n >= 0) ||
      typeof value.text !== 'string' || !value.text || /[\ud800-\udfff]/u.test(value.text) ||
      (value.end !== undefined && value.end !== true)) return null;
  return value;
}

export function parseLiveAsk(bytes: Buffer, session: string): LiveAsk | null {
  const value = envelope(bytes, session, askKeys);
  if (!value || !Number.isSafeInteger(value.since) || value.since <= 0 ||
      !Number.isSafeInteger(value.at) || value.at < value.since || !Array.isArray(value.asks)) return null;
  return value;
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
export function livePrefix(raw: string, source: string, displayed: string, end = false): string | null {
  const text = visibleText(raw);
  if (hasInlineImage(source + text) || hasInlineImage(displayed + text)) return null;
  if (end) return screened(text);
  // Each cut can uncover another unfinished name or image marker.
  const prefix = screened(text, () => {
    // A partial context tag is one unfinished word until visibleText
    // recognizes it. An ordinary less-than expression need not wait.
    let shown = complete(text);
    for (let pass = 0; pass < 8; pass++) {
      const next = complete(beforeMarker(beforeMarker(beforeSecret(shown), source), displayed));
      if (next === shown) return shown;
      shown = next;
    }
    return '';
  });
  return prefix === HIDDEN || prefix.startsWith('[hidden:') ? null : prefix;
}

export function livePiece(rest: string, end = false): string {
  const piece = extractText(rest);
  return piece.truncated && !end ? complete(piece.text) : piece.text;
}
