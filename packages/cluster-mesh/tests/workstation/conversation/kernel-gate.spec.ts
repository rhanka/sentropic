// SPDX-License-Identifier: Apache-2.0

import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Discovery } from '../../../src/workstation/conversation/adapters/codex/process.js';
import type { Adapter, Binding } from '../../../src/workstation/conversation/adapters/contract.js';
import { createRegistry, readRoot } from '../../../src/workstation/conversation/adapters/registry.js';
import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { identifyFile } from '../../../src/workstation/conversation/transcript-file.js';
import { createCatalogueProjector } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { captureBindingProof, captureShareBinding, captureShareIdentity } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-share.js';
import { runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { clearShareOptIn, readShareOptIn, reserveShareRevision, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { fixture, message, nativeId } from './vibe-capture-fixture.js';

const host = vi.hoisted(() => ({
  codex: undefined as (() => Promise<Discovery>) | undefined,
  vibe: undefined as Adapter | undefined,
  reading: undefined as (() => void) | undefined,
}));
// No launcher evidence: only the live process can prove these conversations.
vi.mock('../../../src/workstation/local/h2a/inject-ports.js', async importOriginal => ({
  ...await importOriginal<object>(), loadH2aRuntime: async () => ({}),
}));
vi.mock('../../../src/workstation/conversation/adapters/codex/process.js', () => ({ discover: () => host.codex!() }));
vi.mock('../../../src/workstation/conversation/adapters/codex/rollout.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/workstation/conversation/adapters/codex/rollout.js')>();
  return { ...original, project: (...args: Parameters<typeof original.project>) => { host.reading?.(); return original.project(...args); } };
});
vi.mock('../../../src/workstation/conversation/adapters/vibe/index.js', async importOriginal => ({
  ...await importOriginal<object>(),
  adapter: { cli: 'vibe', probe: (...args: Parameters<Adapter['probe']>) => host.vibe!.probe(...args),
    open: (...args: Parameters<Adapter['open']>) => host.vibe!.open(...args) },
}));

const sid = nativeCatalogueSid('fixture-terminal');
const place = { sid, generation: 'g1', incarnation: 'i1' };
const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
const says = (text: string) => row('event_msg', { type: 'agent_message', message: text });

async function shared(tool: 'codex' | 'vibe') {
  const box = createRemoteAgentSandbox();
  onTestFinished(() => { host.reading = undefined; box.dispose(); });
  const path = join(realpathSync(box.base), 'rollout.jsonl');
  writeFileSync(path, row('session_meta', { id: nativeId, cli_version: '0.177.1', cwd: '/fixture', source: 'cli' }) +
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }) + says('earlier') +
    row('event_msg', { type: 'token_count' }).repeat(128) + says('hello'), { mode: 0o600 });
  const file = (await identifyFile(path))!;
  host.codex = async () => ({ state: 'found', owner: { pid: 13, start: '101', cwd: '/fixture', nativeId, file,
    boot: nativeId, executable: '/fixture/codex' } });
  host.vibe = fixture([message('user')]).adapter;
  const terminal = { id: 'fixture-terminal', generation: 'g1', incarnation: 'i1', pid: process.pid, startedAt: 123,
    status: 'running' as const, socketPath: '/fixture.sock', cliHost: tool };
  const readNativeInventory = async () => ({ complete: true, sessions: [terminal] });
  expect(await runRemoteControlVerbAsync('on', { ...box, session: terminal.id, confirm: 'on', liveChat: true,
    isInteractive: true, readNativeInventory, askConversation: async () => 'accepted' })).toMatchObject({ ok: true });
  const revision = readShareOptIn({ ...box, sid })!.shareRevision;
  const catalogue = createCatalogueProjector({ ...box, readPresences: () => [], readNativeInventory, pollIntervalMs: 10 });
  onTestFinished(() => catalogue.stopWatch());
  catalogue.startWatch(() => {});
  await expect.poll(() => catalogue.getProjection()?.rows[0]?.shareRevision).toBe(revision);
  const root = (await readRoot(sid, captureShareIdentity(place, revision), process.pid))!;
  const found = await (await createRegistry()(tool))!.probe(root, null, new AbortController().signal);
  if (found.state !== 'bound') throw new Error(found.state);

  const withdrawn = vi.fn();
  const send = vi.fn((record: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(record)));
  const stream = new ConversationStream(root.identity, sid, { cliHost: tool, now: Date.now, onWithdrawn: withdrawn });
  onTestFinished(() => stream.close());
  const allowed: Parameters<ConversationStream['attach']>[0]['allowed'] = source =>
    catalogue.conversationAllowed(sid, revision, 'g1', 'i1', tool, source);
  expect(stream.attach({ ch: 2, sid, pid: process.pid, cliHost: tool, identity: root.identity, root, allowed, send,
    bindingAllowed: binding => catalogue.captureBindingAllowed(sid, revision, binding),
    captureInstalled: binding => catalogue.captureInstalled(sid, revision, binding),
    handoff: catalogue.conversationHandoff(sid, revision, 'g1', 'i1', async () => true),
  }, { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 }, false)).toBe(true);
  return { box, path, terminal, revision, catalogue, binding: found.binding, stream, send, withdrawn,
    sent: () => JSON.stringify(send.mock.calls) };
}

