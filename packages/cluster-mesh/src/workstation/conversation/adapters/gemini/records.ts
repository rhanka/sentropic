// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { screened } from '../../masking.js';
import { wireToolName } from '../../wire-text.js';
import type { Binding, Item } from '../contract.js';
import { digest, fields, type RecordFields } from './record-input.js';

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => {
    const node = fields(part);
    if (node?.thought === true || typeof node?.text !== 'string') return '';
    return node.text;
  }).join('');
}

const internal = /<(?:hook_context|session_context|environment_context)(?:\s|>)/i;

function applyPatch(messages: Map<string, RecordFields>, patch: RecordFields) {
  const updates = [patch, ...(Array.isArray(patch.updates) ? patch.updates : [])];
  for (const value of updates) {
    const update = fields(value);
    const id = update?.id;
    const message = typeof id === 'string' ? messages.get(id) : undefined;
    if (!message || !update) continue;
    if ('content' in update) message.content = update.content;
    if (Array.isArray(update.toolCalls) && Array.isArray(message.toolCalls)) {
      const changes = new Map(update.toolCalls.map(fields).map(change => [change?.id, change]));
      for (const entry of message.toolCalls) {
        const call = fields(entry);
        const change = call && changes.get(call.id);
        if (call && change && 'result' in change) call.result = change.result;
      }
    }
  }
  if (Array.isArray(patch.removeIds)) {
    for (const id of patch.removeIds) if (typeof id === 'string') messages.delete(id);
  }
  if (Array.isArray(patch.orderIds)) {
    const ordered = new Map<string, RecordFields>();
    for (const id of patch.orderIds) {
      const message = typeof id === 'string' ? messages.get(id) : undefined;
      if (message && typeof id === 'string') ordered.set(id, message);
    }
    for (const id of ordered.keys()) messages.delete(id);
    for (const [id, message] of ordered) messages.set(id, message);
  }
}

function replay(records: RecordFields[], binding: Binding) {
  const messages = new Map<string, RecordFields>();
  const header = records[0];
  const projectHash = createHash('sha256').update(binding.cwd).digest('hex');
  if (header?.sessionId !== binding.nativeId || header.kind !== 'main' || header.projectHash !== projectHash) {
    throw new Error('Unbound Gemini transcript');
  }
  for (const record of records.slice(1)) {
    const metadata = fields(record.$set);
    const patch = fields(record.$patch);
    if (record.sessionId !== undefined || (metadata?.sessionId !== undefined && metadata.sessionId !== binding.nativeId) ||
        (metadata?.projectHash !== undefined && metadata.projectHash !== projectHash) ||
        (metadata?.kind !== undefined && metadata.kind !== 'main')) throw new Error('Gemini transcript changed');
    if (patch) applyPatch(messages, patch);
    else if (typeof record.$rewindTo === 'string') {
      if (!messages.has(record.$rewindTo)) messages.clear();
      else {
        let remove = false;
        for (const id of messages.keys()) {
          remove ||= id === record.$rewindTo;
          if (remove) messages.delete(id);
        }
      }
    } else if (typeof record.id === 'string') messages.set(record.id, record);
    else if (Array.isArray(metadata?.messages)) {
      messages.clear();
      for (const entry of metadata.messages) {
        const message = fields(entry);
        if (message && typeof message.id === 'string') messages.set(message.id, message);
      }
    }
  }
  return messages;
}

function completedTools(message: RecordFields, ns: string, turn: string, seen: Set<string>): Item[] {
  if (!Array.isArray(message.toolCalls)) return [];
  const items: Item[] = [];
  for (const value of message.toolCalls) {
    const tool = fields(value);
    if (typeof tool?.id !== 'string' || typeof tool.name !== 'string' || tool.agentId !== undefined ||
        (tool.status !== 'success' && tool.status !== 'error') || !Array.isArray(tool.result) ||
        !tool.result.some(part => {
          const response = fields(fields(part)?.functionResponse);
          return response && response.id === tool.id && response.name === tool.name;
        }) || seen.has(tool.id)) continue;
    seen.add(tool.id);
    const call = digest(JSON.stringify([ns, 'tool', tool.id]));
    // Native tool payloads can include file contents, paths and internal context.
    items.push({ kind: 'call', key: call + ':call', turn, call, name: wireToolName(tool.name), args: '' },
      { kind: 'result', key: call + ':result', turn, call, output: '', error: tool.status === 'error' });
  }
  return items;
}

export function projectGemini(records: RecordFields[], binding: Binding) {
  const items: Item[] = [];
  const tools = new Set<string>();
  let turn: string | undefined;
  for (const [id, message] of replay(records, binding)) {
    const key = digest(JSON.stringify([binding.sourceKey, id]));
    if (message.type === 'user') {
      const raw = text(message.displayContent ?? message.content).trim();
      if (raw && !internal.test(raw) && !raw.startsWith('/') && !raw.startsWith('?')) {
        turn = key;
        items.push({ kind: 'user', key, turn, text: screened(raw) });
      }
    } else if (message.type === 'gemini' && turn) {
      // The installed recorder writes completed response text as a string.
      // Synthetic model records may contain internal parts and binary notices.
      if (typeof message.content === 'string' && message.content.trim() && !internal.test(message.content)) {
        items.push({ kind: 'text', key, turn, text: screened(message.content) });
      }
      items.push(...completedTools(message, binding.sourceKey, turn, tools));
    }
  }
  return { items };
}
