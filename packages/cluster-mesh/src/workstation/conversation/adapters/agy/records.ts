// SPDX-License-Identifier: Apache-2.0

import { screened } from '../../masking.js';
import { wireToolName } from '../../wire-text.js';
import type { Binding, Item } from '../contract.js';
import { digest, fields, type RecordFields } from '../gemini/record-input.js';

function prompt(content: unknown): string {
  if (typeof content !== 'string') return '';
  const wrapped = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content);
  if (wrapped) return wrapped[1].trim();
  return /<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|ADDITIONAL_METADATA)\b/i.test(content) ? '' : content.trim();
}

export function projectAgy(records: RecordFields[], binding: Binding) {
  const items: Item[] = [];
  const seenCalls = new Set<string>();
  let turn: string | undefined;
  let planner: { index: number; calls: unknown[] } | undefined;
  let lastStep = -1;
  for (const step of records) {
    const index = step.step_index;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index <= lastStep ||
        typeof step.type !== 'string') throw new Error('Invalid Antigravity transcript step');
    lastStep = index;
    const key = digest(JSON.stringify([binding.sourceKey, index]));
    if (step.type === 'USER_INPUT') {
      turn = undefined;
      planner = undefined;
      const raw = step.source === 'USER_EXPLICIT' ? prompt(step.content) : '';
      if (raw) {
        turn = key;
        items.push({ kind: 'user', key, turn, text: screened(raw) });
      }
    } else if (step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL' && turn) {
      planner = undefined;
      if (step.status === 'CANCELED') {
        items.push({ kind: 'end', key: key + ':end', turn, reason: 'cancelled' });
        turn = undefined;
      } else if (step.status === undefined || step.status === 'DONE') {
        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        if (typeof step.content === 'string' && step.content.trim()) {
          items.push({ kind: 'text', key, turn, text: screened(step.content) });
          if (!calls.length) {
            items.push({ kind: 'end', key: key + ':end', turn, reason: 'stop' });
            turn = undefined;
          }
        }
        if (calls.length) planner = { index, calls };
      }
    } else if (step.type === 'GENERIC' && step.source === 'MODEL' && turn && planner &&
        (step.status === 'DONE' || step.status === 'ERROR')) {
      // The installed transcript consumer pairs results by their index after the planner.
      const tool = fields(planner.calls[index - planner.index - 1]);
      if (typeof tool?.id !== 'string' || typeof tool.name !== 'string' ||
          (step.tool_call_id !== undefined && step.tool_call_id !== tool.id) || seenCalls.has(tool.id)) continue;
      seenCalls.add(tool.id);
      const call = digest(JSON.stringify([binding.sourceKey, planner.index, tool.id]));
      items.push({ kind: 'call', key: call + ':call', turn, call, name: wireToolName(tool.name), args: '' },
        { kind: 'result', key: call + ':result', turn, call, output: '', error: step.status === 'ERROR' });
    }
  }
  // The hook's transcript is the compact native projection.
  return { items, partial: true };
}
