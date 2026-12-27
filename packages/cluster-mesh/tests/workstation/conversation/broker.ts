/**
 * The whole workstation path, as `remote up` builds it: link client, native
 * effects, bridge, catalogue, share store, agreement, transcript. The broker is
 * an in-memory peer; the terminal host and the Claude folder are invented.
 */
import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { createHash } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { afterEach, expect, vi } from 'vitest';
import { trunkRecordJcsBytes } from '../../../src/trunk/wire.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { drainHandoffs } from '../../../src/workstation/conversation/handoff.js';
import { createConversationModule } from '../../../src/workstation/conversation/index.js';
import { stillSelected } from '../../../src/workstation/local/h2a/runtime/remote-agent/auto-pairing.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { createCatalogueProjector, type RemoteNativeInventoryReader } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { claudeProof } from '../../../src/workstation/local/h2a/runtime/remote-agent/resume-shares.js';
import { acquireRunnerLock } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { readShareOptIn, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import type { TerminalControlPort } from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import { TrunkClient, type TrunkClientOptions, type TrunkConnectionHandlers } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createRemoteUpNativeEffects } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-native-effects.js';
import { createRemoteUpRunner } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { armRemote } from '../../../src/workstation/local/remote-setting.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from '../fixtures/remote-agent-sandbox.js';
import { aiTitle, answer, fakeClaude, turnEnd, user } from './fixtures.js';

type Fields = Record<string, any>;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean(); });

export async function until(ready: () => boolean): Promise<void> {
  for (let left = 300; left > 0 && !ready(); left -= 1) await new Promise(resolve => setTimeout(resolve, 5));
  expect(ready()).toBe(true);
}

/** What the site's broker says and hears, frame by frame. */
export class Broker {
  closed = false;
  beforeSend?: (record: Fields) => void;
  readonly heard: { readonly record: Fields; readonly body: Uint8Array }[] = [];
  #handlers!: TrunkConnectionHandlers;
  #s = 0;
  #generation = 0;
  #nonce = '';

  constructor(readonly offerQuery = false) {}

