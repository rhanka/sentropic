// SPDX-License-Identifier: Apache-2.0

import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adapter, createAgyAdapter } from '../../../src/workstation/conversation/adapters/agy/index.js';
import type { RecordOwner } from '../../../src/workstation/conversation/adapters/gemini/record-owner.js';

const root = { sid: 'fixture', identity: 'share-2', pid: 300, start: '400', uid: process.getuid!() };
let dir: string;
let owner: RecordOwner;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'capture-agy-'));
  const nativeId = 'fixture-agy';
  const path = join(dir, 'brain', nativeId, '.system_generated', 'logs', 'transcript.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, await readFile(new URL('./fixtures/agy/native.jsonl', import.meta.url)), { mode: 0o600 });
  const cwd = join(dir, 'cwd');
  await mkdir(cwd);
  owner = {
    binding: { root, cli: 'agy', pid: 301, start: '401', cwd, nativeId, version: '1.6.4' },
    directory: dir, path, instance: 'authenticated-fixture',
    hook: { hookEventName: 'PostInvocation', conversationId: nativeId, cwd, workspacePaths: [cwd], transcriptPath: path },
  };
});

afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Antigravity CLI native transcript', () => {
  it('projects explicit user input and follows finalized text in step order', async () => {
    const capture = createAgyAdapter({ owner: async () => ({ state: 'bound', owner }) });
    const { signal } = new AbortController();
    const found = await capture.probe(root, null, signal);
    if (found.state !== 'bound') throw new Error(found.state);
    const source = await capture.open(found.binding, signal);
    const history = await source.snapshot();
    expect(history.partial).toBe(true);
    expect(history.items).toEqual([
      expect.objectContaining({ kind: 'user', text: 'Hello Antigravity' }),
      expect.objectContaining({ kind: 'text', text: 'Hello from Antigravity', turn: history.items[0].turn }),
      expect.objectContaining({ kind: 'end', reason: 'stop', turn: history.items[0].turn }),
    ]);
    await appendFile(owner.path,
      '{"step_index":5,"type":"USER_INPUT","source":"USER_EXPLICIT","status":"DONE","content":"again"}\n' +
      '{"step_index":6,"type":"PLANNER_RESPONSE","source":"MODEL","status":"RUNNING","content":"draft"}\n' +
      '{"step_index":7,"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","tool_calls":[{"id":"tool-1","name":"list_dir"}]}\n' +
      '{"step_index":8,"type":"GENERIC","source":"MODEL","status":"DONE","content":"raw result"}\n' +
      '{"step_index":9,"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"token=fixture_secret_value"}\n');
    const live = await source.poll(history.cursor);
    expect(live.items.map(item => item.kind)).toEqual(['user', 'call', 'result', 'text', 'end']);
    expect(JSON.stringify(live.items)).not.toMatch(/draft|fixture_secret_value|raw result/);
    expect((await source.poll(live.cursor)).items).toEqual([]);
    await appendFile(owner.path,
      '{"step_index":10,"type":"USER_INPUT","source":"USER_EXPLICIT","content":"stop"}\n' +
      '{"step_index":11,"type":"PLANNER_RESPONSE","source":"MODEL","status":"CANCELED","content":"discard draft"}\n');
    const canceled = await source.poll(live.cursor);
    expect(canceled.items).toEqual([
      expect.objectContaining({ kind: 'user', text: 'stop' }),
      expect.objectContaining({ kind: 'end', reason: 'cancelled' }),
    ]);
    expect(source.caps()).toMatchObject({ history: true, follow: true, pieces: false, waits: false });
    await source.close();
  });

  it('drops the read if the owner revokes it during I/O', async () => {
    let valid = true;
    const control = new AbortController();
    const capture = createAgyAdapter({
      owner: async () => valid ? { state: 'bound', owner } : { state: 'refused' },
      files: async () => ({
        key: 'file',
        async read(signal) {
          expect(signal.aborted).toBe(false);
          valid = false;
          return readFile(owner.path, { signal });
        },
      }),
    });
    const found = await capture.probe(root, null, control.signal);
    if (found.state !== 'bound') throw new Error(found.state);
    const source = await capture.open(found.binding, control.signal);
    expect((await source.snapshot()).items).toEqual([expect.objectContaining({ kind: 'gap' })]);
    expect(source.caps().follow).toBe(false);
  });

  it('fails closed without proof, with mismatched evidence, and after abort', async () => {
    const control = new AbortController();
    const capture = createAgyAdapter({ owner: async () => ({ state: 'bound', owner }) });
    expect(await adapter.probe(root, null, control.signal)).toEqual({ state: 'unsupported' });
    expect(await capture.probe({ ...root, identity: 'other' }, null, control.signal)).toEqual({ state: 'refused' });
    const found = await capture.probe(root, null, control.signal);
    if (found.state !== 'bound') throw new Error(found.state);
    const source = await capture.open(found.binding, control.signal);
    control.abort();
    expect((await source.snapshot()).items).toEqual([expect.objectContaining({ kind: 'gap' })]);
    expect(source.caps().history).toBe(false);
  });

  it('refuses a hook for a child conversation', async () => {
    owner.hook = { ...(owner.hook as object), rootConversationId: 'parent' };
    const capture = createAgyAdapter({ owner: async () => ({ state: 'bound', owner }) });
    expect(await capture.probe(root, null, new AbortController().signal)).toEqual({ state: 'refused' });
  });
});
