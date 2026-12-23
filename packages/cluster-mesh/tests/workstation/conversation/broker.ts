/**
 * The whole workstation path, as `remote up` builds it: link client, native
 * effects, bridge, catalogue, share store, agreement, transcript. The broker is
 * an in-memory peer; the terminal host and the Claude folder are invented.
 */
import { createHash } from 'node:crypto';
import { afterEach, expect } from 'vitest';
import { trunkRecordJcsBytes } from '../../../src/trunk/wire.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { createConversationModule } from '../../../src/workstation/conversation/index.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { createCatalogueProjector } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { TrunkClient, type TrunkConnectionHandlers } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createRemoteUpNativeEffects } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-native-effects.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from '../fixtures/remote-agent-sandbox.js';
import { answer, fakeClaude, turnEnd, user } from './fixtures.js';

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

  open(handlers: TrunkConnectionHandlers) {
    this.#handlers = handlers;
    queueMicrotask(() => this.say({ t: 'hello', ch: 0, nonce: 'n'.repeat(43), meshId: FAKE_ENROLMENT.meshId,
      endpoint: FAKE_ENROLMENT.endpoint, tenantId: FAKE_ENROLMENT.tenantId, serverTime: Date.now(), protocolVersions: [1] }));
    return { send: (frame: Uint8Array) => this.#hear(frame), close: () => { this.closed = true; } };
  }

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
    if (record.t === 'auth') queueMicrotask(() => {
      this.say({ t: 'ready', ch: 0, linkGeneration: 1, serverTime: new Date().toISOString(), bindNonce: 'b'.repeat(22),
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

export async function shared(agreed: boolean, label = 'demo', readBootMs?: () => number, workstation?: string) {
  const claude = fakeClaude([user('u1', 'question'), answer('a1', 'answer'), turnEnd('e1')]);
  claude.setSession({ name: label });
  const sandbox = createRemoteAgentSandbox();
  cleanups.push(() => sandbox.dispose());
  const where = { configDir: sandbox.configDir, env: sandbox.env };
  if (workstation !== undefined) sandbox.env.SENTROPIC_WORKSTATION_NAME = workstation;
  const native = { id: 'demo', generation: 'g1', incarnation: 'i1', status: 'running' as const, socketPath: '/nowhere',
    pid: claude.pid, startedAt: 1, cols: 80, rows: 24, holderKind: 'none' as const, controllerEpoch: 0, latestSeq: 0,
    exit: null, stopSignal: null, controlled: false };
  const sid = nativeCatalogueSid('demo');
  const share = setShareOptIn({ ...where, sid, hostGeneration: 'g1', incarnation: 'i1', liveChat: true,
    ...(agreed ? { historyConsent: 'unmasked-history-v1' as const } : {}) });
  if (!share.ok) throw new Error(share.message);
  const presences: Fields[] = [];
  const catalogue = createCatalogueProjector({ root: sandbox.root, ...where, readPresences: () => presences as never,
    pollIntervalMs: 25, findConversation: pid => findClaudeSession(pid, claude),
    readNativeInventory: async () => ({ complete: true, sessions: [native] }) as never });
  const replay = {
    chunks: [] as { seq: number; data: string }[],
    gap: null as null | { fromSeq: number; toSeq: number },
    reads: 0, resizes: 0,
  };
  const effects = createRemoteUpNativeEffects({ root: sandbox.root, ...where, scope: sandbox.root, catalogue,
    bridge: {
      connectNativeClient: async () => ({ attachObserver: async () => ({ ...native, role: 'observer' }), state: async () => native,
        readOutput: async (_id: string, after: number) => {
          replay.reads++;
          const gap = replay.gap && replay.gap.toSeq > after ? replay.gap : null;
          return { ...native, state: { ...native }, chunks: replay.chunks.filter(c => c.seq > after), gap };
        }, resize: () => { replay.resizes++; }, close: () => undefined }) as never,
      conversation: createConversationModule({ env: claude.env, intervalMs: 5, findSession: pid => findClaudeSession(pid, claude) }),
    },
  } as never);
  const broker = new Broker();
  const contract = createStaticTrunkContractProvider();
  const client = new TrunkClient({ root: sandbox.root, env: sandbox.env, enrolment: { ...FAKE_ENROLMENT, nodeId: sandbox.nodeId },
    nodeKeyOptions: where, authorityStore: { ...where, readBootMs }, connector: { open: (_endpoint, handlers) => broker.open(handlers) },
    contract: { ...contract, encodeFrame(record) {
      const frame = contract.encodeFrame(record);
      broker.beforeSend?.(record);
      return frame;
    } }, catalogue, terminalConsumer: effects.terminalConsumer,
    clock: { now: Date.now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as never) } });
  cleanups.push(() => { client.stop('test'); effects.dispose(); });
  client.start();
  await until(() => client.getState() === 'ready');
  // As the site does: the list first, then the terminal of one of its rows.
  broker.say({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => broker.of('cat.snapshot.end').length > 0);
  broker.say({ t: 'term.open', ch: 2, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: share.entry.shareRevision });
  await until(() => broker.of('term.opened').length === 1);
  const watch = () => broker.say({ t: 'x-sx-watch', ch: 2, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  return { broker, claude, client, sid, where, watch, native, replay, presences, catalogue,
    root: sandbox.root, revision: share.entry.shareRevision };
}
