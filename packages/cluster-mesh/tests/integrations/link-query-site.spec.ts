import { createPublicKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { InMemoryControlStateStore } from '../../../remote/src/server/control-state-store.ts';
import { createTrunkAdapter } from '../../../remote/src/server/trunk-v1.ts';
import { loadNodeKey } from '../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';
import { TrunkClient } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createWebSocketTrunkConnector } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-websocket.js';
import { createEmptyCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from '../workstation/fixtures/remote-agent-sandbox.js';
import { epoch } from '../workstation/fixtures/rolling-link.js';

// Remote normally imports the published trunk codec. Exercise the source under test.
vi.mock('#cluster-mesh/trunk', () => import('../../src/trunk/index.js'));

// The real workstation wait path (trunk-client.ts) against the real site adapter
// (packages/remote trunk-v1.ts), on one shared clock, after a link cut.
function pair(linkQuery: boolean) {
  const box = createRemoteAgentSandbox();
  onTestFinished(() => box.dispose());
  const key = loadNodeKey(box);
  if (key.state !== 'present') throw new Error(key.state);
  const publicKey = createPublicKey(key.publicKeyPem);
  let elapsed = 0;
  const now = () => epoch + elapsed;
  const boot = () => 100_000 + elapsed;
  const timers = new Map<() => void, number>();
  const clock = {
    now, setTimeout(fn: () => void, ms: number) { timers.set(fn, elapsed + ms); return fn; },
    clearTimeout(fn: unknown) { timers.delete(fn as () => void); },
    schedule(ms: number, fn: () => void) { clock.setTimeout(fn, ms); return () => timers.delete(fn); },
  };
  const controlState = new InMemoryControlStateStore({ now });
  const audit = vi.fn();
  const authority = () => ({ brokerGeneration: 1, stateGeneration: 1, bootId: 'b', trunkId: '', authorityExpiresAtMs: now() + 5800 });
  const site = createTrunkAdapter({
    ...FAKE_ENROLMENT, userId: 'owner', publicKey, clock, controlState, authority, linkQuery,
    lookup: () => ({ publicKey, operate: true, expiresAt: epoch + 120_000 }),
    v1ExpiresAtMs: epoch + 120_000, audit: { record: audit } as never,
  });
  site.install({ onAdmitted: () => ({ receive() {}, disconnect() {} }) }, '/trunk/v1');
  const wire: (() => void)[] = [];
  /** The type of each record the workstation sent, socket by socket. */
  const sent: string[][] = [];
  const sockets: { reachable: boolean; abort(): void; siteLoses(): void }[] = [];
  const connector = createWebSocketTrunkConnector({ createSocket() {
    const events = new EventEmitter();
    const records: string[] = [];
    sent.push(records);
    let send!: (data: Uint8Array) => void;
    let close: (() => void) | undefined;
    const route = {
      reachable: true,
      // The workstation sees an unclean close; the site may not have seen anything.
      abort() { events.emit('close', { code: 1000, wasClean: false }); },
      // The site sees its socket go away and shuts the link down.
      siteLoses() { close?.(); },
    };
    sockets.push(route);
    const headers = { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-key': 'sample' };
    site.dial(new Request('https://example.invalid/trunk/v1', { headers }), {
      onMessage(fn) { send = fn; }, onClose(fn) { close = fn; }, async flush() {},
      write(data) {
        if (route.reachable) wire.push(() => events.emit('message', { data }));
        return true;
      },
      close(code) { if (route.reachable) wire.push(() => events.emit('close', { code })); },
    });
    return {
      binaryType: '', readyState: 1,
      addEventListener: events.on.bind(events), removeEventListener: events.off.bind(events),
      send(data) {
        if (!route.reachable) return;
        const bytes = data as Uint8Array;
        records.push(String(JSON.parse(Buffer.from(bytes.subarray(4)).toString('utf8')).t));
        wire.push(() => send(bytes));
      },
      close() { if (route.reachable && close) wire.push(close); },
    };
  } });
  const client = new TrunkClient({
    ...box, connector, clock, random: () => 0.5, enrolment: { ...FAKE_ENROLMENT, nodeId: box.nodeId },
    authorityStore: { ...box, readBootMs: boot }, nodeKeyOptions: box, contract: createStaticTrunkContractProvider(),
    catalogue: createEmptyCatalogueSource(), qualifiedClockSources: { bootTimeMs: boot, utcMs: now, utcErrorBoundMs: () => 10 },
  });
  function tick(ms: number) {
    elapsed += ms;
    for (const [fn, at] of [...timers].sort((a, b) => a[1] - b[1])) if (at <= elapsed && timers.delete(fn)) fn();
    while (wire.length) wire.shift()!();
  }
  // Small steps, so a timer armed by another one still fires on time.
  function until(ms: number) {
    while (elapsed + 50 < ms) tick(50);
    tick(ms - elapsed);
  }
  client.start();
  tick(0);
  expect(client.getState()).toBe('ready');
  onTestFinished(() => client.stop());
  return { client, sockets, sent, site, until, controlState, audit };
}

it.each([true, false])('after a cut the site saw, reconnects at once only when it can ask (linkQuery %s)', linkQuery => {
  const { client, sockets, sent, site, until, controlState, audit } = pair(linkQuery);
  expect(sent[0]).toEqual(linkQuery ? ['link.query', 'auth', 'state.applied'] : ['auth', 'state.applied']);
  sockets[0].abort();
  sockets[0].siteLoses();
  until(1000);
  if (linkQuery) {
    // Told clear: the very next socket asks, then authenticates. No 47 s wait.
    expect(sockets).toHaveLength(2);
    expect(sent[1]).toEqual(['link.query', 'auth', 'state.applied']);
    expect(client.getState()).toBe('ready');
  } else {
    until(46_999);
    expect(sockets).toHaveLength(1);
    expect(client.getAuthority()).toBeNull();
    until(47_000);
    expect(sockets).toHaveLength(2);
    expect(client.getState()).toBe('ready');
  }
  expect(site.activeLinkCount()).toBe(1);
  expect(controlState.snapshot().quarantined).toBe(false);
  expect(audit).not.toHaveBeenCalledWith('duplicate-key-quarantined', expect.anything(), expect.anything());
});

it('keeps waiting while the site still holds the old link, then connects once it is closed', () => {
  const { client, sockets, sent, site, until, controlState, audit } = pair(true);
  // A silent cut: nothing reaches either side any more, and the site keeps
  // the old link until its 45 s pong timeout.
  sockets[0].reachable = false;
  sockets[0].abort();
  until(44_900);
  expect(sockets.length).toBeGreaterThan(30);
  // Every later socket asked and was told occupied: none sent a connection proof.
  expect(sent.slice(1).every(records => records.length === 1 && records[0] === 'link.query')).toBe(true);
  expect(client.getAuthority()).toBeNull();
  expect(site.activeLinkCount()).toBe(1);
  expect(controlState.snapshot().quarantined).toBe(false);
  until(45_000);
  expect(site.activeLinkCount()).toBe(0);
  until(46_100);
  expect(client.getState()).toBe('ready');
  expect(sent.at(-1)).toEqual(['link.query', 'auth', 'state.applied']);
  expect(sent.flat().filter(t => t === 'auth')).toHaveLength(2);
  expect(site.activeLinkCount()).toBe(1);
  expect(controlState.snapshot().quarantined).toBe(false);
  expect(audit).not.toHaveBeenCalledWith('duplicate-key-quarantined', expect.anything(), expect.anything());
});
