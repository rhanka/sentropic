// SPDX-License-Identifier: Apache-2.0

import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createMuseAdapter } from '../../../src/workstation/conversation/adapters/muse/index.js';
import { createGeminiAdapter } from '../../../src/workstation/conversation/adapters/gemini/index.js';
import { createAgyAdapter } from '../../../src/workstation/conversation/adapters/agy/index.js';
import { executableMatches, spawnCapture } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-process.js';
import { launchKey } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-install.js';
import { fakeOpenCodeReader } from './fake-opencode-reader.js';
import { launchFixture } from './launch-fixture.js';

vi.mock('../../../src/workstation/local/h2a/runtime/remote-agent/launch-process.js', async importOriginal => ({
  ...await importOriginal<object>(),
  bootId: async () => 'c6aa5039-ec55-426f-bfae-48c442994935',
  processStamp: async () => ({ uid: process.getuid!(), start: '10', tty: 1, state: 'S', group: 1, foreground: 1 }),
  executableMatches: vi.fn(async () => true),
  descends: async () => true,
}));

const fixtures: Awaited<ReturnType<typeof launchFixture>>[] = [];
const fixture = async (tool: Parameters<typeof launchFixture>[0]) => {
  const box = await launchFixture(tool);
  fixtures.push(box);
  return box;
};
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(fixtures.splice(0).map(box => box.dispose()));
});

