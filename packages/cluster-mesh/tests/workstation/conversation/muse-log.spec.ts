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
const metadata = (fields: object = {}, id = nativeId) =>
  record('runtime.session.metadata', { record: { workspace_root: cwd, ...fields } }, id);

const { readMarker } = museProjector(nativeId);

describe('Muse log records', () => {
  it('reads the records of a frame and skips the marker of omitted ones', () => {
    const children = [metadata(), run('started', { prompt: 'Go' })].map(record_json => ({ record_json }));
    const frame = JSON.stringify({ retained_frame: 'head', children });
    expect(isMain(frame, nativeId, cwd)).toBe(true);
    expect(readMarker(frame)).toEqual({ active: 'run-1', state: 'busy' });
    expect(readMarker(JSON.stringify({ retained_marker: 'omitted' }))).toBeUndefined();
    expect(readMarker(run('terminal', { terminal: 'completed' }))).toEqual({ state: 'idle' });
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
      expect(() => readMarker(line)).toThrow();
    }
  });
});
