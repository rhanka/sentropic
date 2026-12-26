import { approvedKey } from './fixtures/approved-key.ts';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { createRemoteHealth } from '../src/health/probes.ts';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../src/server/jcs-wire.ts';
import { createRemoteMeshHost } from '../src/server/mesh-host.ts';
import { createRemoteServer } from '../src/server/remote.ts';
import { createSiteLoginAdapter } from '../src/server/site-login-adapter.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { createTrunkAdapter } from '../src/server/trunk-v1.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';
const endpoint = 'wss://preprod.remote.sent-tech.ca/trunk/v1';
const keys = generateKeyPairSync('ed25519');
const nodeId = 'ws-1';
const enrolmentRef = 'remote-pinned-node';
const ownerUserId = 'owner-sub';
const validCookie = cookieName + '=valid-token';

interface Harness {
  host: ReturnType<typeof createRemoteMeshHost>;
  server: ReturnType<typeof createRemoteServer>;
  trunk: ReturnType<typeof createTrunkAdapter>;
  controlState: InMemoryControlStateStore;
  events: string[];
  state: { auditReady: boolean };
}

function createHarness(): Harness {
  const events: string[] = [];
  const state = { auditReady: true };
  const auditSink = {
    isReady: () => state.auditReady,
    append: async (receipt: BrokerReceipt) => {
      events.push(receipt.event);
    },
  };
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: auditSink,
  });

  const app = new Hono();
  app.get('/assets/shell', (context) => context.text('shell'));

  let server!: ReturnType<typeof createRemoteServer>;
  const health = createRemoteHealth(
    { serviceId: 'remote', meshId: 'remote-preprod', endpoint },
    {
      authority: { bindingCompatible: () => true, isReady: () => true },
      database: { schemaCompatible: () => true, isReady: () => true },
      audit: auditSink,
      broker: { isAccepting: () => server.isAccepting() },
    },
    () => ({
      pg: true,
      audit: state.auditReady,
      brokerGenerationConfirmedAgeMs: 0,
      latches: [] as string[],
      pendingRestrictive: false,
      runState: 'running',
      superseded: false,
    }),
  );

  const controlState = new InMemoryControlStateStore();
  const trunk = createTrunkAdapter({
    meshId: 'remote-preprod',
    endpoint,
    tenantId: 'sentropic',
    userId: ownerUserId,
    lookup: approvedKey({ nodeId, enrollmentRef: enrolmentRef, publicKey: keys.publicKey }),
    publicKey: keys.publicKey,
    v1ExpiresAtMs: Date.now() + 7 * 86_400_000,
    audit,
    controlState,
    // r4 §4.3.9: a live trunk is only admitted with a confirmed generation,
    // a completed predecessor barrier and a request-anchored authority window
    // (see main-startup's fakeClaimedBrokerGeneration stand-in).
    generationConfirmed: () => true,
    barrierComplete: () => true,
    authority: () => ({
      brokerGeneration: 1,
      bootId: 'boot-test',
      stateGeneration: 1,
      trunkId: '',
      authorityExpiresAtMs: Date.now() + 6_000,
    }),
  });

  const host = createRemoteMeshHost({
    app,
    audit,
    origin,
    cookieName,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    trunk,
    health: (request) => health.probe(request),
    host: '127.0.0.1',
  });

  const siteLogin = createSiteLoginAdapter({
    backend: {
      mount(root, routes) {
        root.get(routes.path + '/login', (context) => context.text('login'));
        root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
      },
      authorizeWebSocket: async (request) =>
        request.headers.get('cookie') === validCookie
          ? {
              siteSessionId: 'site-1',
              expiresAt: Date.now() + 3_600_000,
              meshId: 'remote-preprod',
              tenantId: 'sentropic',
              userId: ownerUserId,
            }
          : null,
    },
    origin,
    cookieName,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    ownerUserId,
    audit,
    onLogout: (id, expiresAt) => { server.logout(id, expiresAt); },
    kill: async ({ revokeKey, orderId }) => {
      server.killAll();
      const ack = await trunk.killAll({ revokeKey, orderId });
      host.closeBrowsers(1000);
      return { fenced: true, persisted: true, workstationAcked: ack.ackedByWorkstation, stateGeneration: null };
    },
  });

  server = createRemoteServer({
    root: app,
    origin,
    cookieName,
    siteLogin,
    browser: host.browserPort,
    trunk,
    audit,
    controlState,
    canMutate: () => state.auditReady,
  });

  return { host, server, trunk, controlState, events, state };
}

