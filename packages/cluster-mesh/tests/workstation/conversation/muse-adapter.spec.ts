// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';
import type { Binding } from '../../../src/workstation/conversation/adapters/contract.js';
import { createMuseAdapter, createMuseHookSpool, type MuseHookFrame, type MuseHookLease } from '../../../src/workstation/conversation/adapters/muse/index.js';

const binding: Binding = {
  root: { sid: 'shared', identity: 'generation', pid: 40, start: '100', uid: 1000 },
  cli: 'muse', nativeId: '018f9507-0000-7000-8000-000000009606',
  pid: 42, start: '102', cwd: '/fixture/work', sourceKey: 'private-hook-spool', version: '1.5.5-R11585.1',
};

function frame(sequence: number, text: string, stop = false): MuseHookFrame {
  return { sequence, turn: Math.ceil(sequence / 2), payload: {
    hook_event_name: stop ? 'Stop' : 'UserPromptSubmit',
    session_id: binding.nativeId, cwd: binding.cwd,
    ...(stop ? { last_assistant_message: text } : { prompt: text }),
  } };
}

function fixture(frames: MuseHookFrame[] = []) {
  const { adapter, attach } = createMuseAdapter();
  const signal = new AbortController().signal;
  const verify = vi.fn(async () => true);
  let high = frames.at(-1)?.sequence ?? 0;
  const read: MuseHookLease['read'] = vi.fn(async ({ before, after, limit }) => ({
    high,
    frames: after === undefined
      ? frames.filter(item => before === undefined || item.sequence < before).slice(-limit)
      : frames.filter(item => item.sequence > after).slice(0, limit),
  }));
  const detach = attach({ binding, verify, read });
  return { adapter, attach, signal, verify, read, detach, frames, insert(record: MuseHookFrame) {
    high = record.sequence;
    frames.push(record);
  } };
}

describe('Muse capture adapter', () => {
  it('retains screened native hooks and rejects publisher replay', async () => {
    const { adapter, attach } = createMuseAdapter();
    const spool = createMuseHookSpool({ binding, verify: async () => true });
    const signal = new AbortController().signal;
    attach(spool.lease);
    const prompt = frame(1, 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    await spool.publish(prompt, signal);
    await expect(spool.publish(prompt, signal)).rejects.toThrow('sequence');
    const source = await adapter.open(binding, signal);
    const first = await source.snapshot();
    expect(JSON.stringify(first)).not.toContain('ghp_');
    await spool.publish(frame(2, 'finished', true), signal);
    expect((await source.poll(first.cursor)).items).toMatchObject([
      { kind: 'text', turn: '1', text: 'finished' }, { kind: 'end', turn: '1' },
    ]);
    spool.close();
    await expect(source.summary()).rejects.toThrow('authority lost');
  });

  it('pages retained hooks and follows completed messages once per cursor', async () => {
    const f = fixture(Array.from({ length: 34 }, (_, i) => frame(i + 1, 'same text', i % 2 === 1)));
    expect(await f.adapter.probe(binding.root, null, f.signal)).toEqual({ state: 'bound', binding });
    const source = await f.adapter.open(binding, f.signal);
    expect(source.caps()).toEqual({
      history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: false,
    });
    const latest = await source.snapshot();
    expect(latest.items[0]).toMatchObject({ key: '3', kind: 'user', turn: '2' });
    expect(latest.before).toBeDefined();
    f.insert(frame(35, 'following'));
    expect((await source.snapshot(latest.before)).cursor).toBe(latest.cursor);
    const follow = await source.poll(latest.cursor);
    expect(follow.items).toEqual([{ key: '35', turn: '18', kind: 'user', text: 'following' }]);
    expect((await source.poll(follow.cursor)).items).toEqual([]);
    await expect(source.poll(latest.cursor)).rejects.toThrow('cursor');
    await source.close();
    await source.close();
    await expect(source.summary()).rejects.toThrow();
  });

  it('screens complete hook text and reports a gap after spool eviction', async () => {
    const f = fixture([frame(1, 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789')]);
    const source = await f.adapter.open(binding, f.signal);
    const initial = await source.snapshot();
    expect(JSON.stringify(initial)).not.toContain('ghp_');
    f.frames.length = 0;
    f.insert(frame(3, 'retained'));
    expect(await source.poll(initial.cursor)).toMatchObject({ partial: true, items: [{ kind: 'gap' }] });
  });

  it('rejects ambiguity and discards reads if the launch is withdrawn', async () => {
    const f = fixture([frame(1, 'private')]);
    const cancelOther = f.attach({ binding: { ...binding, nativeId: 'another-session' }, verify: f.verify, read: f.read });
    expect(await f.adapter.probe(binding.root, null, f.signal)).toEqual({ state: 'ambiguous' });
    expect(f.read).not.toHaveBeenCalled();
    cancelOther();
    const source = await f.adapter.open(binding, f.signal);
    f.verify.mockImplementationOnce(async () => true).mockImplementationOnce(async () => {
      f.detach();
      return true;
    });
    await expect(source.snapshot()).rejects.toThrow('authority lost');
  });

  it('rejects a hook from another session even with the same cwd', async () => {
    const foreign = frame(1, 'foreign');
    Object.assign(foreign.payload as object, { session_id: 'another-session' });
    const f = fixture([foreign]);
    const source = await f.adapter.open(binding, f.signal);
    await expect(source.snapshot()).rejects.toThrow('identity');
  });
});
