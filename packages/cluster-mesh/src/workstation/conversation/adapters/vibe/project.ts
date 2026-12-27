// SPDX-License-Identifier: Apache-2.0

import { screened } from '../../masking.js';
import type { Item, Source } from '../contract.js';
import { digest, obj } from './journal.js';
import type { load } from './store.js';

const safe = (text: string) => screened(text).replace(
  /(?:\b[A-Za-z]:[\\/]|(?<![\w/:])(?:~\/|\/)(?=[\w.-]))[^\s"'<>\x60]*/g, '[path]',
);
const label = (text: string) => Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()).slice(0, 160).join('');
const id = (scope: string, ...parts: string[]) => digest(JSON.stringify([scope, ...parts])).slice(0, 32);
type Reason = Extract<Item, { kind: 'end' }>['reason'];

function reason(latest: Record<string, unknown>, outcome: unknown, turn: string): Reason | undefined {
  if (latest.id === turn) {
    if (latest.status === 'in_progress') return;
    if (latest.status === 'failed') return 'error';
    if (latest.status === 'interrupted') return 'cancelled';
    if (latest.status === 'completed') return latest.stopReason === 'length' || latest.stopReason === 'limit' ? 'length' : 'stop';
  }
  const saved = obj(obj(outcome).termination);
  if (saved.outcome === 'failed') return 'error';
  if (saved.outcome === 'cancelled') return 'cancelled';
  if (saved.outcome === 'completed' && ['output_limit', 'iteration_limit'].includes(String(saved.stopReason))) return 'length';
  return 'stop'; // The native store restores ordinary omitted outcomes from older history.
}

export function project(value: Awaited<ReturnType<typeof load>>, nativeId: string, scope: string) {
  const { state, entries, outcomes } = value;
  const session = obj(state.session);
  const latest = obj(state.latestTurn);
  if (Object.keys(latest).length && latest.sessionId !== nativeId) throw new Error('Unbound Vibe turn');
  const items: Item[] = [];
  const lastByTurn = new Map<string, { index: number; nativeTurn: string }>();
  const seen = new Set<string>();
  const seenCalls = new Set<string>();
  let line: string | undefined;
  for (const raw of entries) {
    const entry = obj(raw);
    if (entry.sessionId !== nativeId || entry.generationStatus !== 'completed' ||
      typeof entry.id !== 'string' || !entry.id || typeof entry.turnId !== 'string' || !entry.turnId) continue;
    const turn = id(scope, 'turn', entry.turnId);
    const key = id(scope, 'entry', entry.turnId, entry.id);
    if (seen.has(key)) throw new Error('Duplicate Vibe entry');
    seen.add(key);
    if (entry.type === 'message') {
      const user = entry.role === 'user' && ['turn_start', 'turn_steer'].includes(String(entry.source));
      const assistant = entry.role === 'assistant' && obj(entry.outcome).type === 'committed';
      if ((!user && !assistant) || !Array.isArray(entry.content)) continue;
      const message = entry.content.map(obj).filter(block => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text).join('');
      if (!message) continue;
      const text = safe(message);
      items.push({ key, turn, kind: user ? 'user' : 'text', text });
      line = label(text) || line;
    } else if (entry.type === 'effect') {
      const detail = obj(entry.detail);
      const state = obj(entry.state);
      if (detail.kind !== 'tool' || typeof detail.toolName !== 'string' || !/^[\w.-]{1,128}$/.test(detail.toolName) ||
        typeof entry.toolCallId !== 'string' || !entry.toolCallId || !['completed', 'failed'].includes(String(state.status))) continue;
      const call = id(scope, 'call', entry.turnId, entry.toolCallId);
      if (seenCalls.has(call)) throw new Error('Duplicate Vibe call');
      seenCalls.add(call);
      items.push({ key, turn, kind: 'call', call, name: safe(detail.toolName), args: safe(JSON.stringify(detail.input ?? {})) },
        { key: id(scope, 'result', entry.turnId, entry.id), turn, kind: 'result', call,
          output: safe(typeof state.outputText === 'string' ? state.outputText : ''), error: state.status === 'failed' });
    } else continue;
    lastByTurn.set(turn, { index: items.length - 1, nativeTurn: entry.turnId });
  }
  const ends = new Map<number, Item>();
  for (const [turn, { index, nativeTurn }] of lastByTurn) {
    const finish = reason(latest, outcomes.get(nativeTurn), nativeTurn);
    if (finish) ends.set(index, { key: id(scope, 'end', nativeTurn), turn, kind: 'end', reason: finish });
  }
  const completed = items.flatMap((item, index) => {
    const end = ends.get(index);
    return end ? [item, end] : [item];
  });
  const status = obj(session.status).type;
  const summary: Awaited<ReturnType<Source['summary']>> = {
    state: status === 'idle' ? 'idle' : status === 'running' ? 'busy' : 'unknown',
  };
  if (line) summary.line = line;
  if (typeof session.title === 'string') summary.title = label(safe(session.title));
  return { items: completed, summary, partial: typeof obj(obj(state.history).cursor).before === 'string' };
}
