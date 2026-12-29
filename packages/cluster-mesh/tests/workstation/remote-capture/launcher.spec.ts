// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createRegistry, readRoot } from '../../../src/workstation/conversation/adapters/registry.js';
import type { Binding } from '../../../src/workstation/conversation/adapters/contract.js';
import type { CaptureSource } from '../../../src/workstation/conversation/handoff.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { captureBindingProof, captureShareBinding, createVerifiedCaptureLauncher, type RemoteCaptureLauncher } from '../../../src/workstation/local/h2a/runtime/remote-agent/capture-launcher.js';
import { isConversationAllowed } from '../../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import { createCatalogueProjector } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import type { CaptureActivation } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-context.js';
import { runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { launchFixture } from './launch-fixture.js';

const host = vi.hoisted(() => ({
  launcher: undefined as RemoteCaptureLauncher | undefined,
  ports: undefined as Awaited<ReturnType<typeof launchFixture>>['ports'] | undefined,
  start: '',
}));
vi.mock('../../../src/workstation/local/h2a/inject-ports.js', async importOriginal => ({
  ...await importOriginal<object>(),
  loadH2aRuntime: async () => ({ remoteCaptureLauncher: host.launcher, ...host.ports }),
}));
vi.mock('../../../src/workstation/local/h2a/runtime/remote-agent/launch-process.js', async importOriginal => ({
  ...await importOriginal<object>(),
  processStamp: async () => ({ uid: process.getuid!(), start: host.start, tty: 1, state: 'S', group: 1, foreground: 1 }),
  executableMatches: async () => true,
  descends: async () => true,
}));
const box = createRemoteAgentSandbox();
afterEach(() => {
  host.launcher = undefined;
  host.ports = undefined;
});
afterAll(() => box.dispose());

const signal = new AbortController().signal;
const session = 'fixture-terminal';
const sid = nativeCatalogueSid(session);
const nativeId = '12345678-1234-1234-1234-123456789abc';
const where = { root: box.root, configDir: box.configDir, env: box.env };

it.each(['stdin', 'attestation'])('shares and renews through consent, catalogue and serving during %s', async stage => {
  const local = createRemoteAgentSandbox();
  onTestFinished(() => local.dispose());
  const owner = { id: session, generation: 'g1', incarnation: 'i1', pid: process.pid, startedAt: 123,
    status: 'running' as const, socketPath: '/fixture.sock', cliHost: 'muse' as const };
  const launchRoot = (await readRoot(sid, 'before-any-share', owner.pid))!;
  host.start = launchRoot.start;
  const capture = await launchFixture('muse', { root: launchRoot, child: owner.pid,
    target: { ...owner, ok: true, sid, nativeId: owner.id } });
  onTestFinished(() => capture.dispose());
  host.ports = capture.ports;
  capture.state.main = { id: 'muse-main', cwd: capture.directory, main: true, originAgentSessionId: 'fixture-origin' };
  const qualification: NonNullable<CaptureActivation['qualification']> = {
    dialect: 'native', pluginIdentity: 'observer', pluginVersion: '1', receipts: {},
    capabilities: undefined,
  };
  const digest = 'a'.repeat(64);
  const bit = { state: 'contract-only', producerRef: 'fixture', cliVersion: capture.activation.executable.version,
    dialect: 'native', executableDigest: capture.activation.executable.digest, pluginDigest: capture.activation.assetDigest,
    receiptDigest: null, sourceGap: null };
  qualification.capabilities = {
    format: 'h2a.session-capture/1', kind: 'capabilities', hostKind: 'muse', originAgentSessionId: 'fixture-origin',
    cliVersion: bit.cliVersion, cliExecutableDigest: bit.executableDigest, providerDialect: 'native',
    pluginIdentity: qualification.pluginIdentity, pluginVersion: qualification.pluginVersion, pluginDigest: bit.pluginDigest,
    matrixDigest: digest, capabilityRevision: 1, matrixSource: 'H2A_HOST_HOOK_CAPABILITIES',
    convergenceManifestDigest: null, providerTupleDigest: digest, rc0CapabilitiesDigest: digest,
    declaredLosses: [], pointOrdering: [], sourceRef: { sourceGeneration: 1, sourceSessionId: 'muse-main', streamIncarnation: 'fixture' },
    columns: ['typed-message', 'typed-tool-call', 'typed-tool-result', 'permission-request', 'permission-response',
      'literal-input', 'pty-fallback', 'sub-agent-call-attribution'].map(column =>
      ({ column, state: 'gap', cliVersion: bit.cliVersion, dialect: 'native', receiptDigest: null, sourceGap: null })),
    bits: { ptyBytes: bit, structuredDeltas: { ...bit, state: 'installed-qualified', receiptDigest: digest },
      completePermissionContext: bit, literalInput: bit, permissionResponse: bit },
  };
  qualification.receipts.structuredDeltas = { producerRef: bit.producerRef, receiptDigest: digest, expiresAt: Date.now() + 60_000 };
  Object.assign(capture.activation, { qualification, provenance: 'installed' });
  capture.context.authorize = async binding => {
    const grant = readShareOptIn({ ...local, sid });
    if (grant?.captureConsent?.tool !== binding.cli) return null;
    const shared = captureShareBinding(binding, capture.target, grant.shareRevision);
    return grant.captureConsent.proof === captureBindingProof(shared, capture.target) ? grant.shareRevision : null;
  };
  await capture.start();
  const hook = { session_id: capture.state.main.id, cwd: capture.directory };
  await capture.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'private before consent' });
  const readNativeInventory = async () => ({ complete: true, sessions: [owner] });
  const askConversation = vi.fn(async () => 'accepted' as const);
  const consent = () => runRemoteControlVerbAsync('on', { ...local, session, confirm: 'on', liveChat: true,
    isInteractive: true, readNativeInventory, askConversation });
  async function changeGrant() {
    expect(await consent()).toMatchObject({ ok: true });
    const revision = readShareOptIn({ ...local, sid })!.shareRevision;
    const next = await capture.ports.readRemoteCaptureSelection({ ...launchRoot,
      identity: JSON.stringify([sid, owner.generation, owner.incarnation, revision]) }, signal);
    if (next?.tool !== 'muse') throw new Error('Expected the new Muse lease');
    expect(await next.lease.read({ limit: 32 }, signal)).toEqual({ high: 0, frames: [] });
  }
  async function packagedPrompt(prompt: string, renew = false) {
    // Give the packaged hook all bytes but hold EOF until after consent.
    const script = `
      import { Readable } from 'node:stream';
      import { once } from 'node:events';
      const gate = process.stdin;
      const input = Readable.from((async function* () {
        yield Buffer.from(process.argv[2]);
        process.stdout.write('read');
        gate.resume();
        await once(gate, 'end');
      })());
      Object.defineProperty(process, 'stdin', { value: input });
      await import(process.argv[1]);
    `;
    const event = { ...hook, hook_event_name: 'UserPromptSubmit', prompt };
    const entry = capture.activation.overlay.mock.calls[0]![0].entry;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, entry, JSON.stringify(event)],
      { env: capture.spawn.mock.calls[0]![2].env });
    const done = once(child, 'close');
    capture.state.peer = capture.child;
    try {
      const [chunk] = await Promise.race([once(child.stdout, 'data'), done]);
      expect(String(chunk)).toBe('read');
      capture.state.peer = process.pid;
      if (renew) await changeGrant();
    } finally {
      child.stdin.end();
      capture.state.peer = process.pid;
      expect(await done).toEqual([0, null]);
    }
  }
  async function consentDuringAttestation(prompt: string) {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    capture.activation.producer.mockImplementationOnce(async () => { enter(); await blocked; return true; });
    const pending = capture.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt });
    try {
      await entered;
      await changeGrant();
    } finally {
      release();
      await pending;
    }
  }
  async function consentDuringPrompt(prompt: string) {
    if (stage === 'stdin') await packagedPrompt(prompt, true);
    else await consentDuringAttestation(prompt);
    await capture.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: 'late reply' });
  }
  await consentDuringPrompt('delayed before consent');
  expect(askConversation).toHaveBeenCalledWith(session, 'muse');
  const grant = readShareOptIn({ ...local, sid })!;
  expect(grant.captureConsent?.tool).toBe('muse');
  const { shareRevision } = grant;
  const identity = JSON.stringify([sid, owner.generation, owner.incarnation, shareRevision]);
  const servingRoot = { ...launchRoot, identity };
  const adapter = (await createRegistry()('muse'))!;
  const probe = await adapter.probe(servingRoot, null, signal);
  if (probe.state !== 'bound') throw new Error('Serving probe failed');
  const catalogue = createCatalogueProjector({ ...local, readPresences: () => [], readNativeInventory, pollIntervalMs: 10 });
  onTestFinished(() => catalogue.stopWatch());
  const summaries: Record<string, unknown>[] = [];
  catalogue.startWatch(() => {}, record => { summaries.push(record); return true; }, async () => true);
  await expect.poll(() => catalogue.getProjection()?.rows[0]?.shareRevision).toBe(shareRevision);
  expect(await catalogue.conversationAllowed(sid, shareRevision, owner.generation, owner.incarnation)).toBe(true);
  expect(await catalogue.captureInstalled(sid, shareRevision, probe.binding)).toBe(true);
  expect(await catalogue.captureInstalled(sid, 'another-revision', probe.binding)).toBe(false);
  const handoff = catalogue.conversationHandoff(sid, shareRevision, owner.generation, owner.incarnation, async () => true);
  const dispatched = vi.fn();
  for (const source of [{ ...probe.binding, sourceKey: 'unapproved' },
    { ...probe.binding, root: { ...servingRoot, identity: 'former grant' } }]) {
    expect(await catalogue.conversationAllowed(sid, shareRevision, owner.generation, owner.incarnation, 'muse', source)).toBe(false);
    await handoff(dispatched, source);
  }
  expect(dispatched).not.toHaveBeenCalled();
  await handoff(dispatched, probe.binding);
  expect(dispatched).toHaveBeenCalledOnce();
  expect(await capture.ports.readRemoteCaptureSelection({ ...servingRoot,
    identity: JSON.stringify([sid, owner.generation, 'other-incarnation', shareRevision]) }, signal)).toBeNull();

  await capture.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'shared prompt' });
  await capture.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: 'shared reply' });
  async function readWire(revision: string, root: typeof servingRoot) {
    const allowed = (source?: CaptureSource | null) =>
      catalogue.conversationAllowed(sid, revision, owner.generation, owner.incarnation, 'muse', source);
    const stream = new ConversationStream(root.identity, sid, { cliHost: 'muse', now: Date.now, onWithdrawn: vi.fn() });
    onTestFinished(() => stream.close());
    const send = vi.fn((record: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(record)));
    expect(stream.attach({
      ch: 2, sid, pid: owner.pid, cliHost: 'muse', identity: root.identity, root, allowed,
      bindingAllowed: binding => catalogue.captureBindingAllowed(sid, revision, binding),
      captureInstalled: binding => catalogue.captureInstalled(sid, revision, binding),
      handoff: catalogue.conversationHandoff(sid, revision, owner.generation, owner.incarnation, allowed), send,
    }, { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid, producer: null, afterCliSeq: 0,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 }, false)).toBe(true);
    await stream.tick();
    return JSON.stringify(send.mock.calls);
  }
  const records = await readWire(shareRevision, servingRoot);
  expect(records).toContain('installed-qualified');
  expect(records).toContain('shared prompt');
  expect(records).toContain('shared reply');
  expect(records).not.toContain('private before consent');
  expect.soft(records).not.toMatch(/delayed before consent|late reply/);
  await expect.poll(() => summaries.at(-1)).toMatchObject({ shareRevision, lastLine: 'shared reply' });

  const prior = await capture.ports.readRemoteCaptureSelection(servingRoot, signal);
  if (prior?.tool !== 'muse') throw new Error('Expected the original Muse lease');
  await capture.witness({ ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'old pending prompt' });
  await consentDuringPrompt('delayed old prompt');
  const renewed = readShareOptIn({ ...local, sid })!.shareRevision;
  expect(renewed).not.toBe(shareRevision);
  await expect(prior.lease.read({ limit: 32 }, signal)).rejects.toThrow();
  await expect.poll(() => catalogue.getProjection()?.rows[0]?.shareRevision).toBe(renewed);
  expect(await catalogue.conversationAllowed(sid, shareRevision, owner.generation, owner.incarnation)).toBe(false);
  expect(await catalogue.conversationAllowed(sid, renewed, owner.generation, owner.incarnation)).toBe(true);
  const next = await capture.ports.readRemoteCaptureSelection({ ...servingRoot,
    identity: JSON.stringify([sid, owner.generation, owner.incarnation, renewed]) }, signal);
  if (next?.tool !== 'muse') throw new Error('Expected the renewed Muse lease');
  expect(next.lease.binding.sourceKey).toBe(prior.lease.binding.sourceKey);
  expect(await catalogue.captureInstalled(sid, renewed, next.lease.binding)).toBe(true);
  await capture.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: 'old pending reply' });
  expect.soft(await next.lease.read({ limit: 32 }, signal)).toEqual({ high: 0, frames: [] });
  await packagedPrompt('renewed prompt');
  await capture.witness({ ...hook, hook_event_name: 'Stop', last_assistant_message: 'renewed reply' });
  const renewedRecords = await readWire(renewed, next.lease.binding.root);
  expect(renewedRecords).toContain('renewed prompt');
  expect(renewedRecords).not.toMatch(/old prompt|old pending|late reply|shared prompt/);
  await expect.poll(() => summaries.at(-1)).toMatchObject({ shareRevision: renewed, lastLine: 'renewed reply' });
  expect(JSON.stringify(summaries)).not.toMatch(/late reply|old pending/);
  expect(JSON.stringify(summaries.filter(row => row.shareRevision === renewed))).not.toContain('shared reply');
  expect(await next.lease.read({ limit: 32 }, signal)).toMatchObject({ high: 2, frames: [
    { payload: { prompt: 'renewed prompt' } }, { payload: { last_assistant_message: 'renewed reply' } },
  ] });
});