  open(handlers: TrunkConnectionHandlers) {
    this.#s = 0;
    this.closed = false;
    this.#nonce = Buffer.alloc(32, ++this.#generation).toString('base64url');
    this.#handlers = handlers;
    queueMicrotask(() => this.say({ t: 'hello', ch: 0, nonce: this.#nonce, meshId: FAKE_ENROLMENT.meshId,
      endpoint: FAKE_ENROLMENT.endpoint, tenantId: FAKE_ENROLMENT.tenantId, serverTime: Date.now(),
      ...(this.offerQuery ? { protocolVersions: [1, 2], linkQuery: 1 } : { protocolVersions: [1] }) }));
    return { send: (frame: Uint8Array) => this.#hear(frame), close: () => { this.closed = true; } };
  }

  cut() { this.#handlers.onClose('ws-close-1000'); }
  clear() { this.say({ t: 'link.state', ch: 0, state: 'clear', nonce: this.#nonce }); }

  say(record: Fields): Uint8Array {
    const body = Buffer.from(trunkRecordJcsBytes({ ...record, v: 1, s: ++this.#s } as never));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    this.#handlers.onMessage(Buffer.concat([head, body]));
    return body;
  }

  #hear(frame: Uint8Array): void {
    const body = Buffer.from(frame).subarray(4);
    const record = JSON.parse(body.toString('utf8')) as Fields;
    this.heard.push({ record, body });
    if (record.t === 'link.query' && this.#generation === 1) queueMicrotask(() => this.clear());
    if (record.t === 'auth') queueMicrotask(() => {
      this.say({ t: 'ready', ch: 0, linkGeneration: this.#generation, serverTime: new Date().toISOString(), bindNonce: 'b'.repeat(22),
        syncGeneration: 1, stateSync: 'full', brokerGeneration: '1', bootId: 'boot-1', stateGeneration: '1', trunkId: 'trunk-1',
        authorityExpiresAtMs: Date.now() + 5_800, hardExpiresAt: new Date(Date.now() + 120_000).toISOString() });
      const begin = this.say({ t: 'state.begin', ch: 0, syncGeneration: 1, stateRevision: 0, revocationCount: 0, grantCount: 0, partCount: 0 });
      const image = { syncGeneration: 1, stateRevision: 0, imageSha256: createHash('sha256').update(begin).digest('hex') };
      this.say({ t: 'state.end', ch: 0, partCount: 0, ...image });
      this.say({ t: 'state.active', ch: 0, ...image });
    });
  }

  of(type: string): Fields[] {
    return this.heard.filter(({ record }) => record.t === type).map(({ record }) => record);
  }
}

export async function shared(agreed: boolean | 'terminal',
  initial: string | { name: string; status: string; pinnedAnonymous?: boolean } = 'demo',
  readBootMs?: () => number, workstation?: string,
  withRunner: boolean | TerminalControlPort = false, returned?: 'same' | 'moved' | 'renamed') {
  const port = typeof withRunner === 'object' ? withRunner : undefined;
  const session = typeof initial === 'string' ? { name: initial, pinnedAnonymous: false } : initial;
  const claude = fakeClaude([aiTitle(session.name), user('u1', 'question'), answer('a1', 'answer'), turnEnd('e1')]);
  claude.setSession(session);
  const sandbox = createRemoteAgentSandbox();
  // The pong anchor resolves the process runtime directory, unlike the keyring.
  vi.stubEnv('XDG_RUNTIME_DIR', sandbox.env.XDG_RUNTIME_DIR);
  cleanups.push(() => vi.unstubAllEnvs());
  cleanups.push(() => sandbox.dispose());
  // This folder can have the inode of the one just removed. Let the last sender of the test before it end.
  await until(() => drainHandoffs(sandbox.root, 'check'));
  const where = { configDir: sandbox.configDir, env: sandbox.env };
  if (workstation !== undefined) sandbox.env.SENTROPIC_WORKSTATION_NAME = workstation;
  const native = { id: 'demo', generation: 'g1', incarnation: 'i1', status: 'running' as const, socketPath: '/nowhere',
    pid: claude.pid, startedAt: 1, cols: 80, rows: 24, holderKind: 'none' as const, controllerEpoch: 0, latestSeq: 0,
    exit: null, stopSignal: null, controlled: false };
  const sid = nativeCatalogueSid('demo');
  const presences: Fields[] = [];
  const readNativeInventory = vi.fn<RemoteNativeInventoryReader>(async () => ({ complete: true, sessions: [native] }));
  const catalogueNow = vi.fn(() => Date.now());
  const share = (more = {}) => {
    const result = setShareOptIn({ ...where, sid, hostGeneration: 'g1', incarnation: 'i1', liveChat: agreed !== 'terminal',
      ...(agreed === true ? { historyConsent: HISTORY_CONSENT } : {}), ...more });
    if (!result.ok) throw new Error(result.message);
    return result.entry.shareRevision;
  };
  // An automatic worker finds the grant of an earlier run, in the same terminal or a former one.
  const armed = returned && armRemote(sandbox.env, () => ({ root: sandbox.root, configDir: sandbox.configDir,
    clusterId: 'demo', pairing: '0'.repeat(64) }));
  const selected = () => !!armed && stillSelected(armed, sandbox.env);
  let proof: string | undefined;
  if (returned || session.pinnedAnonymous) {
    chmodSync(claude.path, 0o600); // Claude writes a private file
    proof = await claudeProof(native, claude.env, pid => findClaudeSession(pid, claude));
    expect(proof).toBeDefined();
  }
  if (returned) {
    share({ claudeProof: proof, ...(returned === 'renamed' && { sid: nativeCatalogueSid('old') }),
      ...(returned === 'moved' && { incarnation: 'i0' }) });
  }
  const cliPresence = { sessionId: 'main', host: 'claude', state: 'running',
    launchContext: { nativePty: { session: native.id } } };
  const findConversation = vi.fn((pid: number, prior?: Parameters<typeof findClaudeSession>[2]) =>
    findClaudeSession(pid, claude, prior));
  const findSession = vi.fn((pid: number) => findClaudeSession(pid, claude));
  const onClose = vi.fn();
  const catalogue = createCatalogueProjector({ root: sandbox.root, ...where,
    readPresences: () => (presences.length ? presences.map(item => ({ host: 'claude', ...item })) :
      session.pinnedAnonymous ? [] : [cliPresence]) as never,
    clock: { now: catalogueNow, setTimeout, clearTimeout: timer => clearTimeout(timer as NodeJS.Timeout) },
    pollIntervalMs: 25, findConversation, readNativeInventory,
    ...(returned && { automatic: { selected, withheld() {} } }) });
  const replay = {
    chunks: [] as { seq: number; data: string }[],
    gap: null as null | { fromSeq: number; toSeq: number },
    reads: 0, resizes: 0,
  };
  const effects = createRemoteUpNativeEffects({ root: sandbox.root, ...where, scope: sandbox.root, catalogue,
    ...(port ? { input: { connectControlPort: async () => port }, readBootMs,
      readRunnerAuthority: () => runner?.client?.getRunnerAuthority() } : {}),
    bridge: {
      connectNativeClient: async () => ({ attachObserver: async () => ({ ...native, role: 'observer' }), state: async () => native,
        readOutput: async (_id: string, after: number) => {
          replay.reads++;
          const gap = replay.gap && replay.gap.toSeq > after ? replay.gap : null;
          return { ...native, state: { ...native }, chunks: replay.chunks.filter(c => c.seq > after), gap };
        }, resize: () => { replay.resizes++; }, close: () => undefined }) as never,
      conversation: createConversationModule({ env: claude.env, intervalMs: 5, readBootMs: readBootMs ?? (() => 100_000),
        findSession, onClose }),
    },
  } as never);
  const broker = new Broker(!!withRunner);
  const contract = createStaticTrunkContractProvider();
  const onAudit = vi.fn<NonNullable<TrunkClientOptions['onAudit']>>();
  const options: TrunkClientOptions = { root: sandbox.root, env: sandbox.env, onAudit, enrolment: { ...FAKE_ENROLMENT, nodeId: sandbox.nodeId },
    nodeKeyOptions: where, authorityStore: { ...where, readBootMs }, connector: { open: (_endpoint, handlers) => broker.open(handlers) },
    contract: { ...contract, encodeFrame(record) {
      const frame = contract.encodeFrame(record);
      broker.beforeSend?.(record);
      return frame;
    } }, catalogue, terminalConsumer: effects.terminalConsumer,
    clock: { now: Date.now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as never) } };
  const slot = returned && acquireRunnerLock(where);
  if (slot && !slot.ok) throw new Error(slot.message);
  const runner = withRunner ? createRemoteUpRunner({ ...options, ...where, terminalBridge: effects.bridge,
    ...(slot && { worker: { slot: slot.handle, publish: () => true } }),
    automatic: slot ? { selected, verify: () => true, onDefinitiveStop() {}, bootDeadline: Infinity } : undefined,
    ...(port && readBootMs ? { readBootMs, runnerAuthority: effects.runnerAuthority,
      qualifiedClockSources: { bootTimeMs: readBootMs, utcMs: Date.now, utcErrorBoundMs: () => 10 } }
      : { clockSampler: { sample: async () => ({ ok: false as const, reason: 'clock-unqualified' as const }) } }) }) : undefined;
  const started = runner?.start();
  if (started) expect(started.ok, started.message ?? started.reason).toBe(true);
  const client = runner?.client ?? new TrunkClient(options);
  cleanups.push(() => { (runner ?? client).stop('test'); effects.dispose(); });
  if (!runner) client.start();
  // A fresh runner intentionally forgets every earlier opt-in.
  const given = returned ? undefined : share({ claudeProof: proof });
  const revision = () => given ?? readShareOptIn({ ...where, sid })!.shareRevision;
  const attach = async () => {
    await until(() => client.getState() === 'ready');
    const lists = broker.of('cat.snapshot.end').length;
    const opens = broker.of('term.opened').length;
    broker.say({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
    broker.say({ t: 'watch.start', ch: 1 });
    await until(() => broker.of('cat.snapshot.end').length > lists);
    broker.say({ t: 'term.open', ch: 2, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: revision() });
    await until(() => broker.of('term.opened').length > opens);
  };
  await attach();
  const watch = (producer: string | null = null, afterCliSeq = 0) => broker.say({ t: 'x-sx-watch', ch: 2, sid, producer, afterCliSeq,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  return { broker, claude, client, sid, where, watch, native, replay, presences, catalogue, catalogueNow, readNativeInventory, runner, attach, bridge: effects.bridge,
    root: sandbox.root, revision: revision(), contract: options.contract!, onAudit, findConversation, findSession, onClose };
}
