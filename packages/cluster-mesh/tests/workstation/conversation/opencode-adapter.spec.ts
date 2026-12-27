// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';
import type { Binding } from '../../../src/workstation/conversation/adapters/contract.js';
import { createOpenCodeAdapter } from '../../../src/workstation/conversation/adapters/opencode/index.js';

const binding: Binding = {
  root: { sid: 'shared', identity: 'generation', pid: 40, start: '100', uid: 1000 },
  cli: 'opencode', nativeId: 'ses_fixture', pid: 42, start: '102',
  cwd: '/fixture/work', sourceKey: 'local-server-generation', version: '1.17.15',
};

function message(at: number, role: 'user' | 'assistant', text: string, complete = true) {
  const id = 'msg_' + String(at).padStart(3, '0');
  const sessionID = binding.nativeId;
  return {
    info: { id, sessionID, role, time: { created: at, ...(complete && role === 'assistant' ? { completed: at } : {}) },
      ...(role === 'assistant' ? { parentID: 'msg_001', finish: 'stop' } : { summary: { title: 'private title' } }) },
    parts: [
      { id: 'prt_a', sessionID, messageID: id, type: 'text', text },
      { id: 'prt_b', sessionID, messageID: id, type: 'reasoning', text: 'private reasoning' },
      { id: 'prt_c', sessionID, messageID: id, type: 'text', text: 'private synthetic', synthetic: true },
    ],
  };
}

function fixture(initial: ReturnType<typeof message>[] = []) {
  const { adapter, attach } = createOpenCodeAdapter();
  const signal = new AbortController().signal;
  const meta = { id: binding.nativeId, directory: binding.cwd, parentID: undefined as string | undefined };
  let rows = initial;
  const get = vi.fn(async (path: string, _signal: AbortSignal) => {
    if (path === '/session/ses_fixture') return Response.json(meta);
    const query = new URL(path, 'http://fixture.invalid').searchParams;
    const end = query.has('before') ? rows.length - 32 : rows.length;
    const remaining = end > 32;
    return Response.json(rows.slice(Math.max(0, end - 32), end),
      remaining ? { headers: { 'X-Next-Cursor': 'nativeCursor' } } : undefined);
  });
  const verify = vi.fn(async () => true);
  const detach = attach({ binding, verify, get });
  return { adapter, signal, meta, get, detach, verify, replace(next: typeof rows) { rows = next; } };
}

describe('OpenCode capture adapter', () => {
  it('uses scoped history and follows only completed public text', async () => {
    const user = message(1, 'user', 'hello');
    const f = fixture([user, message(2, 'assistant', 'unfinished', false)]);
    expect(await f.adapter.probe(binding.root, null, f.signal)).toEqual({ state: 'bound', binding });
    expect(f.get).not.toHaveBeenCalled();
    const source = await f.adapter.open(binding, f.signal);
    expect(source.caps()).toMatchObject({ history: true, follow: true, pieces: false, waits: false, reply: false, typed: false });
    const first = await source.snapshot();
    expect(first.items).toEqual([{ key: 'msg_001', kind: 'user', turn: 'msg_001', text: 'hello' }]);
    expect(first.partial).toBe(true);
    expect((await source.poll(first.cursor)).items).toEqual([]);
    f.replace([user, message(2, 'assistant', 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789')]);
    const follow = await source.poll(first.cursor);
    expect(follow.items).toMatchObject([{ kind: 'text', turn: 'msg_001' }, { kind: 'end', reason: 'stop' }]);
    expect(JSON.stringify(follow)).not.toMatch(/ghp_|private|unfinished/);
    expect((await source.poll(follow.cursor)).items).toEqual([]);
    expect(f.get.mock.calls.map(([path]) => path)).toContain('/session/ses_fixture/message?limit=32');
  });

  it('scopes older tokens and reports divergence of published history', async () => {
    const rows = Array.from({ length: 34 }, (_, i) => message(i + 1, 'user', 'same'));
    const f = fixture(rows);
    const source = await f.adapter.open(binding, f.signal);
    const page = await source.snapshot();
    expect(page.before).toBeDefined();
    const previous = await source.snapshot(page.before);
    expect(previous.items.map(item => item.key)).toEqual(['msg_001', 'msg_002']);
    expect(previous.cursor).toBe(page.cursor);
    await expect(source.snapshot(page.before)).rejects.toThrow('cursor');
    f.replace([...rows.slice(0, -1), message(34, 'user', 'edited')]);
    expect((await source.poll(page.cursor)).items).toMatchObject([{ kind: 'gap' }]);
  });

  it('rejects subagents before fetching messages and closes idempotently', async () => {
    const f = fixture();
    const source = await f.adapter.open(binding, f.signal);
    f.meta.parentID = 'ses_parent';
    await expect(source.snapshot()).rejects.toThrow('main session');
    expect(f.get).toHaveBeenCalledTimes(1);
    await source.close();
    await source.close();
    await expect(source.snapshot()).rejects.toThrow();
    expect(f.get).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight response on close', async () => {
    const f = fixture();
    const source = await f.adapter.open(binding, f.signal);
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const cancel = vi.fn();
    f.get.mockImplementationOnce(async () => Response.json(f.meta));
    f.get.mockImplementationOnce(async () => new Response(new ReadableStream({
      pull() { entered(); },
      cancel,
    })));
    const pending = expect(source.snapshot()).rejects.toThrow();
    await reading;
    await source.close();
    await pending;
    expect(cancel).toHaveBeenCalledOnce();
  });
});
