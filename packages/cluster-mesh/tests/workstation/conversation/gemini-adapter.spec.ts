// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adapter, attachGeminiOwner, createGeminiAdapter } from '../../../src/workstation/conversation/adapters/gemini/index.js';
import type { RecordOwner } from '../../../src/workstation/conversation/adapters/gemini/record-owner.js';

const root = { sid: 'fixture', identity: 'share-1', pid: 100, start: '200', uid: process.getuid!() };
const signal = () => new AbortController().signal;
let dir: string;
let owner: RecordOwner;
let current: RecordOwner | undefined;
let fixture: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'capture-gemini-'));
  const cwd = join(dir, 'cwd');
  await mkdir(cwd);
  const path = join(dir, 'session.jsonl');
  fixture = (await readFile(new URL('./fixtures/gemini/native.jsonl', import.meta.url), 'utf8'))
    .replace('"projectHash":"fixture"', `"projectHash":"${createHash('sha256').update(cwd).digest('hex')}"`);
  await writeFile(path, fixture, { mode: 0o600 });
  owner = current = {
    binding: { root, cli: 'gemini', pid: 101, start: '201', cwd, nativeId: 'fixture-gemini', version: '0.71.1' },
    directory: dir, path, instance: 'authenticated-fixture',
    hook: { hook_event_name: 'BeforeAgent', session_id: 'fixture-gemini', cwd, transcript_path: path },
  };
});

afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const instance = () => createGeminiAdapter({
  owner: async () => current ? { state: 'bound', owner: current } : { state: 'ended' },
});

async function open() {
  const capture = instance();
  const found = await capture.probe(root, null, signal());
  if (found.state !== 'bound') throw new Error(found.state);
  return capture.open(found.binding, signal());
}

describe('Gemini CLI native recording', () => {
  it('projects main text and completed tool pairs while discarding private payloads', async () => {
    const source = await open();
    expect(source.caps()).toEqual({
      history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: false,
    });
    const page = await source.snapshot();
    expect(page.partial).toBe(false);
    expect(page.items.map(item => item.kind)).toEqual(['user', 'text', 'call', 'result']);
    expect(page.items[0]).toMatchObject({ text: 'Hello Gemini' });
    expect(page.items[1]).toMatchObject({ text: 'Hello from Gemini', turn: page.items[0].turn });
    expect(page.items[2]).toMatchObject({ name: 'list_directory', args: '' });
    expect(page.items[3]).toMatchObject({ output: '', error: false });
    expect(JSON.stringify(page.items)).not.toMatch(/hidden |expanded context|private\/path|raw output/);
    expect(await source.summary()).toEqual({ state: 'unknown', line: 'Hello from Gemini' });
    await source.close();
    await source.close();
    expect(source.caps().history).toBe(false);
  });

  it('follows complete appends once and gaps on a patch that changes delivered text', async () => {
    const source = await open();
    const first = await source.snapshot();
    await appendFile(owner.path, '{"id":"u2","type":"user","content":"Second');
    const torn = await source.poll(first.cursor);
    expect(torn).toMatchObject({ cursor: first.cursor, items: [], partial: true });
    await appendFile(owner.path, ' turn"}\n');
    const next = await source.poll(torn.cursor);
    expect(next.items).toEqual([expect.objectContaining({ kind: 'user', text: 'Second turn' })]);
    expect((await source.poll(next.cursor)).items).toEqual([]);
    await appendFile(owner.path, '{"$patch":{"id":"g1","content":"rewritten"}}\n');
    expect((await source.poll(next.cursor)).items).toEqual([expect.objectContaining({ kind: 'gap' })]);
    expect(source.caps().follow).toBe(false);
  });

  it('keeps older pages at the original live watermark during appends', async () => {
    await appendFile(owner.path, Array.from({ length: 70 }, (_, id) =>
      JSON.stringify({ id: `page-${id}`, type: 'user', content: `message ${id}` }) + '\n').join(''));
    const source = await open();
    const latest = await source.snapshot();
    await appendFile(owner.path, '{"id":"live","type":"user","content":"new"}\n');
    expect(latest.before).toBeTruthy();
    const older = await source.snapshot(latest.before);
    expect(older.cursor).toBe(latest.cursor);
    expect(latest.items.length + older.items.length).toBe(74);
    expect((await source.poll(latest.cursor)).items).toEqual([expect.objectContaining({ text: 'new' })]);
  });

  it('requires current owner proof and rejects replacement and symlink sources', async () => {
    expect(await adapter.probe(root, null, signal())).toEqual({ state: 'unsupported' });
    const capture = instance();
    const found = await capture.probe(root, null, signal());
    if (found.state !== 'bound') throw new Error(found.state);
    current = { ...owner, binding: { ...owner.binding, start: '999' } };
    expect(await capture.probe(root, found.binding, signal())).toEqual({ state: 'changed' });
    current = owner;
    const source = await capture.open(found.binding, signal());
    const first = await source.snapshot();
    await rename(owner.path, join(dir, 'original'));
    await writeFile(owner.path, fixture);
    expect((await source.poll(first.cursor)).items[0].kind).toBe('gap');
    await rm(owner.path);
    await symlink(join(dir, 'original'), owner.path);
    expect(await capture.probe(root, null, signal())).toEqual({ state: 'refused' });
  });

  it('rejects foreign session metadata and subagent records', async () => {
    for (const contents of [
      fixture.replace('fixture-gemini', 'other'), fixture.replace('"main"', '"subagent"'),
      fixture.replace(/"projectHash":"[^"]+"/, '"projectHash":"foreign"'),
    ]) {
      await writeFile(owner.path, contents);
      expect((await (await open()).snapshot()).items).toEqual([expect.objectContaining({ kind: 'gap' })]);
    }
  });

  it('uses only the current unambiguous owner registered for the terminal', async () => {
    const verify = async () => ({ state: 'bound', owner }) as const;
    const detach = attachGeminiOwner(root, verify);
    const sibling = attachGeminiOwner(root, verify);
    try {
      expect(await adapter.probe(root, null, signal())).toEqual({ state: 'ambiguous' });
      sibling();
      const found = await adapter.probe(root, null, signal());
      if (found.state !== 'bound') throw new Error(found.state);
      const source = await adapter.open(found.binding, signal());
      const first = await source.snapshot();
      detach();
      expect((await source.poll(first.cursor)).items[0].kind).toBe('gap');
    } finally {
      sibling();
      detach();
    }
  });
});
