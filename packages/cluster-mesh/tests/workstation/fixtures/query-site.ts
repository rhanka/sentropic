import { createHash } from 'node:crypto';
import { expect, onTestFinished, vi } from 'vitest';
import { TrunkClient, type TrunkCatalogueSource, type TrunkConnectionHandlers, type TrunkTerminalConsumer } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import type { PhoneDesk } from '../../../src/workstation/local/h2a/runtime/remote-agent/phone.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './remote-agent-sandbox.js';
import { epoch, identity } from './rolling-link.js';

// The simulated proxy may acknowledge a close while the origin still has a link.
// Time can pass with no timer callbacks, including across a worker replacement.
export function querySite(options: {
  automatic?: { selected(): boolean; bootDeadline: number };
  box?: ReturnType<typeof createRemoteAgentSandbox>;
  enrolment?: Record<keyof typeof FAKE_ENROLMENT, string>;
  skew?: number;
  bootAt?: number;
  legacy?: boolean;
  clientVersion?: string;
  terminalConsumer?: TrunkTerminalConsumer;
  failFirstDial?: boolean;
  catalogue?: TrunkCatalogueSource;
  phone?: PhoneDesk;
} = {}) {
  const box = options.box ?? createRemoteAgentSandbox();
  const enrolment = options.enrolment ?? FAKE_ENROLMENT;
  onTestFinished(() => { vi.unstubAllEnvs(); box.dispose(); });
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  const contract = createStaticTrunkContractProvider();
  const timers = new Map<() => void, number>();
  let elapsed = 0;
  const server = () => epoch + elapsed;
  const now = () => server() + (options.skew ?? 0);
  const boot = () => (options.bootAt ?? 100_000) + elapsed;
  const store = { ...box, readBootMs: boot, now };
  const keyOptions = { configDir: box.configDir, env: box.env };
  const clock = {
    now, monotonicNow: () => elapsed,
    setTimeout(fn: () => void, ms: number) { timers.set(fn, elapsed + ms); return fn; },
    clearTimeout(fn: unknown) { timers.delete(fn as () => void); },
  };
  function advance(ms: number, run = true) {
    elapsed += ms;
    if (!run) return;
    for (const [fn, at] of [...timers].sort((a, b) => a[1] - b[1])) {
      if (at <= elapsed && timers.delete(fn)) fn();
    }
  }
  function socket(peer: TrunkConnectionHandlers, generation: number) {
    let s = 0;
    const nonce = Buffer.alloc(32, generation).toString('base64url');
    const sent: Record<string, unknown>[] = [];
    const close = vi.fn();
    const send = (frame: Uint8Array) => {
      sent.push(JSON.parse(Buffer.from(frame.subarray(4)).toString('utf8')));
    };
    function receive(t: string, fields = {}) {
      const record = { v: 1, t, ch: 0, s: ++s, ...fields };
      peer.onMessage(contract.encodeFrame(record));
      return record;
    }
    const hello = (fields = {}) => receive('hello', {
      ...enrolment, nonce, serverTime: server(), protocolVersions: [1, 2], linkQuery: 1, ...fields,
    });
    const answer = (state: string, fields = {}) => receive('link.state', { nonce, state, ...fields });
    function admit(active = true, hardMs = 120_000, legacy = options.legacy, authorityMs = 5800) {
      hello(legacy ? { linkQuery: undefined } : {});
      if (!legacy) answer('clear');
      ready(active, hardMs, authorityMs, legacy);
    }
    function ready(active: boolean, hardMs: number, authorityMs: number, legacy = options.legacy) {
      receive('ready', { ...identity, linkGeneration: generation, syncGeneration: 1, stateSync: 'full',
        bindNonce: 'a'.repeat(22), serverTime: new Date(server()).toISOString(),
        hardExpiresAt: new Date(epoch + hardMs).toISOString(), authorityExpiresAtMs: server() + authorityMs });
      const sync = { syncGeneration: 1, stateRevision: 1 };
      const begin = receive('state.begin', { ...sync, partCount: 0, grantCount: 0, revocationCount: 0 });
      const imageSha256 = createHash('sha256').update(contract.canonicalStateRecordBytes(begin)).digest('hex');
      receive('state.end', { ...sync, partCount: 0, imageSha256 });
      expect(sent.map(r => [r.t, r.s])).toEqual(legacy
        ? [['auth', 1], ['state.applied', 2]] : [['link.query', 1], ['auth', 2], ['state.applied', 3]]);
      if (active) receive('state.active', { ...sync, imageSha256 });
    }
    return { peer, sent, nonce, send, close, receive, hello, answer, admit, ready };
  }
  const sockets: ReturnType<typeof socket>[] = [];
  let fail = options.failFirstDial;
  const connector = { open(_endpoint: string, peer: TrunkConnectionHandlers) {
    if (fail) {
      fail = false;
      throw new Error('temporary dial failure');
    }
    const connection = socket(peer, sockets.length + 1);
    sockets.push(connection);
    return connection;
  } };
  function start() {
    timers.clear();
    const client = new TrunkClient({
      ...box, clock, connector, contract, random: () => 0.5, nodeKeyOptions: keyOptions, clientVersion: options.clientVersion,
      automatic: options.automatic, phone: options.phone,
      authorityStore: store, enrolment: { ...enrolment, nodeId: box.nodeId },
      terminalConsumer: options.terminalConsumer, runnerAuthority: () => ({ allowed: true }),
      catalogue: options.catalogue ?? createEmptyCatalogueSource(), qualifiedClockSources: { bootTimeMs: boot, utcMs: now, utcErrorBoundMs: () => 10 },
    });
    expect(client.start().ok).toBe(true);
    return client;
  }
  const client = start();
  return { client, sockets, advance, store, keyOptions, box, start, contract, connector, clock };
}
