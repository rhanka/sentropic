// SPDX-License-Identifier: Apache-2.0

import type { Item } from '../contract.js';
import { screened } from '../../masking.js';

export const PAGE_SIZE = 32;
const MAX_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 12 * 1024;
const SESSION_ID = /^ses_[a-zA-Z0-9]+$/;
const MESSAGE_ID = /^msg_[a-zA-Z0-9]+$/;

export { SESSION_ID };

export type Get = (path: string, signal: AbortSignal) => Promise<Response>;
export type Message = { id: string; created: number; complete: boolean; items: Item[] };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid OpenCode record');
  return value as Record<string, unknown>;
}

async function json(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing OpenCode response');
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (!response.ok || response.redirected) throw new Error('OpenCode read refused');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new Error('OpenCode response exceeds capture limit');
      chunks.push(value);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } finally {
    cancel();
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function assertMainSession(get: Get, id: string, cwd: string, signal: AbortSignal): Promise<void> {
  const session = record(await json(await get(`/session/${id}`, signal), signal));
  if (session.id !== id || session.directory !== cwd || session.parentID !== undefined) {
    throw new Error('OpenCode main session unavailable');
  }
}

function readMessage(value: unknown, session: string): Message {
  const { info: raw, parts } = record(value);
  const info = record(raw);
  const time = record(info.time);
  const { id, role, parentID } = info;
  const created = time.created;
  if (typeof id !== 'string' || !MESSAGE_ID.test(id) || info.sessionID !== session ||
      typeof created !== 'number' || !Number.isSafeInteger(created) || created < 0 ||
      !Array.isArray(parts) || (role !== 'user' && role !== 'assistant')) {
    throw new Error('Invalid OpenCode message identity');
  }
  if (role === 'assistant' && (typeof parentID !== 'string' || !MESSAGE_ID.test(parentID))) {
    throw new Error('Invalid OpenCode parent message');
  }
  const complete = role === 'user' || (typeof time.completed === 'number' && Number.isSafeInteger(time.completed));
  const message: Message = { id, created, complete, items: [] };
  if (!complete || (role === 'assistant' && info.summary)) return message;
  const turn = typeof parentID === 'string' && role === 'assistant' ? parentID : id;
  if (role === 'assistant' && info.error) {
    message.items.push({ key: `${id}:end`, turn, kind: 'end', reason: 'error' });
    return message;
  }
  const blocks: string[] = [];
  for (const value of parts) {
    const part = record(value);
    if (part.messageID !== id || part.sessionID !== session) throw new Error('Invalid OpenCode part identity');
    if (part.type === 'text' && !part.synthetic && !part.ignored) {
      if (typeof part.text !== 'string') throw new Error('Invalid OpenCode text');
      blocks.push(part.text);
    }
  }
  if (blocks.length) {
    const safe = screened(blocks.join('\n'));
    const text = Buffer.byteLength(safe) <= MAX_TEXT_BYTES ? safe : '[hidden: message too large]';
    message.items.push({ key: id, turn, kind: role === 'user' ? 'user' : 'text', text });
  }
  const finish = info.finish;
  if (role === 'assistant' && (finish === 'stop' || finish === 'length' || finish === 'content-filter')) {
    message.items.push({ key: `${id}:end`, turn, kind: 'end', reason: finish === 'content-filter' ? 'content_filter' : finish });
  }
  return message;
}

export async function readMessages(get: Get, id: string, before: string | undefined, signal: AbortSignal) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (before) params.set('before', before);
  const response = await get(`/session/${id}/message?${params}`, signal);
  const data = await json(response, signal);
  const next = response.headers.get('x-next-cursor') ?? undefined;
  if (!Array.isArray(data) || data.length > PAGE_SIZE ||
      (next !== undefined && (!/^[a-zA-Z0-9_+/=-]{1,512}$/.test(next) || next === before || data.length !== PAGE_SIZE))) {
    throw new Error('Invalid OpenCode message page');
  }
  const messages = data.map(value => readMessage(value, id));
  const ids = new Set<string>();
  for (const [index, message] of messages.entries()) {
    const previous = messages[index - 1];
    if (ids.has(message.id) || (previous && (message.created < previous.created ||
        (message.created === previous.created && message.id <= previous.id)))) {
      throw new Error('Unordered OpenCode message page');
    }
    ids.add(message.id);
  }
  return { messages, next };
}