it.each(['gemini', 'agy'] as const)('binds %s only to an independently selected pinned main transcript', async tool => {
  const box = await fixture(tool);
  const id = '12345678-1234-1234-1234-123456789abc';
  const path = join(box.directory, tool === 'gemini' ? 'fixture.jsonl' : `brain/${id}/.system_generated/logs/transcript.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  const header = { sessionId: id, kind: 'main', projectHash: createHash('sha256').update(box.directory).digest('hex') };
  await writeFile(path, tool === 'gemini' ? JSON.stringify(header) + '\n' : '');
  const { dev, ino } = await stat(path);
  const event = tool === 'gemini'
    ? { hook_event_name: 'SessionStart', session_id: id, cwd: box.directory, transcript_path: path }
    : { hookEventName: 'SessionStart', conversationId: id, rootConversationId: id, cwd: box.directory,
      workspacePaths: [box.directory], transcriptPath: path };
  await box.start();
  await box.witness(event);
  expect(await box.selection()).toBeNull();
  box.state.main = { id, main: true, cwd: box.directory, transcript: { directory: box.directory, path, dev, ino } };
  if (tool === 'agy') {
    await box.witness({ ...event, rootConversationId: 'another-root' });
    expect(await box.selection()).toBeNull();
  }
  await box.witness({ ...event, text: 'unapproved hook body' });
  const selected = await box.selection();
  expect(JSON.stringify(selected)).not.toContain('unapproved hook body');
  const { birthtimeNs } = await stat(path, { bigint: true });
  expect(selected).toMatchObject({ tool, owner: { path, fileKey: `${dev}:${ino}:${birthtimeNs}` } });
  if (tool === 'agy') {
    await box.witness({ ...event, rootConversationId: 'another-root' });
    expect(await box.selection()).toMatchObject({ tool: 'agy' });
  }
  const adapter = (tool === 'gemini' ? createGeminiAdapter : createAgyAdapter)({
    async owner() {
      const current = await box.selection();
      return current && 'owner' in current ? { state: 'bound', owner: current.owner } : { state: 'refused' };
    },
  });
  const probe = await adapter.probe(box.root, null, box.signal);
  if (probe.state !== 'bound') throw new Error('Fixture probe failed');
  vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 31_000);
  expect(await adapter.probe(box.root, probe.binding, box.signal)).toEqual(probe);
  await expect(adapter.open(probe.binding, box.signal)).rejects.toThrow();
  box.state.revision = 'share';
  const source = await adapter.open(probe.binding, box.signal);
  try {
    expect(await source.snapshot()).toMatchObject({ items: [], cursor: expect.stringMatching(/.+/) });
    await rename(path, path + '.old');
    await writeFile(path, '');
    expect(await box.selection()).toBeNull();
    expect(await source.snapshot()).toMatchObject({ partial: true });
  } finally { await source.close(); }
});

it('discards pre-consent Muse text, publishes a pair and invalidates its lease on revocation', async () => {
  const box = await fixture('muse');
  const id = 'muse-session';
  box.state.main = { id, cwd: box.directory, main: true };
  await box.start();
  const hook = { session_id: id, cwd: box.directory };
  await box.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'before consent' });
  const selected = await box.selection();
  if (selected?.tool !== 'muse') throw new Error('Fixture selection failed');
  expect(await selected.lease.verify(box.signal)).toBe(true);
  await expect(selected.lease.read({ limit: 32 }, box.signal)).rejects.toThrow();
  box.state.revision = 'share';
  await box.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: 'early reply' });
  expect(await selected.lease.read({ limit: 32 }, box.signal)).toEqual({ high: 0, frames: [] });
  await box.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'fixture question' });
  await box.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: 'fixture answer' });
  expect(await selected.lease.read({ limit: 32 }, box.signal)).toEqual({ high: 2, frames: [
    { sequence: 1, turn: 1, payload: { ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'fixture question' } },
    { sequence: 2, turn: 1, payload: { ...hook, hook_event_name: 'Stop', last_assistant_message: 'fixture answer' } },
  ] });
  box.state.revision = null;
  await expect(selected.lease.read({ limit: 32 }, box.signal)).rejects.toThrow();
  expect(await selected.lease.verify(box.signal)).toBe(false);
});

async function muse() {
  const box = await fixture('muse');
  const hook = { session_id: 'muse-session', cwd: box.directory };
  box.state.main = { id: hook.session_id, cwd: box.directory, main: true };
  await box.start();
  // A grant can only be issued for a previously witnessed selection.
  await box.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: 'before consent' });
  box.state.revision = 'share';
  const prompt = (text: string, options?: Parameters<typeof box.witness>[1]) =>
    box.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt: text }, options);
  const stop = (text: string, extra: object = {}) =>
    box.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: text, ...extra });
  const lease = async () => {
    const selected = await box.selection();
    if (selected?.tool !== 'muse') throw new Error('Expected Muse selection');
    return selected.lease;
  };
  return { box, hook, prompt, stop, lease };
}

it('fences a queued prompt even when the old producer returns before its deadline', async () => {
  const { box, prompt, stop } = await muse();
  let hold!: () => void;
  const blocked = new Promise<void>(resolve => { hold = resolve; });
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  box.activation.producer.mockImplementationOnce(async () => { enter(); await blocked; return true; });
  const running = prompt('in flight');
  try {
    await entered;
    await prompt('queued under previous consent', { disconnect: Promise.resolve() });
    box.state.revision = 'next';
  } finally {
    hold();
    await running;
  }
  await stop('late reply');
  const selected = await box.ports.readRemoteCaptureSelection({ ...box.root, identity: JSON.stringify([
    box.target.sid, box.target.generation, box.target.incarnation, 'next']) }, box.signal);
  if (selected?.tool !== 'muse') throw new Error('Expected renewed selection');
  expect(await selected.lease.read({ limit: 32 }, box.signal)).toEqual({ high: 0, frames: [] });
  await prompt('current');
  await stop('current reply');
  expect(await selected.lease.read({ limit: 32 }, box.signal)).toMatchObject({ high: 2 });
});

it('keeps the same Muse grant and completes a turn after 30 seconds without a hook', async () => {
  const { box, prompt, stop, lease } = await muse();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  await prompt('long-running turn');
  const before = await lease();
  clock.mockReturnValue(31_000);
  expect(await before.verify(box.signal)).toBe(true);
  await stop('completed');
  expect((await lease()).binding).toEqual(before.binding);
  expect(await before.read({ limit: 32 }, box.signal)).toMatchObject({ high: 2, frames: [
    { payload: { prompt: 'long-running turn' } }, { payload: { last_assistant_message: 'completed' } },
  ] });
});

it('finishes an accepted Muse witness when the observer disconnects during observation', async () => {
  const { box, hook, prompt, stop, lease } = await muse();
  await prompt('initial');
  const before = await lease();
  let entered!: () => void;
  const observing = new Promise<void>(resolve => { entered = resolve; });
  let resume!: () => void;
  const delayed = new Promise<void>(resolve => { resume = resolve; });
  let witnessSignal: AbortSignal | undefined;
  box.activation.producer.mockImplementationOnce(async (pid, child, _entry, signal) => {
    witnessSignal = signal;
    return pid === child;
  });
  box.activation.observe.mockImplementation(async (_pid, signal) => {
    if (signal === witnessSignal) {
      witnessSignal = undefined;
      entered();
      await delayed;
    }
    return box.state.main;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const disconnect = observing.then(() => vi.advanceTimersByTimeAsync(2_000));
    await box.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'slow hook' }, { disconnect });
  } finally {
    vi.useRealTimers();
    resume();
  }
  await stop('completed');
  expect(await before.read({ limit: 32 }, box.signal)).toMatchObject({ high: 2, frames: [
    { payload: { prompt: 'slow hook' } }, { payload: { last_assistant_message: 'completed' } },
  ] });
});

it('requires attestation beyond ancestry and preserves Muse capture when a tool subprocess cannot be attested', async () => {
  const { box, prompt, stop, lease } = await muse();
  await prompt('native prompt');
  const before = await lease();
  const subprocess = box.child + 1;
  await prompt('forged prompt', { peer: subprocess });
  expect(box.activation.producer).toHaveBeenCalledWith(subprocess, box.child, expect.any(String), expect.any(AbortSignal));
  box.activation.producer.mockRejectedValueOnce(new Error('Tool subprocess lacks native provenance'));
  await prompt('unverifiable prompt', { peer: subprocess });
  await stop('native reply');
  expect(await before.read({ limit: 32 }, box.signal)).toMatchObject({ high: 2, frames: [
    { payload: { prompt: 'native prompt' } }, { payload: { last_assistant_message: 'native reply' } },
  ] });
});

it.each([
  { bound: 'count', queued: 7, bytes: 100 },
  { bound: 'bytes', queued: 4, bytes: 60 * 1024 },
])('enforces the $bound bound behind a disconnected and blocked witness', async ({ queued, bytes }) => {
  const { box, prompt, stop, lease } = await muse();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let entered!: (signal: AbortSignal) => void;
  const active = new Promise<AbortSignal>(resolve => { entered = resolve; });
  box.activation.producer.mockImplementationOnce(async (_pid, _child, _entry, signal) => {
    entered(signal);
    await blocked;
    return true;
  });
  const delayed = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const inspection = vi.mocked(executableMatches).mockClear();
  const peer = box.child + 1;
  try {
    await prompt('blocked', { disconnect: active });
    for (let i = 0; i < queued; i++) {
      await prompt('x'.repeat(bytes), { peer, disconnect: delayed(20) });
    }
    let dropped = false;
    const extra = prompt('y'.repeat(bytes), { peer }).then(() => { dropped = true; });
    try {
      await expect.poll(() => dropped, { timeout: 500 }).toBe(true);
    } finally {
      // Wait for both the extra socket and the later queued deadlines before
      // returning control to the blocked producer.
      await extra;
      await delayed(2_000);
    }
    expect((await active).aborted).toBe(true);
  } finally { release(); }
  await prompt('next accepted prompt');
  await stop('next accepted reply');
  expect(inspection.mock.calls.some(([pid]) => pid === peer)).toBe(false);
  expect(await (await lease()).read({ limit: 32 }, box.signal)).toMatchObject({ high: 2, frames: [
    { payload: { prompt: 'next accepted prompt' } }, { payload: { last_assistant_message: 'next accepted reply' } },
  ] });
});

it('ignores an attested Muse subagent Stop without resetting the main turn', async () => {
  const { box, prompt, stop, lease } = await muse();
  await prompt('main prompt');
  const before = await lease();
  await stop('subagent reply', { agent_id: 'worker' });
  await stop('main reply');
  expect(await before.read({ limit: 32 }, box.signal)).toMatchObject({ high: 2, frames: [
    { payload: { prompt: 'main prompt' } }, { payload: { last_assistant_message: 'main reply' } },
  ] });
});

async function packagedMuseStop(box: Awaited<ReturnType<typeof launchFixture>>, hook: object, bytes: number) {
  const entry = box.activation.overlay.mock.calls[0]![0].entry;
  const script = `
    import { Readable } from 'node:stream';
    const event = { ...JSON.parse(process.argv[2]), hook_event_name: 'Stop', last_assistant_message: '' };
    event.last_assistant_message = 'x'.repeat(Number(process.argv[3]) - Buffer.byteLength(JSON.stringify(event)));
    Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from(JSON.stringify(event))]) });
    await import(process.argv[1]);
  `;
  box.state.peer = box.child;
  try {
    const child = spawnCapture(process.execPath, ['--input-type=module', '-e', script, entry, JSON.stringify(hook), String(bytes)],
      { env: box.spawn.mock.calls[0]![2].env, stdio: 'ignore' });
    expect(await child.done).toEqual({ code: 0, signal: null });
  } finally { box.state.peer = process.pid; }
}

it.each([65_536, 65_537])('ignores an unrelated Muse Stop with %i bytes of observer input', async bytes => {
  const { box, hook, prompt, stop, lease } = await muse();
  await prompt('main prompt');
  const before = await lease();
  await packagedMuseStop(box, { ...hook, agent_id: 'worker' }, bytes);
  await stop('main reply');
  expect(await before.read({ limit: 32 }, box.signal)).toMatchObject({ high: 2, frames: [
    { payload: { prompt: 'main prompt' } }, { payload: { last_assistant_message: 'main reply' } },
  ] });
});

it('shows Muse content and a gap when the prompt or the verified main frame exceeds its limit', async () => {
  const { box, hook, prompt, stop, lease } = await muse();
  await prompt('x'.repeat(13 * 1024));
  const selected = await lease();
  await stop('reply to a large prompt');
  const adapter = createMuseAdapter();
  const detach = adapter.attach(selected);
  try {
    const source = await adapter.adapter.open(selected.binding, box.signal);
    try {
      const page = await source.snapshot();
      expect(page.items).toMatchObject([
        { kind: 'user', text: '[hidden: message too large]' },
        { kind: 'text', text: 'reply to a large prompt' }, { kind: 'end' },
      ]);
      await prompt('next question');
      await packagedMuseStop(box, hook, 65_536);
      const lost = await source.poll(page.cursor);
      expect(lost).toMatchObject({ partial: true, items: [
        { kind: 'text', text: '[hidden: Muse hook too large]' }, { kind: 'end' },
      ] });
      await prompt('following prompt');
      await stop('following reply');
      expect(await source.poll(lost.cursor)).toMatchObject({ partial: false, items: [
        { kind: 'user', text: 'following prompt' }, { kind: 'text', text: 'following reply' }, { kind: 'end' },
      ] });
    } finally { await source.close(); }
  } finally { detach(); }
});

it('confines OpenCode reads, fences route switches, and deactivates without ending the child', async () => {
  const box = await fixture('opencode');
  const another = await fixture('opencode');
  box.state.main = { id: 'ses_first', cwd: box.directory, main: true };
  await box.start();
  await box.witness({ session: 'ses_first', directory: box.directory });
  const selected = await box.selection();
  if (selected?.tool !== 'opencode') throw new Error('Fixture selection failed');
  expect(await another.ports.readRemoteCaptureSelection(another.root, another.signal)).toBeNull();
  another.state.main = { id: 'ses_other', cwd: another.directory, main: true };
  await another.start();
  await another.witness({ session: 'ses_other', directory: another.directory });
  expect(await another.selection()).toMatchObject({ lease: { binding: { nativeId: 'ses_other' } } });
  expect(await box.selection()).toMatchObject({ lease: { binding: { nativeId: 'ses_first' } } });
  expect(box.activation.get).not.toHaveBeenCalled();
  box.state.revision = 'share';
  const stale = await box.ports.readRemoteCaptureSelection({ ...box.root,
    identity: JSON.stringify([box.target.sid, box.target.generation, box.target.incarnation, 'stale']) }, box.signal);
  if (stale?.tool !== 'opencode') throw new Error('Fixture selection failed');
  await expect(stale.lease.get('/session/ses_first', box.signal)).rejects.toThrow();
  box.state.reader = false;
  await expect(selected.lease.get('/session/ses_first', box.signal)).rejects.toThrow();
  box.state.reader = true;
  await expect(selected.lease.get('https://invalid/session/ses_first', box.signal)).rejects.toThrow();
  expect(box.activation.get).not.toHaveBeenCalled();
  expect(await (await selected.lease.get('/session/ses_first', box.signal)).json()).toEqual({ fixture: true });
  box.activation.get.mockImplementationOnce(async () => {
    box.state.main = { id: 'ses_second', cwd: box.directory, main: true };
    return Response.json({ stale: true });
  });
  await expect(selected.lease.get('/session/ses_first', box.signal)).rejects.toThrow();
  await box.witness({ session: 'ses_second', directory: box.directory });
  expect(await box.selection()).toMatchObject({ tool: 'opencode', lease: { binding: { nativeId: 'ses_second' } } });
  expect(await box.ports.deactivateRemoteCapture(box.target, box.signal)).toBe(true);
  await expect.poll(box.selection).toBeNull();
  expect(await box.exit(9)).toMatchObject({ status: 'exited', code: 9 });
});

it('serves a lease request from a separate fake process', async () => {
  const box = await fixture('opencode');
  box.state.main = { id: 'ses_first', cwd: box.directory, main: true };
  box.state.revision = 'share';
  await box.start();
  await box.witness({ session: 'ses_first', directory: box.directory });
  const selected = await box.selection();
  if (selected?.tool !== 'opencode') throw new Error('Fixture selection failed');
  const rpc = join(box.directory, launchKey(box.target), 'r');
  const child = spawnCapture(process.execPath, ['-e', fakeOpenCodeReader, rpc, selected.lease.binding.sourceKey],
    { env: {}, stdio: 'inherit' });
  box.state.peer = child.pid!;
  box.context.authorizeReader = async peer => peer.pid === child.pid;
  expect(await child.done).toEqual({ code: 0, signal: null });
  expect(box.activation.get).toHaveBeenCalledOnce();
});

it('fences an in-flight OpenCode response across renewal of the same source', async () => {
  const box = await fixture('opencode');
  box.state.main = { id: 'ses_first', cwd: box.directory, main: true };
  box.state.revision = 'share';
  await box.start();
  await box.witness({ session: 'ses_first', directory: box.directory });
  const prior = await box.selection();
  if (prior?.tool !== 'opencode') throw new Error('Expected the original OpenCode lease');
  let reply!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { reply = resolve; });
  let entered!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  box.activation.get.mockImplementationOnce(async () => { entered(); return response; });
  const path = '/session/ses_first';
  const stale = expect(prior.lease.get(path, box.signal)).rejects.toThrow();
  try {
    await reading;
    box.state.revision = 'renewed';
    const next = await box.ports.readRemoteCaptureSelection({ ...box.root,
      identity: JSON.stringify([box.target.sid, box.target.generation, box.target.incarnation, 'renewed']) }, box.signal);
    if (next?.tool !== 'opencode') throw new Error('Expected the renewed OpenCode lease');
    expect(next.lease.binding.sourceKey).toBe(prior.lease.binding.sourceKey);
    expect(await (await next.lease.get(path, box.signal)).json()).toEqual({ fixture: true });
  } finally {
    reply(Response.json({ old: true }));
    await stale;
  }
});
