import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createGeminiAdapter } from '../../../src/workstation/conversation/adapters/gemini/index.js';
import { createAgyAdapter } from '../../../src/workstation/conversation/adapters/agy/index.js';
import { spawnCapture } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-process.js';
import { launchKey } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-install.js';
import { fakeOpenCodeReader } from './fake-opencode-reader.js';
import { launchFixture } from './launch-fixture.js';

vi.mock('../../../src/workstation/local/h2a/runtime/remote-agent/launch-process.js', async importOriginal => ({
  ...await importOriginal<object>(),
  bootId: async () => 'c6aa5039-ec55-426f-bfae-48c442994935',
  processStamp: async () => ({ uid: process.getuid!(), start: '10', tty: 1, state: 'S', group: 1, foreground: 1 }),
  executableMatches: async () => true,
  descends: async () => true,
}));

const fixtures: Awaited<ReturnType<typeof launchFixture>>[] = [];
const fixture = async (tool: Parameters<typeof launchFixture>[0]) => {
  const box = await launchFixture(tool);
  fixtures.push(box);
  return box;
};
afterEach(async () => { await Promise.all(fixtures.splice(0).map(box => box.dispose())); });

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
  await box.witness(event);
  const selected = await box.selection();
  expect(selected).toMatchObject({ tool, owner: { path, fileKey: `${dev}:${ino}` } });
  const adapter = (tool === 'gemini' ? createGeminiAdapter : createAgyAdapter)({
    async owner() {
      const current = await box.selection();
      return current && 'owner' in current ? { state: 'bound', owner: current.owner } : { state: 'refused' };
    },
  });
  const probe = await adapter.probe(box.root, null, box.signal);
  if (probe.state !== 'bound') throw new Error('Fixture probe failed');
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
