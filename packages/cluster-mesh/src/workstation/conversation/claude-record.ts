/** Admit only main-session records. Ignore context and provider-only blocks. */
import type { TranscriptLine } from './transcript-file.js';

export type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {};
export const string = (value: unknown): string => typeof value === 'string' ? value : '';

export type Line = Pick<TranscriptLine, 'text' | 'oversized' | 'bytes' | 'start'>;
export type PickerCommand = 'model' | 'effort';
type PickerSource = {
  type: 'user' | 'system'; uuid: string; parent: string | null; prompt: string; start: number;
};
export type PickerRow = PickerSource & ({ command: PickerCommand } | { stdout: string; commandRun?: PickerCommand });
const barePicker = /^<command-name>\/(model|effort)<\/command-name>\n {12}<command-message>\1<\/command-message>\n {12}<command-args><\/command-args>$/;
const pickerOutput = /^<local-command-stdout>([^\r\n<>]{1,240})<\/local-command-stdout>$/;
const pickerCaveat = "<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.</local-command-caveat>";

function nativePicker(record: Fields, start: number): PickerRow | null {
  if (record.version !== '2.1.358' || record.entrypoint !== 'cli' || record.isMeta ||
      record.isCompactSummary || record.isVisibleInTranscriptOnly || record.sourceToolAssistantUUID ||
      record.isSidechain !== false || record.agentId || !string(record.uuid) ||
      record.parentUuid !== null && !string(record.parentUuid)) return null;
  const { type } = record;
  const message = fields(record.message);
  let content: string;
  if (type === 'user' && record.rowSource === 'local' && message.role === 'user' && string(record.promptId)) {
    content = string(message.content);
  } else if (type === 'system' && record.subtype === 'local_command' && record.isMeta === false) {
    content = string(record.content);
  } else return null;
  const source: PickerSource = { type, uuid: string(record.uuid), parent: string(record.parentUuid) || null,
    prompt: string(record.promptId), start };
  const command = barePicker.exec(content)?.[1] as PickerCommand | undefined;
  if (command && record.commandRun === undefined) return { ...source, command };
  const stdout = pickerOutput.exec(content)?.[1];
  if (!stdout) return null;
  if (type === 'user' && record.commandRun === undefined) return { ...source, stdout };
  const run = fields(record.commandRun);
  if (type === 'system' && (run.command === 'model' || run.command === 'effort') &&
      run.args === '' && Object.keys(run).length === 2) return { ...source, stdout, commandRun: run.command };
  return null;
}

export function pickerRow(line: Line, session: string, cwd: string): PickerRow | null {
  if (line.oversized || line.bytes > 8192) return null;
  try {
    const record = fields(JSON.parse(line.text));
    return record.sessionId === session && record.cwd === cwd ? nativePicker(record, line.start) : null;
  } catch { return null; }
}

/** The native harness wraps user-form local commands in a caveat and file-history marker. */
export function pickerContext(line: Line, session: string, cwd: string) {
  if (line.oversized || line.bytes > 8192) return null;
  try {
    const row = fields(JSON.parse(line.text));
    if (row.type === 'file-history-snapshot' && Object.keys(row).length === 4) {
      const snapshot = fields(row.snapshot);
      const id = string(row.messageId);
      if (id && row.isSnapshotUpdate === false && snapshot.messageId === id &&
          Number.isFinite(Date.parse(string(snapshot.timestamp))) && snapshot.trackedFileBackups &&
          typeof snapshot.trackedFileBackups === 'object') return { snapshot: id } as const;
    }
    const message = fields(row.message);
    if (row.type === 'user' && row.sessionId === session && row.cwd === cwd && row.isMeta === true &&
        row.isSidechain === false && !row.agentId && row.version === '2.1.358' && row.entrypoint === 'cli' &&
        row.rowSource === 'harness' && string(row.uuid) && string(row.promptId) &&
        message.role === 'user' && message.content === pickerCaveat) {
      return { parent: string(row.uuid), prompt: string(row.promptId) } as const;
    }
    return null;
  } catch { return null; }
}

export function pickerLastPrompt(line: Line, session: string, leaf: string): boolean {
  if (line.oversized || line.bytes > 8192) return false;
  try {
    const row = fields(JSON.parse(line.text));
    return Object.keys(row).length === 4 && row.type === 'last-prompt' &&
      row.sessionId === session && row.leafUuid === leaf && typeof row.lastPrompt === 'string';
  } catch { return false; }
}

const costTotals = ['totalCostUSD', 'totalAPIDuration', 'totalAPIDurationWithoutRetries', 'totalToolDuration',
  'totalLinesAdded', 'totalLinesRemoved', 'totalDuration', 'startTime'];
const usageTotals = ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadInputTokens',
  'cacheCreationInputTokens', 'cacheCreationEphemeral5mInputTokens', 'cacheCreationEphemeral1hInputTokens',
  'webSearchRequests', 'costUSD'];
const counter = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const routes = new Set(['customEndpoint/key', 'anthropic/login', 'anthropic/none', 'unrecorded/unrecorded']);
const permissionModes = new Set<unknown>(['default', 'auto', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']);

/** Pinned bookkeeping that carries neither a command nor a new prompt. */
export function pickerAccounting(line: Line, session: string): boolean {
  if (line.oversized || line.bytes > 8192) return false;
  try {
    const row = fields(JSON.parse(line.text));
    if (row.sessionId !== session) return false;
    if (row.type === 'api-request-route') {
      return Object.keys(row).length === 4 && routes.has(`${row.provider}/${row.credential}`);
    }
    if (Object.keys(row).length === 3) {
      return row.type === 'mode' && row.mode === 'normal' ||
        row.type === 'permission-mode' && permissionModes.has(row.permissionMode) ||
        row.type === 'atis-latch' && row.atis === '';
    }
    const usage = fields(row.modelUsage);
    return row.type === 'cost-state' && Object.keys(row).length === costTotals.length + 4 &&
      typeof row.hasUnknownModelCost === 'boolean' && row.modelUsage === usage &&
      costTotals.every(key => counter(row[key])) && Object.entries(usage).every(([model, value]) => {
        const totals = fields(value);
        return /^claude-[a-z0-9-]+(?:\[1m\])?$/.test(model) && Object.keys(totals).length === usageTotals.length &&
          usageTotals.every(key => counter(totals[key]));
      });
  } catch { return false; }
}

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
  if (record.type === 'user' && typeof content === 'string' && barePicker.test(content) &&
      nativePicker(record, line.start)) return null;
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
