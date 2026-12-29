// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { isMain, museProjector } from '../../../src/workstation/conversation/adapters/muse/log.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const cwd = '/fixture-workspace';
let sequence = 0;
const record = (payload_type: string, payload: object, id = nativeId) => JSON.stringify({ schema_version: 1,
  id: `record-${++sequence}`, stream: { kind: 'session', id }, sequence, payload_type, payload });
const run = (kind: string, fields: object = {}, run_id = 'run-1', id = nativeId) =>
  record('runtime.session', { kind: 'run', run_id, event: { kind, ...fields } }, id);
const accepted = (text: string, intent_id: string) => record('runtime.user_intent.accepted', { intent_id,
  refill_blocks: [{ kind: 'text', text }], model_messages: [{ content: [{ kind: 'text', text: 'internal context' }] }] });
const materialized = (intent_id: string, kind: string, run_id = 'run-1') =>
  record('runtime.user_intent.materialized', { intent_id, outcome: { kind, run_id } });
const metadata = (fields: object = {}, id = nativeId) =>
  record('runtime.session.metadata', { record: { workspace_root: cwd, ...fields } }, id);

const { project, readMarker } = museProjector(nativeId);
const view = (lines: string[], seed: Parameters<typeof project>[1] = { state: 'unknown' }) =>
  project(lines.map((text, start) => ({ start, text })), seed, 'source');

describe('Muse log records', () => {
  it('shows each message once, masks secrets and paths, and keeps tool names only', () => {
    const page = view([
      accepted('Question', 'intent-1'), materialized('intent-1', 'top_level_turn_started'),
      run('started', { prompt: 'internal context and Question' }),
      run('assistant_reasoning_committed', { text: 'private reasoning' }),
      run('assistant_tool_calls_committed', { tool_calls: [{ id: 'a', call_id: 'b', name: 'inspect', args: 'secret input' }] }),
      run('tool_result_batch_committed', { results: [{ tool_call_id: 'a', text: 'secret output' }] }),
      run('assistant_message_committed', { text: 'See /private/file token=sk-abcdefghijklmnopqrstuvwxyz123456' }),
      run('terminal', { terminal: 'completed', reason: null }),
    ]);
    expect(page.state).toBe('idle');
    expect(page.items.map(item => item.kind)).toEqual(['user', 'call', 'result', 'text', 'end']);
    expect(page.items[0]).toMatchObject({ text: 'Question' });
    expect(page.items[1]).toMatchObject({ name: 'inspect', args: '' });
    expect(page.items[2]).toMatchObject({ call: page.items[1].key, output: '' });
    expect(page.items[4]).toMatchObject({ reason: 'stop' });
    expect(new Set(page.items.map(item => item.turn)).size).toBe(1);
    expect(JSON.stringify(page.items)).not.toMatch(/internal context|reasoning|secret (in|out)put|\/private|abcdefghijklmnop/);
  });

  it('ends a turn on its own terminal record only', () => {
    const turn = [run('started', { prompt: 'Go' }), run('assistant_message_committed', { text: 'Last message' })];
    expect(view(turn).state).toBe('busy');
    expect(view([...turn, run('terminal', { terminal: 'completed' }, 'run-2')]).state).toBe('busy');
    expect(view([...turn, run('terminal', { terminal: 'completed' }, 'run-1', 'child')]).state).toBe('busy');
    expect(view([...turn, run('terminal', { terminal: 'a new word' })]))
      .toMatchObject({ state: 'idle', items: [{}, {}, { kind: 'end', reason: 'unknown' }] });
    expect(view([...turn, record('session.end', { record: { exit_reason: 'quit' } })]).state).toBe('idle');
  });

  it('gives the same turn to a page that starts in the middle', () => {
    const lines = [run('started', { prompt: 'Go' }), run('assistant_message_committed', { text: 'One' }),
      run('terminal', { terminal: 'completed' })];
    const all = view(lines);
    expect(readMarker(lines[0])).toEqual({ active: 'run-1', state: 'busy' });
    expect(view(lines.slice(1), readMarker(lines[0])).items).toEqual(all.items.slice(1));
    expect(view(lines.slice(1)).items).toEqual(all.items.slice(1));
    expect(readMarker(lines[2])).toEqual({ state: 'idle' });
  });

  it('adds a text sent during a turn to that turn', () => {
    const page = view([run('started', { prompt: 'Go' }), accepted('Also this', 'intent-2'), materialized('intent-2', 'steered')]);
    expect(page.items).toMatchObject([{ text: 'Go' }, { kind: 'user', text: 'Also this', turn: page.items[0].turn }]);
    expect(page.state).toBe('busy');
  });

  it('reads the records of a frame and skips the marker of omitted ones', () => {
    const children = [metadata(), run('started', { prompt: 'Go' })].map(record_json => ({ record_json }));
    const frame = JSON.stringify({ retained_frame: 'head', children });
    expect(isMain(frame, nativeId, cwd)).toBe(true);
    expect(view([frame, JSON.stringify({ retained_marker: 'omitted' })]).items).toMatchObject([{ kind: 'user', text: 'Go' }]);
  });

  it('refuses a sub-agent, a side conversation, another conversation and another folder', () => {
    expect(isMain(metadata(), nativeId, cwd)).toBe(true);
    for (const field of ['sideOf', 'parent_session_id', 'agent_id', 'subagent_id']) {
      expect(isMain(metadata({ [field]: 'other' }), nativeId, cwd)).toBe(false);
    }
    expect(isMain(metadata({}, 'other'), nativeId, cwd)).toBe(false);
    expect(isMain(metadata(), nativeId, '/elsewhere')).toBe(false);
  });

  it('stops on a record of an unknown shape', () => {
    for (const line of ['{"cut', '[]', JSON.stringify({ schema_version: 2, payload_type: 'runtime.session', payload: {} })]) {
      expect(() => view([line])).toThrow();
    }
  });
});