it('serves live chat for a proven Claude grant with an anonymous native row and no presence', async () => {
  const local = createRemoteAgentSandbox();
  onTestFinished(() => local.dispose());
  const owner = { id: session, generation: 'g1', incarnation: 'i1', pid: process.pid, startedAt: 123,
    status: 'running' as const, socketPath: '/fixture.sock' };
  const path = join(local.base, 'synthetic-claude.jsonl');
  writeFileSync(path, '', { mode: 0o600 });
  const { dev, ino } = statSync(path);
  const findConversation = vi.fn(async (pid: number) => ({
    pid, procStart: '42', sessionId: 'synthetic-claude', cwd: local.root, transcript: { path, dev, ino }, status: 'idle',
  }));
  const readNativeInventory = async () => ({ complete: true, sessions: [owner] });
  const askConversation = vi.fn(async () => 'accepted' as const);
  expect(await runRemoteControlVerbAsync('on', { ...local, session, confirm: 'on', liveChat: true,
    isInteractive: true, readNativeInventory, askConversation, findConversation })).toMatchObject({ ok: true });
  expect(askConversation).toHaveBeenCalledWith(session, 'claude');
  const { shareRevision } = readShareOptIn({ ...local, sid })!;
  const catalogue = createCatalogueProjector({ ...local, readPresences: () => [], readNativeInventory, findConversation });
  onTestFinished(() => catalogue.stopWatch());
  catalogue.startWatch(() => {});
  await expect.poll(() => catalogue.getProjection()?.rows[0]?.shareRevision).toBe(shareRevision);
  expect(await catalogue.resolveOpen(sid)).toMatchObject({ ok: true, cliHost: 'claude' });
  const send = vi.fn();
  expect(catalogue.withLiveChatAllowed(sid, shareRevision, send)).toMatchObject({ allowed: true });
  expect(send).toHaveBeenCalledOnce();
  expect(await catalogue.conversationAllowed(sid, shareRevision, owner.generation, owner.incarnation)).toBe(true);
  findConversation.mockResolvedValue({ ...await findConversation(owner.pid), sessionId: 'a-different-conversation' });
  expect(await catalogue.conversationAllowed(sid, shareRevision, owner.generation, owner.incarnation)).toBe(false);
});

it.each(['gemini', 'agy', 'muse', 'opencode'] as const)('binds %s only through its own launcher port', async cli => {
  const root = (await readRoot(sid, 'fixture', process.pid))!;
  const adapter = (await createRegistry()(cli))!;
  // agy and Muse also have a reader of the live process: it says that no such tool runs here.
  expect(await adapter.probe(root, null, signal)).toEqual({ state: cli === 'agy' || cli === 'muse' ? 'absent' : 'unsupported' });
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
