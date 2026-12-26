import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createRegistry, readRoot } from '../../../src/workstation/conversation/adapters/registry.js';
import type { Binding } from '../../../src/workstation/conversation/adapters/contract.js';
import { createVerifiedCaptureLauncher, type RemoteCaptureLauncher } from '../../../src/workstation/local/h2a/runtime/remote-agent/capture-launcher.js';
import { isConversationAllowed } from '../../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import { runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';

const host = vi.hoisted(() => ({ launcher: undefined as RemoteCaptureLauncher | undefined }));
vi.mock('../../../src/workstation/local/h2a/inject-ports.js', async importOriginal => ({
  ...await importOriginal<object>(),
  loadH2aRuntime: async () => ({ remoteCaptureLauncher: host.launcher }),
}));
const box = createRemoteAgentSandbox();
afterEach(() => {
  host.launcher = undefined;
});
afterAll(() => box.dispose());

const signal = new AbortController().signal;
const session = 'fixture-terminal';
const sid = nativeCatalogueSid(session);
const nativeId = '12345678-1234-1234-1234-123456789abc';
const where = { root: box.root, configDir: box.configDir, env: box.env };

it.each(['gemini', 'agy', 'muse', 'opencode'] as const)('binds %s only through its own launcher port', async cli => {
  const root = (await readRoot(sid, 'fixture', process.pid))!;
  const adapter = (await createRegistry()(cli))!;
  expect(await adapter.probe(root, null, signal)).toEqual({ state: 'unsupported' });
  const cwd = box.root;
  const path = cli === 'agy' ? join(cwd, 'brain', nativeId, '.system_generated/logs/transcript.jsonl')
    : join(cwd, 'fixture.jsonl');
  const selected: Binding = { cli, root, pid: root.pid, start: root.start, sourceKey: 'fixture',
    nativeId: cli === 'opencode' ? 'ses_fixture' : nativeId, cwd,
    version: { gemini: '0.71.1', agy: '1.6.4', muse: '1.5.5-R11585.1', opencode: '1.17.15' }[cli] };
  const verify = vi.fn(async () => true);
  const check = vi.fn(async () => ({ high: 0, frames: [] }));
  const get = vi.fn(async () => new Response());
  host.launcher = {
    async recordOwner(request, tool) {
      expect(request).toEqual(root);
      expect(tool).toBe(cli);
      const hook = cli === 'gemini' ? { cwd, hook_event_name: 'SessionStart', session_id: nativeId, transcript_path: path }
        : { cwd, hookEventName: 'SessionStart', conversationId: nativeId, transcriptPath: path, workspacePaths: [cwd] };
      return { state: 'bound', owner: { binding: selected, directory: cwd, path, instance: 'fixture', hook } };
    },
    async muse() { if (cli !== 'muse') throw new Error('Wrong port'); return { binding: selected, read: check, verify }; },
    async opencode() { if (cli !== 'opencode') throw new Error('Wrong port'); return { binding: selected, get, verify }; },
  };
  if (cli === 'gemini' || cli === 'agy') {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '', { mode: 0o600 });
  }
  const probed = await adapter.probe(root, null, signal);
  expect(probed.state).toBe('bound');
  if (probed.state !== 'bound') throw new Error('Missing fixture binding');
  const source = await adapter.open(probed.binding, signal);
  expect(source.caps()).toMatchObject({ reply: false, typed: false });
  expect(check).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  await source.close();
});

it('binds consent to OpenCode selection and refuses a change across the local prompt', async () => {
  const cli = 'opencode';
  const owner = { id: session, generation: 'g1', incarnation: 'i1', pid: process.pid,
    startedAt: 123, status: 'running' as const, socketPath: '/fixture.sock', cliHost: cli } as const;
  let selection = 'ses_first';
  const get = vi.fn(async () => new Response());
  host.launcher = {
    recordOwner: async () => ({ state: 'unsupported' }), muse: async () => null,
    async opencode(root) {
      const binding: Binding = { cli, root, pid: root.pid, start: root.start, cwd: box.root,
        nativeId: selection, sourceKey: selection, version: '1.17.15' };
      return { binding, get, verify: async () => selection === binding.nativeId };
    },
  };
  const on = (askConversation: (label: string, tool: string) => Promise<'accepted'>) =>
    runRemoteControlVerbAsync('on', { ...where, session, confirm: 'on', liveChat: true, isInteractive: true,
      readNativeInventory: async () => ({ complete: true, sessions: [owner] }), askConversation });
  expect(await on(async (_, tool) => {
    expect(tool).toBe(cli);
    selection = 'ses_second';
    return 'accepted';
  })).toMatchObject({ ok: false, reason: 'invalid-session' });
  expect(readShareOptIn({ ...where, sid })).toBeUndefined();
  expect((await on(async () => 'accepted')).ok).toBe(true);
  const grant = readShareOptIn({ ...where, sid })!;
  expect(grant.captureConsent?.tool).toBe(cli);
  const input = { ...where, owner, sid, hostGeneration: 'g1', incarnation: 'i1', shareRevision: grant.shareRevision };
  expect(await isConversationAllowed({ ...input, tool: cli })).toBe(true);
  expect(await isConversationAllowed({ ...input, tool: 'claude' })).toBe(false);
  expect(await isConversationAllowed({ ...input, tool: 'gemini' })).toBe(false);
  selection = 'ses_first';
  expect(await isConversationAllowed({ ...input, tool: cli })).toBe(false);
  expect(readShareOptIn({ ...where, sid })?.shareRevision).toBe(grant.shareRevision);
  expect(get).not.toHaveBeenCalled();
});

it('checks the launcher boot and both process starts before renewing a source', async () => {
  const root = (await readRoot(sid, 'fixture', process.pid))!;
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  let start = root.start;
  let boot = bootId;
  const launcher = createVerifiedCaptureLauncher(async () => ({
    tool: 'opencode', bootId: boot, lease: {
      binding: { root, cli: 'opencode', version: '1.17.15', cwd: box.root, pid: root.pid,
        start, nativeId: 'ses_test', sourceKey: 'connection' },
      verify: async () => true,
      get: async () => new Response(),
    },
  }));
  const lease = await launcher.opencode(root, signal);
  expect(await lease?.verify(signal)).toBe(true);
  start = '1';
  expect(await lease?.verify(signal)).toBe(false);
  start = root.start;
  expect(await lease?.verify(signal)).toBe(true);
  boot = 'old-boot';
  expect(await lease?.verify(signal)).toBe(false);
  expect(await launcher.opencode(root, signal)).toBeNull();
});
