// SPDX-License-Identifier: Apache-2.0

import { chmod, lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { read } from '../../../src/workstation/conversation/adapters/vibe/files.js';
import { fileKey } from '../../../src/workstation/conversation/transcript-file.js';
import { envelope, fixture, message, nativeId, root } from './vibe-capture-fixture.js';

describe('Vibe durable conversation capture', () => {
  it.each(['generation', 'log'] as const)('follows only complete records in a %s store', async layout => {
    const f = fixture([message('user')], layout);
    const source = await f.open();
    expect(source.caps()).toEqual({ history: true, follow: true, pieces: false, waits: false,
      context: false, reply: false, typed: false });
    const initial = await source.snapshot();
    expect(initial.items).toMatchObject([{ kind: 'user', text: 'hello' }]);
    expect(await source.summary()).toEqual({ title: 'Fixture', line: 'hello', state: 'busy' });
    const partial = message('answer', 'assistant', 'uncommitted', { generationStatus: 'in_progress' });
    f.append('projection_delta', { delta: [{ op: 'append_entry', entry: partial }] });
    const polled = await source.poll(initial.cursor);
    expect(polled.items).toEqual([]);
    f.append('projection_delta', { delta: [
      { op: 'replace_entry', id: 'answer', entry: message('answer', 'assistant', 'completed') },
      { op: 'set_envelope', state: envelope([], 'completed') },
    ] }, true);
    expect((await source.poll(polled.cursor)).items).toEqual([]);
    f.flush();
    const finished = await source.poll(polled.cursor);
    expect(finished.items).toMatchObject([{ kind: 'text', text: 'completed' }, { kind: 'end', reason: 'stop' }]);
    expect(finished.items.every(item => item.turn === initial.items[0]!.turn)).toBe(true);
    expect((await source.poll(finished.cursor)).items).toEqual([]);
    await source.close();
    await source.close();
    await expect(source.snapshot()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('screens joined text and projects only public, paired effects', async () => {
    const f = fixture([
      message('internal', 'user', 'hook material', { source: 'harness' }),
      message('system', 'system', 'system material'),
      message('child', 'assistant', 'child material', { sessionId: 'child' }),
      message('reason', 'assistant', 'reasoning material', { type: 'reasoning' }),
      message('user', 'user', '', { content: [{ type: 'text', text: 'password=fixture-' },
        { type: 'text', text: 'password123 /private/path' }, { type: 'image', text: 'private image' }] }),
      { type: 'effect', id: 'orphan', sessionId: nativeId, turnId: 'turn-1', generationStatus: 'completed',
        detail: { kind: 'tool', toolName: 'echo' }, state: { status: 'completed', outputText: 'orphan output' } },
      { type: 'effect', id: 'tool', sessionId: nativeId, turnId: 'turn-1', toolCallId: 'raw-native-key',
        generationStatus: 'completed', detail: { kind: 'tool', toolName: 'echo', input: { token: 'fixture-token' } },
        state: { status: 'completed', outputText: 'public output' } },
    ]);
    const source = await f.open();
    const result = await source.snapshot();
    expect(result.items.map(item => item.kind)).toEqual(['user', 'call', 'result']);
    expect(result.items[1]).toMatchObject({ call: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect(result.items[2]).toMatchObject({ call: (result.items[1] as { call: string }).call, output: 'public output' });
    expect(JSON.stringify(result)).not.toMatch(/fixture-password123|private.path|fixture-token|material|private image|orphan output|raw-native-key/);
    await source.close();
  });

  it('keeps the live watermark independent from older pages', async () => {
    const f = fixture(Array.from({ length: 70 }, (_, index) => message(String(index), 'user', String(index))));
    const source = await f.open();
    const latest = await source.snapshot();
    expect(latest.items).toHaveLength(64);
    expect(latest.before).toBeDefined();
    f.append('projection_delta', { delta: [{ op: 'append_entry', entry: message('new', 'assistant', 'new') }] });
    const live = await source.poll(latest.cursor);
    const older = await source.snapshot(latest.before);
    expect(older.cursor).toBe(latest.cursor);
    expect(older.items).toHaveLength(6);
    expect(live.items).toMatchObject([{ kind: 'text', text: 'new' }]);
    expect((await source.poll(live.cursor)).items).toEqual([]);
    await source.close();
  });

  it('retires the buffered feed when ownership changes during a read', async () => {
    const f = fixture([message('one')]);
    const source = await f.open();
    const initial = await source.snapshot();
    f.append('projection_delta', { delta: [{ op: 'append_entry', entry: message('two') }] });
    let rechecks = 0;
    f.discover(async () => ++rechecks === 1 ? f.owner : { ...f.owner, identity: 'changed' });
    expect((await source.poll(initial.cursor)).items).toMatchObject([{ kind: 'gap' }]);
    expect(source.caps().follow).toBe(false);
    await source.close();
  });

  it('refuses ambiguity, unsupported versions, and a replaced binding', async () => {
    const f = fixture([]);
    const { signal } = new AbortController();
    const initial = await f.adapter.probe(root, null, signal);
    if (initial.state !== 'bound') throw new Error(initial.state);
    f.discover(async () => 'ambiguous');
    expect(await f.adapter.probe(root, initial.binding, signal)).toEqual({ state: 'ambiguous' });
    f.discover(async () => ({ ...f.owner, version: '3.2.8' }));
    expect(await f.adapter.probe(root, null, signal)).toEqual({ state: 'unsupported' });
    f.discover(async () => ({ ...f.owner, start: '16' }));
    expect(await f.adapter.probe(root, initial.binding, signal)).toEqual({ state: 'changed' });
    await expect(f.adapter.open(initial.binding, signal)).rejects.toThrow('binding lost');
  });

  it('signals a gap on same-generation journal replacement or truncation', async () => {
    const f = fixture([message('one')]);
    const source = await f.open();
    f.append('projection_delta', { delta: [{ op: 'append_entry', entry: message('two') }] });
    const initial = await source.snapshot();
    f.file(f.journal, '');
    expect((await source.poll(initial.cursor)).items).toMatchObject([{ kind: 'gap' }]);
    const restored = await source.snapshot();
    expect(restored.items).toHaveLength(1);
    f.file(f.journal, '', 'replacement');
    expect((await source.poll(restored.cursor)).partial).toBe(true);
    await source.close();
  });

  it('propagates abort and drops its capabilities', async () => {
    const f = fixture([]);
    const controller = new AbortController();
    const source = await f.open(controller.signal);
    controller.abort();
    await expect(source.summary()).rejects.toMatchObject({ name: 'AbortError' });
    expect(source.caps().history).toBe(false);
    await source.close();
  });

  it('reads private files and refuses permissive files and symlinked paths', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vibe-capture-'));
    const { signal } = new AbortController();
    const file = join(directory, 'publication');
    const symlinked = join(directory, 'link');
    try {
      const store = { directory, storeKey: fileKey(await lstat(directory, { bigint: true })) };
      await writeFile(file, 'safe\n', { mode: 0o600 });
      await expect(read(file, 5, signal, store)).resolves.toMatchObject({ bytes: Buffer.from('safe\n') });
      await expect(read(file, 4, signal, store)).rejects.toThrow('limit');
      await symlink(file, symlinked);
      await expect(read(symlinked, 5, signal, store)).rejects.toThrow('access-refused');
      await chmod(file, 0o644);
      await expect(read(file, 5, signal, store)).rejects.toThrow('not private');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a different store occupying the same path for one publication read', async () => {
    const base = await mkdtemp(join(tmpdir(), 'vibe-store-'));
    const directory = join(base, 'selected');
    const path = join(directory, 'CURRENT');
    const signal = new AbortController().signal;
    try {
      await mkdir(directory);
      await writeFile(path, 'original', { mode: 0o600 });
      const store = { directory, storeKey: fileKey(await lstat(directory, { bigint: true })) };
      await rename(directory, join(base, 'original'));
      await mkdir(directory);
      await writeFile(path, 'different', { mode: 0o600 });
      await expect(read(path, 32, signal, store)).rejects.toThrow('store changed');
      await rename(directory, join(base, 'other'));
      await rename(join(base, 'original'), directory);
      expect((await read(path, 32, signal, store))?.bytes.toString()).toBe('original');
    } finally { await rm(base, { recursive: true, force: true }); }
  });
});
