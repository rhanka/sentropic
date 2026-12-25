/** Admit only main-session records. Ignore context and provider-only blocks. */
import type { TranscriptLine } from './transcript-file.js';

export type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {};
export const string = (value: unknown): string => typeof value === 'string' ? value : '';

export type Line = Pick<TranscriptLine, 'text' | 'oversized' | 'bytes' | 'start'>;
export function parseRecord(line: Line, session: string, cwd?: string, onMeta?: (marker: Fields) => void): Fields | null {
  if (line.oversized) return null;
  let record: Fields;
  try { record = fields(JSON.parse(line.text)); } catch { return null; }
  if (record.sessionId !== session || (cwd !== undefined && record.cwd !== cwd) ||
      record.isSidechain !== false || record.agentId) return null;
  if (record.isMeta) {
    // A completion can invalidate an older pending count. Never translate its contents.
    if (record.type === 'user') onMeta?.({ type: 'meta', timestamp: record.timestamp });
    return null;
  }
  if (record.isCompactSummary ||
      record.isVisibleInTranscriptOnly || record.sourceToolAssistantUUID && record.type !== 'user') return null;
  if (record.type === 'system') return record.subtype === 'turn_duration' ? record : null;
  if (record.type !== 'user' && record.type !== 'assistant') return null;
  const { role, model, content } = fields(record.message);
  if (role !== record.type) return null;
  if (role === 'assistant' && model === '<synthetic>') {
    const text = Array.isArray(content) && content.every(block => fields(block).type === 'text')
      ? content.map(block => string(fields(block).text)).join('') : content;
    if (text === 'No response requested.') return null;
  }
  return record;
}

export function visibleText(text: string): string {
  // An unclosed opening tag also hides the rest. Retrying a missing '>'
  // at each successive tag would reread a hostile suffix quadratically.
  return text.replace(/<(system-reminder|task-notification|hook-additional-context|local-command-caveat)\b[^>]*(?:>[\s\S]*?(?:<\/\1>|$)|$)/gi, '');
}

export function blocksText(content: unknown): string {
  if (typeof content === 'string') return visibleText(content);
  if (!Array.isArray(content)) return '';
  return visibleText(content.map(fields).map(block => block.type === 'text' ? string(block.text) : '').join(''));
}

// A URL parser also accepts a data URI split across text blocks or lines.
const urlText = (text: string) => text.replace(/[\t\r\n]/g, '');
export const hasInlineImage = (text: string): boolean => /data:image\//i.test(urlText(text));
export const inlineImageTail = (text: string): string => urlText(text).slice(-'data:image'.length);

const resultKeys = new Set(['type', 'tool_use_id', 'content', 'is_error']);
const knownResult = (block: Fields) => Object.keys(block).every(key => resultKeys.has(key)) &&
  (block.is_error === undefined || typeof block.is_error === 'boolean');

/** Claude Code can leave an empty tool_result in the message and put its
 * output in hostContent. A host block can never introduce a call or replace
 * nonempty (including screened) content. Ambiguous ids have no usable match. */
export function resultBlocks(record: Fields, blocks: Fields[]): Fields[] {
  const results = blocks.filter(block => block.type === 'tool_result');
  if (!results.length || !Array.isArray(record.hostContent) ||
      (record.toolResultScreened !== undefined && record.toolResultScreened !== false) ||
      (record.visibleToRemoteClients !== undefined && record.visibleToRemoteClients !== true)) return results;
  const host = new Map<string, Fields | null>();
  for (const raw of record.hostContent) {
    const block = fields(raw);
    const id = string(block.tool_use_id);
    if (!id || block.type !== 'tool_result') continue;
    host.set(id, host.has(id) ? null : block);
  }
  return results.map(block => {
    if (block.content !== '' || !knownResult(block)) return block;
    const match = host.get(string(block.tool_use_id));
    if (!match || !knownResult(match)) return block;
    return { ...block, content: match.content, is_error: block.is_error === true || match.is_error === true };
  });
}

/** Both sources have the same text-only allowlist. Screen the whole output
 * before taking the wire preview, including markers across text blocks. */
export function resultText(result: Fields): string {
  const withheld = '[Result withheld]';
  if (!knownResult(result)) return withheld;
  let content = result.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const value of content) {
      const block = fields(value);
      if (block.type !== 'text' || typeof block.text !== 'string' ||
          Object.keys(block).some(key => key !== 'type' && key !== 'text')) return withheld;
      parts.push(block.text);
    }
    // A hook's opening and closing tags can be in different blocks.
    content = parts.join('');
  }
  const text = visibleText(string(content));
  return !text || hasInlineImage(text) ? withheld : text;
}

/** Reject a whole tool call if a nested provider block could expose private data.
 * Its result is then an orphan and the translator drops it as well. */
export function visibleTool(block: Fields): boolean {
  if (block.type !== 'tool_use' || !string(block.id) || !string(block.name) ||
      /^(agent|task|taskoutput|sendmessage)$/i.test(string(block.name))) return false;
  function safe(value: unknown, depth: number): boolean {
    if (depth > 128) return false;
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
