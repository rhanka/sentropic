// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import type { Item } from '../contract.js';
import { screened } from '../../masking.js';
import { readRange } from '../../transcript-file.js';

export const HEADER_LIMIT = 64 * 1024;
/** The only Codex version whose files and records were tested with this reader. */
export const VERSION = '0.177.1';

export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function decode(text: string) {
  const record = object(JSON.parse(text));
  const payload = object(record?.payload);
  if (typeof record?.type !== 'string' || !payload) throw new Error('Malformed Codex rollout record');
  return { type: record.type, payload };
}

/** The first record. Undefined: it is unfinished or larger than the limit. */
export async function header(fd: FileHandle, size: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const head = await readRange(fd, 0, Math.min(size, HEADER_LIMIT));
  signal.throwIfAborted();
  const newline = head.indexOf(10);
  if (newline < 0) return undefined;
  return head.subarray(0, newline).toString('utf8');
}

function isMain(payload: Record<string, unknown>, nativeId: string) {
  return payload.id === nativeId && (payload.session_id === undefined || payload.session_id === nativeId) &&
    (payload.source === 'cli' || payload.source === 'exec') &&
    (payload.thread_source == null || payload.thread_source === 'user') &&
    payload.parent_thread_id == null && payload.forked_from_id == null && payload.attached_thread !== true &&
    payload.agent_role == null && payload.agent_nickname == null && payload.agent_path == null;
}

/** cli_version is not compared: it names the program that created the file, not the one that resumed it. */
export function metadata(line: string, nativeId: string, cwd: string): boolean {
  const { type, payload } = decode(line);
  return type === 'session_meta' && isMain(payload, nativeId) && payload.cwd === cwd;
}

/**
 * What the first record proves about its file: the main conversation, or a sub-agent and its parent.
 * session_id is no proof: a sub-agent carries the one of its root.
 */
export function thread(line: string, nativeId: string): 'main' | { parent: string } | undefined {
  let record;
  try {
    record = decode(line);
  } catch {
    return;
  }
  const { type, payload } = record;
  if (type !== 'session_meta' || payload.id !== nativeId) return;
  if (payload.thread_source === 'user') return isMain(payload, nativeId) ? 'main' : undefined;
  const agent = object(payload.source)?.subagent;
  const parent = payload.parent_thread_id;
  if (agent == null || typeof parent !== 'string') return;
  const spawn = object(object(agent)?.thread_spawn);
  return spawn && spawn.parent_thread_id !== parent ? undefined : { parent };
}

type Projection = { active?: string; state: 'busy' | 'idle' | 'unknown' };

function turnMarker(type: unknown) {
  if (type === 'task_started' || type === 'turn_started') return 'start';
  if (type === 'task_complete' || type === 'turn_complete' || type === 'turn_aborted') return 'end';
}

export function readMarker(text: string): Projection | undefined {
  const { type, payload } = decode(text);
  const marker = type === 'event_msg' && turnMarker(payload.type);
  if (marker === 'start' && typeof payload.turn_id === 'string') return { active: payload.turn_id, state: 'busy' };
  if (marker === 'end') return { state: 'idle' };
}

function safeText(raw: string): string {
  // Screen the joined text before bounding its size. Remove standalone local paths.
  return screened(raw).replace(/(^|[\s"'\x60=(])(?:file:\/\/|~)?\/(?!\/)[^\s"'\x60<>]+/gm, '$1[hidden path]')
    .slice(0, 24_000);
}

function joined(content: unknown, kind: string) {
  return Array.isArray(content)
    ? content.map(object).filter(part => part?.type === kind && typeof part.text === 'string')
      .map(part => part?.text as string).join('')
    : '';
}

export function project(lines: { start: number; text: string }[], seed: Projection,
  sourceKey: string, nativeId: string) {
  const view = { ...seed };
  const items = new Map<string, Item>();
  let partial = false;
  for (const line of lines) {
    const { type, payload } = decode(line.text);
    if (type !== 'event_msg') continue;
    if (payload.type === 'thread_rolled_back') throw new Error('Codex rollout rewound');
    const marker = turnMarker(payload.type);
    const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : view.active;
    if (marker === 'start') {
      if (!turnId) throw new Error('Missing Codex turn ID');
      view.active = turnId;
      view.state = 'busy';
      continue;
    }
    if (!turnId) {
      if (payload.type === 'user_message' || payload.type === 'agent_message') partial = true;
      continue;
    }
    const turn = digest(JSON.stringify([sourceKey, turnId]));
    const nativeItem = payload.type === 'item_completed' ? object(payload.item) : undefined;
    const key = digest(JSON.stringify([turn, typeof nativeItem?.id === 'string'
      ? [nativeItem.type, nativeItem.id] : line.start]));
    const add = (item: Item) => { if (!items.has(item.key)) items.set(item.key, item); };
    if (marker === 'end') {
      const reason = payload.error != null ? 'error' : payload.type === 'turn_aborted' ? 'cancelled' : 'stop';
      add({ key, turn, kind: 'end', reason });
      if (!view.active || view.active === turnId) {
        view.active = undefined;
        view.state = 'idle';
      }
      continue;
    }
    let kind: 'user' | 'text' | undefined;
    let raw: unknown;
    if (nativeItem && payload.thread_id === nativeId && typeof nativeItem.id === 'string') {
      if (nativeItem.type === 'UserMessage') {
        kind = 'user';
        raw = joined(nativeItem.content, 'text');
      } else if (nativeItem.type === 'AgentMessage' && nativeItem.delivery == null &&
          (nativeItem.moderation == null || object(nativeItem.moderation)?.moderated === false)) {
        kind = 'text';
        raw = joined(nativeItem.content, 'Text');
      } else if (nativeItem.type === 'CommandExecution' &&
          (nativeItem.source === 'agent' || nativeItem.source === 'unified_exec_startup') &&
          (nativeItem.status === 'completed' || nativeItem.status === 'failed')) {
        add({ key, turn, kind: 'call', call: key, name: 'command execution', args: '{}' });
        add({ key: digest(key + ':result'), turn, kind: 'result', call: key,
          output: Number.isInteger(nativeItem.exit_code) ? `Exit code ${nativeItem.exit_code}` : '',
          error: nativeItem.status === 'failed' || (typeof nativeItem.exit_code === 'number' && nativeItem.exit_code !== 0) });
      }
    } else if (payload.type === 'user_message') {
      kind = 'user';
      raw = payload.message;
    } else if (payload.type === 'agent_message' && payload.delivery == null && payload.moderation == null) {
      kind = 'text';
      raw = payload.message;
    }
    if (kind && typeof raw === 'string' && raw.trim()) add({ key, turn, kind, text: safeText(raw) });
  }
  return { items: [...items.values()], state: view.state, partial };
}
