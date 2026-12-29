// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Root } from '../../../src/workstation/conversation/adapters/contract.js';
import { createMuseNativeAdapter } from '../../../src/workstation/conversation/adapters/muse/native.js';
import { identifyFile, withFile } from '../../../src/workstation/conversation/transcript-file.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const root: Root = { sid: 'share', identity: 'incarnation', pid: 12, start: '100', uid: process.getuid!() };
const cwd = '/fixture-workspace';
const row = (payload_type: string, payload: object) =>
  JSON.stringify({ schema_version: 1, stream: { kind: 'session', id: nativeId }, payload_type, payload }) + '\n';
const meta = (fields: object = {}) => row('runtime.session.metadata', { record: { workspace_root: cwd, ...fields } });

let dir: string;
let path: string;
let version: string;
let writer: string;
let signal: AbortController;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'muse-native-test-')));
  path = join(dir, 'session.jsonl');
  version = '1.5.5-R11585.1';
  writer = '14:102';
  signal = new AbortController();
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const adapter = createMuseNativeAdapter({
  discover: async () => {
    const file = await identifyFile(path);
    if (!file) return { state: 'absent' };
    return { state: 'found', owner: { pid: 13, start: '101', cwd, nativeId, file, version, writer,
      boot: nativeId, executable: '/fixture-bin/muse' } };
  },
  withFile,
  now: () => performance.now(),
});

describe('Muse native capture', () => {
  it('refuses a sub-agent, and another version', async () => {
    await writeFile(path, meta({ parent_session_id: 'main' }));
    expect(await adapter.probe(root, null, signal.signal)).toEqual({ state: 'refused' });
    await writeFile(path, meta());
    version = '1.5.6';
    expect(await adapter.probe(root, null, signal.signal)).toEqual({ state: 'unsupported' });
  });
});