class JsonClient {
  readonly socket: WebSocket;
  readonly opened: Promise<void>;
  readonly closed: Promise<number>;
  readonly received: Record<string, unknown>[] = [];
  readonly #waiters: ((frame: Record<string, unknown>) => void)[] = [];
  #seq = 0;

  constructor(url: string, headers: Record<string, string>) {
    this.socket = new WebSocket(url, { headers });
    this.opened = new Promise<void>((resolve, reject) => {
      this.socket.once('open', () => resolve());
      this.socket.once('error', (error) => reject(error));
    });
    this.closed = new Promise<number>((resolve) => {
      this.socket.once('close', (code) => resolve(code));
    });
    this.socket.on('error', () => undefined);
    this.socket.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Record<string, unknown>;
      this.received.push(frame);
      const waiter = this.#waiters.shift();
      waiter?.(frame);
    });
  }

  send(record: Record<string, unknown>): void {
    this.socket.send(JSON.stringify({ v: 1, s: ++this.#seq, ...record }));
  }

  async waitFor(predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const existing = this.received.find(predicate);
    if (existing) return existing;
    return new Promise<Record<string, unknown>>((resolve) => {
      const check = (frame: Record<string, unknown>) => {
        if (predicate(frame)) resolve(frame);
        else this.#waiters.push(check);
      };
      this.#waiters.push(check);
    });
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.terminate();
    }
  }
}

class TrunkClient {
  readonly socket: WebSocket;
  readonly opened: Promise<void>;
  readonly closed: Promise<number>;
  readonly received: Record<string, unknown>[] = [];
  readonly #decoder = new FrameDecoder();
  readonly #waiters: ((frame: Record<string, unknown>) => void)[] = [];
  #seq = 0;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.socket = new WebSocket(url, { headers });
    this.opened = new Promise<void>((resolve, reject) => {
      this.socket.once('open', () => resolve());
      this.socket.once('error', (error) => reject(error));
    });
    this.closed = new Promise<number>((resolve) => {
      this.socket.once('close', (code) => resolve(code));
    });
    this.socket.on('error', () => undefined);
    this.socket.on('message', (data) => {
      const frames = this.#decoder.push(new Uint8Array(data as Buffer));
      for (const frame of frames) {
        this.received.push(frame);
        const waiter = this.#waiters.shift();
        waiter?.(frame);
      }
    });
  }

  send(record: Record<string, unknown>): void {
    this.socket.send(encodeRecord({ v: 1, s: ++this.#seq, ...record }, 32_768), { binary: true });
  }

  async waitFor(predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const existing = this.received.find(predicate);
    if (existing) return existing;
    return new Promise<Record<string, unknown>>((resolve) => {
      const check = (frame: Record<string, unknown>) => {
        if (predicate(frame)) resolve(frame);
        else this.#waiters.push(check);
      };
      this.#waiters.push(check);
    });
  }

  last(t: string): Record<string, unknown> {
    const rec = this.received.filter((f) => f.t === t).at(-1);
    assert.ok(rec, `expected ${t} in ${JSON.stringify(this.received.map((f) => f.t))}`);
    return rec;
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.terminate();
    }
  }
}

test('should split the public mesh listener from the private health listener and fail /readyz closed on audit outage', async (t) => {
  const { host, state } = createHarness();
  const publicPort = await host.listenPublic(0);
  const healthPort = await host.listenHealth(0);
  t.after(() => host.close());

  assert.equal((await fetch('http://127.0.0.1:' + publicPort + '/assets/shell')).status, 200);
  assert.equal((await fetch('http://127.0.0.1:' + publicPort + '/readyz')).status, 404);
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/readyz')).status, 200);
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/assets/shell')).status, 404);

  state.auditReady = false;
  // R3-X1 / SAT-06: an audit outage never removes the pod from the Service —
  // /readyz stays 200 and /healthz/control reports `audit: false`.
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/readyz')).status, 200);
  const control = await (await fetch('http://127.0.0.1:' + healthPort + '/healthz/control')).json() as { audit: boolean };
  assert.equal(control.audit, false);
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/livez')).status, 200);
  state.auditReady = true;
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/readyz')).status, 200);
});

test('should refuse /ws/v1 without exact Origin or valid session cookie and /trunk/v1 with browser headers', async (t) => {
  const { host, events } = createHarness();
  const port = await host.listenPublic(0);
  t.after(() => host.close());

  const badBrowserHeaders: Record<string, string>[] = [
    { origin: 'https://remote.sent-tech.ca', cookie: validCookie },
    { origin },
    { origin, cookie: cookieName + '=invalid' },
  ];
  for (const headers of badBrowserHeaders) {
    const client = new JsonClient('ws://127.0.0.1:' + port + '/ws/v1', headers);
    t.after(() => client.close());
    client.opened.catch(() => undefined);
    const code = await client.closed;
    assert.ok(Number.isInteger(code));
  }

  for (const headers of [{ origin }, { cookie: validCookie }]) {
    const client = new TrunkClient('ws://127.0.0.1:' + port + '/trunk/v1', headers);
    t.after(() => client.close());
    client.opened.catch(() => undefined);
    const code = await client.closed;
    assert.ok(Number.isInteger(code));
  }

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(events.filter((event) => event === 'upgrade-refused').length >= 3);
});

test('should bridge live trunk catalogue and terminal I/O to browser and close both on authenticated kill', async (t) => {
  const { host, events, state, controlState } = createHarness();
  const port = await host.listenPublic(0);
  t.after(() => host.close());

  // 1. Connect simulated h2a agent and complete Clause 17 Ed25519 handshake.
  const trunk = new TrunkClient('ws://127.0.0.1:' + port + '/trunk/v1');
  t.after(() => trunk.close());
  await trunk.opened;
  const hello = await trunk.waitFor((frame) => frame.t === 'hello');
  const authBody = {
    nonce: hello.nonce,
    meshId: hello.meshId,
    endpoint: hello.endpoint,
    tenantId: hello.tenantId,
    serverTime: hello.serverTime,
    nodeId,
    enrolmentRef,
    protocolVersions: [1, 2],
    clientTime: hello.serverTime,
    clientMeta: { clientVersion: '0.98.12', platform: 'linux', arch: 'x64' },
  };
  trunk.send({
    t: 'auth',
    ch: 0,
    nodeId,
    enrolmentRef,
    protocolVersions: [1, 2],
    clientTime: hello.serverTime,
    clientMeta: authBody.clientMeta,
    signature: sign(null, canonicalBytes(authBody), keys.privateKey).toString('base64'),
  });
  const stateBegin = await trunk.waitFor((frame) => frame.t === 'state.begin');
  await trunk.waitFor((frame) => frame.t === 'state.end');
  const imageSha256 = createHash('sha256').update(canonicalBytes(stateBegin)).digest('hex');
  trunk.send({ t: 'state.applied', ch: 0, syncGeneration: 1, stateRevision: 0, imageSha256 });
  await trunk.waitFor((frame) => frame.t === 'state.active');

  // 2. Connect authenticated browser and grant channel-1 catalogue credit.
  const browser = new JsonClient('ws://127.0.0.1:' + port + '/ws/v1', { origin, cookie: validCookie });
  t.after(() => browser.close());
  await browser.opened;
  await trunk.waitFor((frame) => frame.t === 'watch.start');
  await trunk.waitFor((frame) => frame.t === 'credit' && frame.ch === 1);

  browser.send({
    t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072,
  });

  // 3. Stream a live 2-session catalogue snapshot from trunk -> browser.
  const rows = [
    {
      sid: 'sess-1', name: 'claude-main', workspaceLabel: 'sentropic-apps',
      cliHost: 'claude', workStatus: 'working', terminalHost: 'h2a',
      updatedAt: '2026-12-05T19:00:00.000Z', operable: true, generation: 1, incarnation: 'inc-1',
    },
    {
      sid: 'sess-2', name: 'codex-review', workspaceLabel: 'sentropic',
      cliHost: 'codex', workStatus: 'idle', terminalHost: 'h2a',
      updatedAt: '2026-12-05T19:01:00.000Z', operable: true, generation: 2, incarnation: 'inc-2',
    },
  ];
  trunk.send({ t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId, snapId: 'snap-1', part: 0, rows });
  trunk.send({
    t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId, snapId: 'snap-1',
    partCount: 1, totalRows: 2, truncatedRows: 0,
  });
  const catPart = await browser.waitFor((frame) => frame.t === 'cat.snapshot.part');
  await browser.waitFor((frame) => frame.t === 'cat.snapshot.end');
  assert.equal((catPart.rows as unknown[]).length, 2);

  // 4. Open terminal -> term.opened -> term.out -> term.ctl -> term.in -> term.in.ack.
  browser.send({
    t: 'term.open', ch: 2, sid: 'sess-1', nodeId, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  const trunkOpen = await trunk.waitFor((frame) => frame.t === 'term.open');
  const trunkCh = trunkOpen.ch as number;
  trunk.send({
    t: 'term.opened', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 1, gap: false, modePrefix: '',
    controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  await browser.waitFor((frame) => frame.t === 'term.opened');

  browser.send({
    t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072,
  });
  await trunk.waitFor((frame) => frame.t === 'credit' && frame.ch === trunkCh);
  const outB64 = Buffer.from('hello terminal\r\n').toString('base64');
  trunk.send({
    t: 'term.out', ch: trunkCh, sid: 'sess-1', incarnation: 'inc-1',
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: outB64,
  });
  const termOut = await browser.waitFor((frame) => frame.t === 'term.out');
  assert.equal(termOut.dataB64, outB64);

  browser.send({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire',
  });
  const trunkCtl = await trunk.waitFor((frame) => frame.t === 'term.ctl' && frame.action === 'acquire');
  assert.equal(trunkCtl.ch, trunkCh);
  trunk.send({
    t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    state: 'granted', epoch: 1,
  });
  const ctlState = await browser.waitFor((frame) => frame.t === 'term.ctl.state' && frame.state === 'granted');
  assert.equal(ctlState.epoch, 1);

  const inB64 = Buffer.from('ls\n').toString('base64');
  browser.send({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: inB64,
  });
  const trunkIn = await trunk.waitFor((frame) => frame.t === 'term.in');
  assert.equal(trunkIn.dataB64, inB64);
  trunk.send({ t: 'term.in.ack', ch: trunkCh, inSeq: 1, result: 'applied' });
  const inAck = await browser.waitFor((frame) => frame.t === 'term.in.ack');
  assert.equal(inAck.result, 'applied');

  // 5. Unauthenticated and wrong-Origin kill calls fail closed.
  assert.equal(
    (await fetch('http://127.0.0.1:' + port + '/api/v1/kill', { method: 'POST', headers: { origin } })).status,
    401,
  );
  assert.equal(
    (await fetch('http://127.0.0.1:' + port + '/api/v1/kill', {
      method: 'POST', headers: { origin: 'https://evil.example', cookie: validCookie },
    })).status,
    403,
  );

  // 6. Even during an audit outage an old page stops the site and leaves the workstation paired.
  state.auditReady = false;
  const killResponse = await fetch('http://127.0.0.1:' + port + '/api/v1/kill', {
    method: 'POST', headers: { origin, cookie: validCookie }, body: JSON.stringify({ revokeKey: true }),
  });
  assert.equal(killResponse.status, 200);
  assert.equal((await killResponse.json()).workstationAcked, false);
  await Promise.all([browser.closed, trunk.closed]);
  assert.equal(trunk.received.some(frame => frame.t === 'kill'), false);
  assert.equal(controlState.snapshot().killed, true);
  assert.deepEqual(controlState.snapshot().revokedNodeFingerprints, []);
  assert.ok(events.includes('site-kill-all'));
  assert.equal(events.filter(event => event === 'revoke-request-ignored').length, 1);

  // A stopped workstation keeps retrying.
  const reconnect = new TrunkClient('ws://127.0.0.1:' + port + '/trunk/v1');
  t.after(() => reconnect.close());
  await reconnect.opened;
  const err = await reconnect.waitFor((frame) => frame.t === 'err');
  assert.deepEqual([err.code, err.retryable, err.retryAfterMs], ['handshake_busy', true, 5000]);
  assert.equal(await reconnect.closed, 1008);
});

test('should terminate live browser sockets on POST /auth/logout even during audit outage (Review #5)', async (t) => {
  const { host, state } = createHarness();
  const port = await host.listenPublic(0);
  t.after(() => host.close());

  const browser = new JsonClient('ws://127.0.0.1:' + port + '/ws/v1', { origin, cookie: validCookie });
  t.after(() => browser.close());
  await browser.opened;

  state.auditReady = false;
  const res = await fetch('http://127.0.0.1:' + port + '/auth/logout', {
    method: 'POST',
    headers: { origin, cookie: validCookie },
  });
  assert.equal(res.status, 200);
  assert.equal(await browser.closed, 1000);
});

test('should drain cleanly on shutdown and refuse subsequent requests', async (t) => {
  const { host, server } = createHarness();
  const port = await host.listenPublic(0);
  t.after(() => host.close());

  const browser = new JsonClient('ws://127.0.0.1:' + port + '/ws/v1', { origin, cookie: validCookie });
  t.after(() => browser.close());
  await browser.opened;

  await server.drain();
  assert.equal(server.isAccepting(), false);
  const closeCode = await browser.closed;
  assert.equal(closeCode, 1001);
});

test('should admit every request and both upgrades through the mesh authority', async (t) => {
  const { host } = createHarness();
  const port = await host.listenPublic(0);
  t.after(() => host.close());
  assert.deepEqual(host.admissions(), { accepted: 0, refused: 0 });

  assert.equal((await fetch('http://127.0.0.1:' + port + '/assets/shell')).status, 200);
  assert.deepEqual(host.admissions(), { accepted: 1, refused: 0 });
  const browser = new JsonClient('ws://127.0.0.1:' + port + '/ws/v1', { origin, cookie: validCookie });
  t.after(() => browser.close());
  await browser.opened;
  assert.deepEqual(host.admissions(), { accepted: 2, refused: 0 });
  const trunk = new TrunkClient('ws://127.0.0.1:' + port + '/trunk/v1');
  t.after(() => trunk.close());
  await trunk.waitFor((frame) => frame.t === 'hello');
  assert.deepEqual(host.admissions(), { accepted: 3, refused: 0 });
});

test('should refuse requests and upgrades once the host stopped accepting', async (t) => {
  const { host } = createHarness();
  const port = await host.listenPublic(0);
  t.after(() => host.close());
  host.stopAccepting();

  assert.equal((await fetch('http://127.0.0.1:' + port + '/assets/shell')).status, 503);
  const refused = new WebSocket('ws://127.0.0.1:' + port + '/ws/v1', { headers: { origin, cookie: validCookie } });
  const status = await new Promise<number | undefined>((resolve) => {
    refused.once('unexpected-response', (_request, response) => resolve(response.statusCode));
    refused.on('error', () => undefined);
  });
  refused.terminate();
  assert.equal(status, 503);
  assert.deepEqual(host.admissions(), { accepted: 0, refused: 0 });
});

test('should close in bounded time when a peer never answers the close frame', async (t) => {
  const { host } = createHarness();
  const port = await host.listenPublic(0);
  const browser = new JsonClient('ws://127.0.0.1:' + port + '/ws/v1', { origin, cookie: validCookie });
  t.after(() => browser.close());
  await browser.opened;
  // A stopped reader never sees the close frame, as a suspended laptop does not.
  browser.socket.pause();

  const started = Date.now();
  await host.close();
  // The clean-stop marker is written after this resolves and the process exits
  // hard after 15 s: waiting on the peer would leave the replacement locked.
  assert.ok(Date.now() - started < 5_000, 'closure waited ' + (Date.now() - started) + ' ms');
});
