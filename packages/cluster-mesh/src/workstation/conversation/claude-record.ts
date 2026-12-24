/** Admit only main-session records. Ignore context and provider-only blocks. */
import type { TranscriptLine } from './transcript-file.js';

export type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {};
export const string = (value: unknown): string => typeof value === 'string' ? value : '';

export type Line = Pick<TranscriptLine, 'text' | 'oversized' | 'bytes' | 'start'>;
export function parseRecord(line: Line, session: string, cwd?: string): Fields | null {
  if (line.oversized) return null;
  let record: Fields;
  try { record = fields(JSON.parse(line.text)); } catch { return null; }
  if (record.sessionId !== session || (cwd !== undefined && record.cwd !== cwd) ||
      record.isSidechain !== false || record.agentId || record.isMeta || record.isCompactSummary ||
      record.isVisibleInTranscriptOnly || record.sourceToolAssistantUUID && record.type !== 'user') return null;
  if (record.type === 'system') return record.subtype === 'turn_duration' ? record : null;
  if (record.type !== 'user' && record.type !== 'assistant') return null;
  return fields(record.message).role === record.type ? record : null;
}

export function visibleText(text: string): string {
  return text.replace(/<(system-reminder|task-notification|hook-additional-context|local-command-caveat)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '');
}

export function blocksText(content: unknown): string {
  if (typeof content === 'string') return visibleText(content);
  if (!Array.isArray(content)) return '';
  return content.map(fields).map(block => block.type === 'text' ? visibleText(string(block.text)) : '')
    .filter(Boolean).join('\n');
}

// A URL parser also accepts a data URI split across text blocks or lines.
const urlText = (text: string) => text.replace(/[\t\r\n]/g, '');
export const hasInlineImage = (text: string): boolean => /data:image\//i.test(urlText(text));
export const inlineImageTail = (text: string): string => urlText(text).slice(-'data:image'.length);

/** Reject a whole tool call if a nested provider block could expose private data.
 * Its result is then an orphan and the translator drops it as well. */
export function visibleTool(block: Fields): boolean {
  if (block.type !== 'tool_use' || !string(block.id) || !string(block.name) ||
      /^(agent|task|taskoutput|sendmessage)$/i.test(string(block.name))) return false;
  function safe(value: unknown, depth: number): boolean {
    if (depth > 32) return false;
    if (typeof value === 'string') return visibleText(value) === value && !hasInlineImage(value);
    if (!value || typeof value !== 'object') return true;
    const item = fields(value);
    if (/^(image|document|thinking|redacted_thinking|hook_additional_context|attachment|agent)$/i.test(string(item.type)) ||
        item.isSidechain || item.agentId) return false;
    return Object.values(value).every(child => safe(child, depth + 1));
  }
  return safe(block.input, 0);
}

export function promptText(content: unknown): string | null {
  const raw = blocksText(content);
  if (!raw.trim() || /^\s*<(?:local-command-|bash-stdout|bash-stderr)/.test(raw)) return null;
  const command = /<command-name>([^<]*)<\/command-name>/.exec(raw)?.[1];
  return command ? (command + ' ' + (/<command-args>([^<]*)<\/command-args>/.exec(raw)?.[1] ?? '')).trim() : raw;
}
