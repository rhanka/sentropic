// The workstation side of the link as cluster-mesh runs it: its trunk client, terminal bridge and
// input module, over a native terminal host that a test can slow down or make fail. Frames travel one
// by one, so what two sides say at the same moment crosses on the way, as it does on a network.
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  createStaticTrunkContractProvider, createTerminalBridge, createTerminalInput, generateNodeKey, TrunkClient,
} from '#cluster-mesh/workstation';
import type { BrokerAudit } from '../../../src/audit/broker.ts';
import type { RemoteBroker } from '../../../src/broker/broker.ts';
import { FrameDecoder } from '../../../src/server/jcs-wire.ts';
import { createTrunkAdapter } from '../../../src/server/trunk-v1.ts';
import type { UpgradeSocket } from '../../../src/server/trunk-v1.ts';
import { approvedKey } from '../approved-key.ts';
import { attachment, terminal } from './scenario.ts';
import type { Clock } from './scenario.ts';

type Wire = Record<string, unknown> & { t: string; ch: number };
interface Lease { readonly id: string; readonly generation: string; readonly incarnation: string; readonly epoch: number }

/** One native terminal: a single controller, and an epoch that fences every write of the ones before. */
export class NativeTerminal {
  readonly written: { epoch: number; data: string }[] = [];
  /** Runs before the host treats a request; a test makes it wait or throw. */
  before: (operation: 'acquire' | 'release' | 'write' | 'resize' | 'close') => void | Promise<void> = () => {};
  recentHuman = false;
  epoch = 0;
  holder: number | null = null;
  /** A person types at the workstation: the terminal is theirs until they stop. */
  human = false;

  humanTakes() {
    this.holder = null;
    this.human = true;
    this.epoch++;
  }

  state = () => ({
    id: 'native-1', generation: terminal.generation, incarnation: terminal.incarnation, pid: 1, startedAt: 1,
    status: 'running', cols: 80, rows: 24, latestSeq: 0, exit: null, stopSignal: null,
    controlled: this.holder !== null || this.human,
    holderKind: this.holder !== null ? 'remote' : this.human ? 'human' : 'none', controllerEpoch: this.epoch,
  });

  observer = async () => ({
    attachObserver: async () => ({ ...this.state(), role: 'observer' }),
    state: async () => this.state(),
    readOutput: async () => ({ ...this.state(), chunks: [], gap: null }),
    close() {},
  });

  controller = async () => {
    let mine: number | null = null;
    const end = () => { if (mine !== null && this.holder === mine) this.holder = null; mine = null; };
    return {
      acquire: async (id: string, controllerId: string) => {
        await this.before('acquire');
        const refused = this.recentHuman || this.human ? 'recent-human' : this.holder === null ? null : 'held-by-remote';
        if (refused) return { granted: false, reason: refused, controllerEpoch: this.epoch };
        this.holder = mine = ++this.epoch;
        const { generation, incarnation } = terminal;
        return { granted: true, lease: { role: 'controller', id, generation, incarnation, controllerId, epoch: mine } };
      },
      write: async (lease: Lease, data: string) => {
        await this.before('write');
        if (this.holder !== lease.epoch) throw new Error('write without the lease');
        this.written.push({ epoch: lease.epoch, data });
      },
      resize: async () => { await this.before('resize'); },
      release: async () => { await this.before('release'); end(); },
      state: async () => this.state(),
      stopIfIncarnation: async () => this.state(),
      // The host learns later that the connection is gone.
      close: () => { const wait = this.before('close'); if (wait) void wait.then(end); else end(); },
    };
  };
}

