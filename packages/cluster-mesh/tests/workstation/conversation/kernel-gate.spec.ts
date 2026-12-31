// SPDX-License-Identifier: Apache-2.0

import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Discovery } from '../../../src/workstation/conversation/adapters/codex/process.js';
import { rolloutSource, type Projector } from '../../../src/workstation/conversation/adapters/codex/source.js';
import type { Adapter, Binding, Source } from '../../../src/workstation/conversation/adapters/contract.js';
import type { processAt } from '../../../src/workstation/conversation/adapters/vibe/proc-tree.js';
import { discover } from '../../../src/workstation/conversation/adapters/vibe/process.js';
import { createRegistry, probeRoot, readRoot } from '../../../src/workstation/conversation/adapters/registry.js';
import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { identifyFile } from '../../../src/workstation/conversation/transcript-file.js';
import { createCatalogueProjector } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { captureBindingProof, captureShareBinding, captureShareIdentity } from '../../../src/workstation/local/h2a/runtime/remote-agent/launch-share.js';
import { runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { writePortfolioRecord } from '../../../src/workstation/portfolio/store.js';
import { clearShareOptIn, readShareOptIn, reserveShareRevision, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { fixture, message, nativeId } from './vibe-capture-fixture.js';

type Entry = NonNullable<Awaited<ReturnType<typeof processAt>>>;
const host = vi.hoisted(() => ({
  codex: undefined as (() => Promise<Discovery>) | undefined,
  vibe: undefined as Adapter | undefined,
  muse: undefined as Adapter | undefined,
  reading: undefined as (() => void) | undefined,
  tree: undefined as { exe: string; tui: Entry; server: Entry } | undefined,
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
vi.mock('../../../src/workstation/conversation/adapters/muse/native.js', () => ({
  adapter: { cli: 'muse', probe: (...args: Parameters<Adapter['probe']>) => host.muse!.probe(...args),
    open: (...args: Parameters<Adapter['open']>) => host.muse!.open(...args) },
}));
vi.mock('../../../src/workstation/conversation/adapters/agy/native.js', () => { throw new Error('This reader is missing'); });
vi.mock('../../../src/workstation/conversation/adapters/vibe/proc-tree.js', async importOriginal => ({
  ...await importOriginal<object>(),
  foregroundVibe: async () => ({ process: host.tree!.tui, exe: host.tree!.exe }),
  children: async () => [host.tree!.server.pid], processAt: async () => host.tree!.server,
}));

const sid = nativeCatalogueSid('fixture-terminal');
const place = { sid, generation: 'g1', incarnation: 'i1' };
const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
const says = (text: string) => row('event_msg', { type: 'agent_message', message: text });

async function shared(tool: 'codex' | 'vibe', summaries = false) {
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
  if (summaries) catalogue.startWatch(() => {}, () => true, async () => true);
  else catalogue.startWatch(() => {});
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

it('requires Codex conversation proof for access and ignores a saved conductor role', async () => {
  const { box, catalogue } = await shared('codex', true);
  const portfolioId = '01JGAAAAAAAAAAAAAAAAAAAAAA';
  writePortfolioRecord({ version: 1, revision: 0, namesAllowedAt: '2026-01-01T00:00:00.000Z',
    portfolios: [{ id: portfolioId, name: 'Tools', order: 0 }],
    workspaces: [{ id: '01JGBBBBBBBBBBBBBBBBBBBBBB', portfolioId, label: 'garden', order: 0, active: true,
      folder: realpathSync(process.cwd()), seats: [{ role: 'CONDUCTOR', conversationId: nativeId }] }] }, box);
  const shown = () => catalogue.getProjection()?.rows[0];
  await expect.poll(shown).toMatchObject({ workspaceLabel: 'garden', canSend: true, canRead: true });
  expect(shown()).not.toHaveProperty('role');
  host.codex = async () => ({ state: 'absent' });
  await expect.poll(() => shown()?.canRead).toBe(false);
  expect(shown()).toMatchObject({ workspaceLabel: 'garden', canSend: false });
  expect(shown()).not.toHaveProperty('role');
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

describe('a private Vibe server', () => {
  async function terminal(options: { args?: string[]; locks?: string[]; pipes?: string[] } = {}) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibe-server-')));
    onTestFinished(() => { vi.unstubAllEnvs(); host.tree = undefined; rmSync(base, { recursive: true, force: true }); });
    const file = (path: string, text = '', mode = 0o600) => {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      writeFileSync(join(base, path), text, { mode });
      return join(base, path);
    };
    const link = (path: string, target: string) => {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      symlinkSync(target, join(base, path));
    };
    const python = file('install/bin/python', '', 0o700);
    const entry = file('install/bin/vibe-app-server', '', 0o700);
    file('install/bin/vibe', '', 0o700);
    vi.stubEnv('PATH', join(base, 'install/bin'));
    const sites = 'install/lib/python/site-packages';
    file(`${sites}/mistral_vibe-3.2.7.dist-info/METADATA`, 'Metadata-Version: 2.4\nName: mistral-vibe\nVersion: 3.2.7\n');
    file('tui/cmdline', 'vibe\0');
    link('tui/cwd', base);
    for (const [fd, target] of ['/dev/pts/5', '/dev/pts/5', ...options.pipes ?? ['pipe:[1]', 'pipe:[2]']].entries()) link(`tui/fd/${fd}`, target);
    link('server/exe', python);
    file('server/cmdline', ['python', entry, ...options.args ?? []].join('\0') + '\0');
    link('server/fd/0', 'pipe:[1]');
    link('server/fd/1', 'pipe:[2]');
    for (const [index, id] of (options.locks ?? [nativeId]).entries()) {
      const lock = file(`store/active/${id}.lock`);
      link(`server/fd/${5 + index}`, lock);
      file(`server/fdinfo/${5 + index}`, `flags:\t02\nlock:\t1: FLOCK  ADVISORY  WRITE 4300 00:1:${statSync(lock).ino} 0 EOF\n`);
      mkdirSync(join(base, 'store/unified', id), { recursive: true, mode: 0o700 });
    }
    const common = { group: '1', tty: '1', foreground: '1' };
    host.tree = { exe: join(base, sites, 'vibe/_bin/vibe-rs'),
      tui: { ...common, pid: 4200, parent: 1, start: '15', path: join(base, 'tui') },
      server: { ...common, pid: 4300, parent: 4200, start: '16', path: join(base, 'server') } };
    return discover({ sid, identity: 'fixture', pid: 4200, start: '15', uid: process.getuid!() }, new AbortController().signal);
  }

  it('names the one conversation it holds, and stays closed when it is shared', async () => {
    expect(await terminal()).toMatchObject({ pid: 4200, nativeId, version: '3.2.7' });
    expect(await terminal({ args: ['--multiplex'] })).toBe('absent');
    expect(await terminal({ pipes: ['pipe:[3]', 'pipe:[4]'] })).toBe('absent');
    expect(await terminal({ locks: [nativeId, nativeId.replace(/1$/, '2')] })).toBe('ambiguous');
  });
});

it('finds Muse in its live process without a launcher, and keeps a terminal when a reader is missing', async () => {
  const root = { sid, identity: 'fixture', pid: 4200, start: '15', uid: 1000 };
  const binding: Binding = { root, cli: 'muse', pid: 4201, start: '16', cwd: '/fixture', nativeId, sourceKey: 'log', version: '1.5.5-R11585.1' };
  const source = {} as Source;
  const probe = vi.fn<Adapter['probe']>(async () => ({ state: 'bound', binding }));
  host.muse = { cli: 'muse', probe, open: async () => source };
  const { signal } = new AbortController();
  const muse = (await createRegistry()('muse'))!;
  expect(await muse.probe(root, null, signal)).toEqual({ state: 'bound', binding });
  expect(await muse.probe(root, binding, signal)).toEqual({ state: 'bound', binding });
  expect(await muse.open(binding, signal)).toBe(source);
  probe.mockResolvedValue({ state: 'bound', binding, alone: true });
  expect(await probeRoot(muse, root, null, signal, async () => root)).toEqual({ state: 'bound', binding, alone: true });
  probe.mockResolvedValue({ state: 'ambiguous' });
  expect(await muse.probe(root, null, signal)).toEqual({ state: 'ambiguous' });
  probe.mockResolvedValue({ state: 'absent' });
  expect(await muse.probe(root, null, signal)).toEqual({ state: 'absent' });
  expect(await (await createRegistry()('agy'))!.probe(root, null, signal)).toEqual({ state: 'unsupported' });
});

it('reads the pages of another tool with its own two functions', async () => {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'projector-'))), 'log.jsonl');
  onTestFinished(() => rmSync(dirname(path), { recursive: true, force: true }));
  writeFileSync(path, 'one\ntwo\n');
  const binding: Binding = { root: { sid, identity: 'fixture', pid: 4200, start: '15', uid: 1000 }, cli: 'muse', pid: 4201,
    start: '16', cwd: '/fixture', nativeId, sourceKey: 'log', version: '1.5.5-R11585.1' };
  const project = vi.fn<Projector['project']>(lines => ({ state: 'idle', partial: false,
    items: lines.map(({ start, text }) => ({ kind: 'text', key: String(start), turn: 'turn', text: text.trim() })) }));
  const source = rolloutSource(binding, new AbortController(), async use => {
    const handle = await open(path);
    try { return await use(handle, (await handle.stat()).size); } finally { await handle.close(); }
  }, () => 0, { project, readMarker: () => undefined });
  expect((await source.snapshot()).items).toMatchObject([{ text: 'one' }, { text: 'two' }]);
  expect(project).toHaveBeenCalledWith(expect.anything(), { state: 'unknown' }, 'log', nativeId);
  await source.close();
});