it.each(['codex', 'vibe'] as const)('opens an agreed %s conversation found in its own process', async tool => {
  const { stream, sent, catalogue, revision, binding } = await shared(tool);
  await stream.tick();
  expect(sent()).toContain('installed-qualified');
  expect(sent()).toContain('hello');
  const changes: Partial<Binding>[] = [{ version: '0.0.1' }, { sourceKey: 'other' }, { start: '1' }, { pid: 14 },
    { nativeId: 'other' }, { cwd: '/other' }, { root: { ...binding.root, start: '1' } }];
  for (const change of changes) {
    expect(await catalogue.captureInstalled(sid, revision, { ...binding, ...change }), JSON.stringify(change)).toBe(false);
  }
  expect(await catalogue.captureInstalled(sid, 'another-revision', binding)).toBe(false);
});

it.each<[string, boolean]>([['0.177.1', true], ['0.177.2', false]])('gives an agreed Codex %s the answer %s', async (version, open) => {
  const { box, catalogue, binding, terminal } = await shared('codex');
  const reservation = reserveShareRevision();
  const agreed = { ...captureShareBinding(binding, place, reservation.revision), version };
  expect(setShareOptIn({ ...box, sid, hostGeneration: 'g1', incarnation: 'i1', liveChat: true, reservation,
    historyConsent: HISTORY_CONSENT, captureConsent: { tool: 'codex', proof: captureBindingProof(agreed, terminal) } }).ok).toBe(true);
  expect(catalogue.captureBindingAllowed(sid, reservation.revision, agreed)).toBe(true);
  expect(await catalogue.captureInstalled(sid, reservation.revision, agreed)).toBe(open);
});

it.each(['first', 'older', 'live'])('sends nothing of the %s Codex page when the share is withdrawn during its reading', async page => {
  const { box, path, stream, send, sent, withdrawn, catalogue, revision, binding } = await shared('codex');
  if (page !== 'first') await stream.tick();
  const before = send.mock.calls.length;
  expect(before > 0).toBe(page !== 'first');
  const reading = host.reading = vi.fn(() => { expect(clearShareOptIn(sid, box).ok).toBe(true); host.reading = undefined; });
  if (page === 'live') appendFileSync(path, says('later'));
  if (page === 'older') stream.history({ v: 1, t: 'x-sx-history', ch: 2, s: 2, sid, producer: stream.producer,
    requestId: 'older', before: null });
  else await stream.tick();
  await vi.waitFor(() => expect(withdrawn).toHaveBeenCalledWith('access-refused'));
  expect(reading).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(before);
  expect(sent()).not.toMatch(/earlier|later/);
  expect(await catalogue.captureInstalled(sid, revision, binding)).toBe(false);
});