export function meshWorkstation(broker: RemoteBroker, clock: Clock, native = new NativeTerminal()) {
  // The client refuses to keep its state under the temporary directory of the host.
  const base = mkdtempSync(join(process.cwd(), '.workstation-'));
  const [root, configDir] = [join(base, 'root'), join(base, 'config')];
  for (const directory of [root, configDir]) mkdirSync(directory, { mode: 0o700 });
  const env = { HOME: base, XDG_CONFIG_HOME: configDir, XDG_RUNTIME_DIR: base, H2A_REMOTE_CONTROL: '1' };
  const key = generateNodeKey({ configDir, env });
  assert.equal(key.state, 'present');
  const nodeId: string = key.nodeId;
  const endpoint = 'wss://remote.example.test/trunk/v1';
  const timers = {
    now: clock.now,
    setTimeout: (run: () => void, ms: number) => clock.schedule(ms, run),
    clearTimeout: (cancel: unknown) => { (cancel as (() => void) | null)?.(); },
  };
  const deadline = clock.now() + 24 * 60 * 60_000;
  const adapter = createTrunkAdapter({
    meshId: attachment.meshId, tenantId: attachment.tenantId, userId: attachment.userId, endpoint,
    lookup: approvedKey({ nodeId, enrollmentRef: attachment.enrolmentRef, publicKey: createPublicKey(key.publicKeyPem) }),
    publicKey: createPublicKey(key.publicKeyPem), v1ExpiresAtMs: deadline, clock,
    audit: { record() {}, flush: () => Promise.resolve() } as unknown as BrokerAudit,
    barrierComplete: () => true,
    authority: () => ({ brokerGeneration: 1, bootId: 'boot', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: deadline }),
  });
  adapter.install({ onAdmitted: (scope, socket, mayOperate) => broker.connectTrunk(scope, socket, mayOperate) }, '/trunk/v1');

  /** What each side has said on the link, in order, and why the link ended. */
  const site: Wire[] = [];
  const client: Wire[] = [];
  const ends: string[] = [];
  let shared = true;
  const share = {
    withShareAllowed: (_sid: string, enqueue: () => void) => {
      if (!shared) return { allowed: false, reason: 'excluded' };
      enqueue();
      return { allowed: true };
    },
  };
  const clocked = { now: clock.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout };
  const input = createTerminalInput({
    root, env, scope: 'local', clock: clocked, isKilled: () => false, runnerAuthority: () => ({ allowed: true }),
    connectControlPort: native.controller, ...share,
  });
  const bridge = createTerminalBridge({
    clock: clocked, connectNativeClient: native.observer, input,
    catalogue: { ...share, onUnavailable: () => () => {}, resolveOpen: async (sid: string) => ({
      ok: true, sid, nativeId: 'native-1', socketPath: join(base, 'native.sock'), pid: 1, startedAt: 1,
      generation: terminal.generation, incarnation: terminal.incarnation,
    }) },
  });
  const rows = () => [{
    sessionId: terminal.sid, state: 'running', workStatus: 'working', hostKind: 'native', operable: shared,
    ...(shared ? {} : { excluded: true }), generation: terminal.generation, incarnation: terminal.incarnation,
  }];
  let emit = (_projection: unknown) => {};
  let current: UpgradeSocket | undefined;
  let closed = 'closed';
  const trunk = new TrunkClient({
    root, configDir, env, clock: timers, random: () => 0.5, contract: createStaticTrunkContractProvider(),
    enrolment: { meshId: attachment.meshId, tenantId: attachment.tenantId, endpoint, enrolmentRef: attachment.enrolmentRef, nodeId },
    nodeKeyOptions: { configDir, env },
    authorityStore: { configDir, env, readBootMs: () => clock.now() },
    terminalConsumer: bridge,
    catalogue: {
      startWatch(listener: typeof emit) { emit = listener; emit({ rows: rows(), truncatedRows: 0 }); },
      stopWatch() { emit = () => {}; }, applyRevokedInstances() {}, setInstanceStatus() {},
    },
    connector: { open(_endpoint: string, handlers: { onMessage(frame: Uint8Array): void; onClose(reason?: string): void }) {
      let receive = (_frame: Uint8Array) => {};
      let lost = () => {};
      let open = true;
      // One frame per turn and per direction, in order.
      const line = (deliver: (frame: Uint8Array) => void, seen: Wire[]) => {
        const decoder = new FrameDecoder();
        return (frame: Uint8Array) => {
          seen.push(...decoder.push(frame) as Wire[]);
          setImmediate(() => { if (open) deliver(frame); });
          return true;
        };
      };
      const peer: UpgradeSocket = {
        write: line((frame) => handlers.onMessage(frame), site), flush: () => Promise.resolve(),
        close: () => { if (open) { open = false; ends.push('site'); handlers.onClose(closed); lost(); } },
        onMessage: (listener) => { receive = listener; }, onClose: (listener) => { lost = listener; },
      };
      current = peer;
      const accepted = adapter.dial(new Request('https://remote.example.test/trunk/v1', { headers: {
        connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      } }), peer);
      assert.ok(accepted);
      const send = line((frame) => receive(frame), client);
      return { send, close(reason?: string) { if (open) { open = false; ends.push(reason ?? ''); lost(); } } };
    } },
  });
  return {
    nodeId, native, site, client, ends, bridge, input,
    start: () => trunk.start(),
    /** The site ends the link: `ws-close-1000` when its close frame arrives, `closed` when it is lost. */
    cut(reason = 'closed') { closed = reason; current?.close(); },
    /** `h2a remote off` for this terminal, typed at the workstation. */
    exclude() { shared = false; bridge.revokeLocal(terminal.sid); emit({ rows: rows(), truncatedRows: 0 }); },
    /** What travelled on the terminal channels: who, the record, its channel and what it says. */
    dispose() { trunk.stop('test'); bridge.dispose(); rmSync(base, { recursive: true, force: true }); },
  };
}
