// SPDX-License-Identifier: Apache-2.0

import { appendFile, mkdtemp, realpath, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Root } from '../../../src/workstation/conversation/adapters/contract.js';
import { adapter as shipped, createMuseNativeAdapter } from '../../../src/workstation/conversation/adapters/muse/native.js';
import type { Discovery } from '../../../src/workstation/conversation/adapters/muse/process.js';
import { identifyFile, withFile } from '../../../src/workstation/conversation/transcript-file.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const root: Root = { sid: 'share', identity: 'incarnation', pid: 12, start: '100', uid: process.getuid!() };
const cwd = '/fixture-workspace';
const row = (payload_type: string, payload: object) =>
  JSON.stringify({ schema_version: 1, stream: { kind: 'session', id: nativeId }, payload_type, payload }) + '\n';
const meta = (fields: object = {}) => row('runtime.session.metadata', { record: { workspace_root: cwd, ...fields } });
const run = (kind: string, fields: object = {}) => row('runtime.session', { kind: 'run', run_id: 'run-1', event: { kind, ...fields } });
const say = (text: string) => run('assistant_message_committed', { text });

let dir: string;
let path: string;
let version: string;
let writer: string;
let failure: Discovery | undefined;
let duringRead: (() => Promise<void>) | undefined;
let signal: AbortController;
let searches: number;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'muse-native-test-')));
  path = join(dir, 'session.jsonl');
  version = '1.5.5-R11585.1';
  writer = '14:102';
  failure = undefined;
  duringRead = undefined;
  signal = new AbortController();
  searches = 0;
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const ports: NonNullable<Parameters<typeof createMuseNativeAdapter>[0]> = {
  discover: async (_root, _signal, others) => {
    if (others !== null) searches++;
    if (failure) return failure;
    const file = await identifyFile(path);
    if (!file) return { state: 'absent' };
    return { state: 'found', owner: { pid: 13, start: '101', cwd, nativeId, file, version, writer,
      boot: nativeId, executable: '/fixture-bin/muse' } };
  },
  withFile: (file, use) => withFile(file, async (...given) => {
    const value = await use(...given);
    await duringRead?.();
    return value;
  }),
  now: () => performance.now(),
};
const adapter = createMuseNativeAdapter(ports);

async function open() {
  const probe = await adapter.probe(root, null, signal.signal);
  if (probe.state !== 'bound') throw new Error(probe.state);
  return adapter.open(probe.binding, signal.signal);
}

describe('Muse native capture', () => {
  it('pages the log and waits for the end of a cut last line', async () => {
    await writeFile(path, meta() + run('started', { prompt: 'Question' }) + say('Answer'));
    const source = await open();
    const page = await source.snapshot();
    expect(page.items).toMatchObject([{ kind: 'user', text: 'Question' }, { kind: 'text', text: 'Answer' }]);
    expect(await source.summary()).toMatchObject({ state: 'busy', line: 'Answer' });
    const next = Buffer.from(say('Next é') + run('terminal', { terminal: 'completed' }));
    const cut = next.indexOf(0xc3) + 1;
    await appendFile(path, next.subarray(0, cut));
    expect(await source.poll(page.cursor)).toMatchObject({ items: [], cursor: page.cursor });
    await appendFile(path, next.subarray(cut));
    expect((await source.poll(page.cursor)).items).toMatchObject([{ kind: 'text', text: 'Next é' }, { kind: 'end', reason: 'stop' }]);
    expect(await source.summary()).toMatchObject({ state: 'idle' });
    await source.close();
  });

  it('says that its one conversation is alone', async () => {
    await writeFile(path, meta());
    expect(await adapter.probe(root, null, signal.signal)).toMatchObject({ state: 'bound', binding: { nativeId }, alone: true });
  });

  it('looks for a second holder once for a probe and once for a read', async () => {
    await writeFile(path, meta() + run('started', { prompt: 'Question' }));
    const source = await open();
    // One for the probe, one for the probe of open().
    expect(searches).toBe(2);
    await source.summary();
    expect(searches).toBe(3);
    await source.close();
  });

  it('gives its table to each search of the pages, and none to a reader that asks afresh', async () => {
    await writeFile(path, meta() + run('started', { prompt: 'Question' }));
    const given: unknown[] = [];
    const seen: typeof ports = { ...ports, discover: async (at, end, others) => { given.push(others); return ports.discover(at, end, others); } };
    const table = async () => [];
    for (const others of [table, undefined]) {
      given.length = 0;
      const reader = createMuseNativeAdapter(seen, others);
      const probe = await reader.probe(root, null, signal.signal);
      if (probe.state !== 'bound') throw new Error(probe.state);
      const source = await reader.open(probe.binding, signal.signal);
      await source.summary();
      await source.close();
      expect(given).toEqual([others, null, others, null, others, null]);
    }
    expect([shipped.cli, shipped.polled?.cli, shipped.polled?.polled]).toEqual(['muse', 'muse', undefined]);
  });

  it('refuses a sub-agent, another version and an unproven owner', async () => {
    await writeFile(path, meta({ parent_session_id: 'main' }));
    expect(await adapter.probe(root, null, signal.signal)).toEqual({ state: 'refused' });
    await writeFile(path, meta());
    version = '1.5.6';
    expect(await adapter.probe(root, null, signal.signal)).toEqual({ state: 'unsupported' });
    failure = { state: 'ambiguous' };
    expect(await adapter.probe(root, null, signal.signal)).toEqual(failure);
  });

  it.each(['replaced', 'shortened', 'server', 'owner', 'abort', 'malformed'] as const)('closes the source: %s', async cause => {
    await writeFile(path, meta() + run('started', { prompt: 'Question' }));
    const source = await open();
    const { cursor } = await source.snapshot();
    const change = async () => {
      duringRead = undefined;
      if (cause === 'replaced') {
        await rename(path, join(dir, 'old.jsonl'));
        await writeFile(path, meta());
      } else if (cause === 'shortened') await truncate(path, Buffer.byteLength(meta()));
      else if (cause === 'server') writer = '15:103';
      else if (cause === 'owner') failure = { state: 'refused' };
      else if (cause === 'abort') signal.abort();
      else await appendFile(path, 'corrupt\n');
    };
    // The other causes happen while the file is being read.
    if (cause === 'malformed' || cause === 'shortened') await change();
    else duringRead = change;
    expect(await source.poll(cursor)).toMatchObject({ items: [{ kind: 'gap' }], partial: true });
    expect(source.caps().follow).toBe(false);
    await source.close();
  });
});
