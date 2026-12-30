// SPDX-License-Identifier: Apache-2.0

import { appendFile, mkdtemp, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Root } from '../../../src/workstation/conversation/adapters/contract.js';
import { createCodexAdapter } from '../../../src/workstation/conversation/adapters/codex/index.js';
import type { Discovery } from '../../../src/workstation/conversation/adapters/codex/process.js';
import { identifyFile, withFile } from '../../../src/workstation/conversation/transcript-file.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const root: Root = { sid: 'share', identity: 'incarnation', pid: 12, start: '100', uid: process.getuid!() };
const cwd = '/fixture-workspace';
const row = (type: string, payload: object) => JSON.stringify({ timestamp: '2026-09-01T12:00:00.000Z', type, payload }) + '\n';
const meta = (fields: object = {}) => row('session_meta',
  { id: nativeId, session_id: nativeId, cli_version: '0.177.1', cwd, source: 'cli', ...fields });
const event = (type: string, fields: object = {}) => row('event_msg', { type, ...fields });
const completed = (type: string, id: string, fields: object, thread = nativeId) =>
  event('item_completed', { thread_id: thread, turn_id: 'turn-1', item: { type, id, ...fields } });

let dir: string;
let path: string;
let failure: Discovery | undefined;
let start: string;
let signal: AbortController;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codex-rollout-test-'));
  path = join(dir, 'rollout.jsonl');
  failure = undefined;
  start = '101';
  signal = new AbortController();
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const adapter = createCodexAdapter({
  discover: async () => {
    if (failure) return failure;
    const file = await identifyFile(path);
    if (!file) return { state: 'absent' };
    return { state: 'found', owner: { pid: 13, start, cwd, nativeId, file,
      boot: nativeId, executable: '/fixture-bin/codex' } };
  },
  withFile,
  now: () => performance.now(),
});

async function open() {
  const probe = await adapter.probe(root, null, signal.signal);
  if (probe.state !== 'bound') throw new Error(probe.state);
  return adapter.open(probe.binding, signal.signal);
}

describe('Codex rollout capture', () => {
  it('projects the main paginated items, screens joined text and omits private payloads', async () => {
    await writeFile(path, meta() + event('task_started', { turn_id: 'turn-1' }) +
      completed('UserMessage', 'user', { content: [{ type: 'text', text: 'Question' }, { type: 'image', url: 'hidden-image' }] }) +
      row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'internal prompt' }] }) +
      completed('AgentMessage', 'neighbour', { content: [{ type: 'Text', text: 'other thread' }] }, 'other') +
      completed('Reasoning', 'hidden', { content: ['private reasoning'] }) +
      completed('CommandExecution', 'cmd', { source: 'agent', status: 'completed', exit_code: 0, command: ['/private/raw'], aggregated_output: 'secret output' }) +
      completed('AgentMessage', 'assistant', { content: [{ type: 'Text', text: 'token=' }, { type: 'Text', text: 'sk-abcdefghijklmnopqrstuvwxyz123456' }] }) +
      event('task_complete', { turn_id: 'turn-1', last_agent_message: 'duplicate' }));
    const source = await open();
    expect(source.caps()).toEqual({ history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: false });
    const page = await source.snapshot();
    expect(page.items.map(item => item.kind)).toEqual(['user', 'call', 'result', 'text', 'end']);
    expect(page.items[0]).toMatchObject({ text: 'Question' });
    expect(page.items[1]).toMatchObject({ name: 'command execution', args: '{}' });
    expect(page.items[2]).toMatchObject({ call: page.items[1].key, output: 'Exit code 0', error: false });
    expect(JSON.stringify(page.items)).not.toMatch(/abcdefghijklmnopqrstuvwxyz|reasoning|internal prompt|other thread|duplicate|\/private|secret output/);
    expect(await source.summary()).toMatchObject({ state: 'idle', line: expect.stringContaining('token=') });
    await source.close();
  });

  it('pages legacy messages and follows only complete UTF-8 records beyond the snapshot watermark', async () => {
    await writeFile(path, meta() + event('task_started', { turn_id: 'legacy-turn' }) +
      event('user_message', { message: 'Older prompt' }) + event('token_count').repeat(128) +
      event('agent_message', { message: 'First answer' }));
    const source = await open();
    const latest = await source.snapshot();
    expect(latest.items).toMatchObject([{ kind: 'text', text: 'First answer' }]);
    expect(latest.before).toBeDefined();
    const next = Buffer.from(event('agent_message', { message: 'Next é' }));
    const split = next.indexOf(0xc3) + 1;
    await appendFile(path, next.subarray(0, split));
    expect(await source.poll(latest.cursor)).toMatchObject({ items: [], cursor: latest.cursor });
    await appendFile(path, next.subarray(split));
    const older = await source.snapshot(latest.before);
    expect(older.items).toMatchObject([{ kind: 'user', text: 'Older prompt' }]);
    expect(older.cursor).toBe(latest.cursor);
    const follow = await source.poll(latest.cursor);
    expect(follow.items).toMatchObject([{ kind: 'text', text: 'Next é', turn: latest.items[0].turn }]);
    expect((await source.poll(latest.cursor)).items).toEqual(follow.items);
    expect((await source.poll(follow.cursor)).items).toEqual([]);
    await source.close();
  });

  it.each<[unknown, string]>([['cli', 'bound'], ['exec', 'bound'], ['vscode', 'refused'], ['mcp', 'refused'],
    [undefined, 'refused'], [{ subagent: 'review' }, 'refused']])('gives the source %j the answer %s', async (source, state) => {
    await writeFile(path, meta({ source, thread_source: 'user' }));
    expect(await adapter.probe(root, null, signal.signal)).toMatchObject({ state });
  });

  it('refuses loose identity and child rollouts, not the version that created the file', async () => {
    await writeFile(path, meta({ parent_thread_id: 'parent' }));
    expect(await adapter.probe(root, null, signal.signal)).toEqual({ state: 'refused' });
    await writeFile(path, meta({ cli_version: '0.176.0' }));
    expect(await adapter.probe(root, null, signal.signal)).toMatchObject({ state: 'bound', binding: { version: '0.177.1' } });
    failure = { state: 'ambiguous' };
    expect(await adapter.probe(root, null, signal.signal)).toEqual(failure);
  });

  it.each(['inode', 'pid', 'truncate', 'abort', 'malformed'] as const)('retires the source on %s', async cause => {
    await writeFile(path, meta() + event('task_started', { turn_id: 'turn-1' }));
    const source = await open();
    const snapshot = await source.snapshot();
    if (cause === 'inode') {
      await rename(path, join(dir, 'old.jsonl'));
      await writeFile(path, meta());
    } else if (cause === 'pid') start = '102';
    else if (cause === 'truncate') await truncate(path, Buffer.byteLength(meta()));
    else if (cause === 'abort') signal.abort();
    else await appendFile(path, 'corrupt\n');
    expect(await source.poll(snapshot.cursor)).toMatchObject({ items: [{ kind: 'gap' }], partial: true });
    expect(source.caps().follow).toBe(false);
    await source.close();
    await source.close();
  });
});
