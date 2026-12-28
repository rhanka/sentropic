import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import { approvedKey } from './fixtures/approved-key.ts';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import type { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../src/server/jcs-wire.ts';
import { createTrunkAdapter } from '../src/server/trunk-v1.ts';
import type { TrunkAdapter, TrunkConfig, TrunkTransport, UpgradeSocket } from '../src/server/trunk-v1.ts';
import { Clock } from './fixtures/broker/scenario.ts';

const keys = generateKeyPairSync('ed25519');
const timeboxEnd = 1_798_761_600_000;
const upgrade = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };

class Peer implements UpgradeSocket {
  readonly bytes: Uint8Array[] = [];
  closes = 0;
  readonly closeCodes: number[] = [];
  #message = (_chunk: Uint8Array) => {};
  #close = () => {};

  write(bytes: Uint8Array) {
    this.bytes.push(bytes);
    return true;
  }

  flush = () => Promise.resolve();
  close = (code = 1000) => { this.closes += 1; this.closeCodes.push(code); this.#close(); };
  onMessage(listener: (chunk: Uint8Array) => void) { this.#message = listener; }
  onClose(listener: () => void) { this.#close = listener; }

  send(record: unknown) { this.#message(encodeRecord(record, 32_768)); }
  raw(body: Buffer) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    this.#message(Buffer.concat([size, body]));
  }
  hangUp() { this.#close(); }

  records(): Record<string, unknown>[] {
    const decoder = new FrameDecoder();
    return this.bytes.flatMap((chunk) => decoder.push(chunk));
  }

  last(t: string) {
    const record = this.records().filter((frame) => frame.t === t).at(-1);
    assert.ok(record, 'expected ' + t + ' in ' + JSON.stringify(this.records().map((f) => f.t)));
    return record;
  }
}

function harness(authority?: TrunkConfig['authority'], expiresAt = Infinity, operate = true,
  beforeLookup: () => void | Promise<undefined> = () => {}) {
  const clock = new Clock();
  const events: string[] = [];
  const received: { record: unknown; bytes: number | undefined }[] = [];
  const admissions: { socket: BrokerSocket<TrunkFrame>; mayOperate: () => boolean }[] = [];
  const audit = {
    record: (event: string) => { events.push(event); },
    flush: () => Promise.resolve(),
  } as unknown as BrokerAudit;
  const adapter = createTrunkAdapter({
    meshId: 'remote-preprod',
    endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    userId: 'owner',
    lookup: (nodeId, ref) => {
      const failed = beforeLookup();
      if (failed) return failed;
      const key = approvedKey({ nodeId: 'workstation-1', enrollmentRef: 'remote-pinned-node', publicKey: keys.publicKey })(nodeId, ref);
      return key && { ...key, expiresAt, operate };
    },
    publicKey: keys.publicKey,
    v1ExpiresAtMs: timeboxEnd,
    clock,
    audit,
    // r4 §4.3.9: barrier complete and a valid authority window, so `ready` is sent.
    barrierComplete: () => true,
    authority: authority ?? (() => ({
      brokerGeneration: 1,
      bootId: 'boot-test',
      stateGeneration: 1,
      trunkId: '',
      authorityExpiresAtMs: timeboxEnd,
    })),
  });
  adapter.install({
    onAdmitted: (_attachment, socket, mayOperate) => {
      admissions.push({ socket, mayOperate });
      return {
        receive: (record, bytes) => { received.push({ record, bytes }); },
        disconnect: () => { events.push('disconnected'); },
      };
    },
  }, '/trunk/v1');
  return { adapter, clock, events, admissions, received };
}

function dial(adapter: TrunkAdapter, headers: Record<string, string> = {}, peer = new Peer()) {
  const accepted: TrunkTransport | undefined =
    adapter.dial(new Request('https://preprod.remote.sent-tech.ca/trunk/v1', { headers: { ...upgrade, ...headers } }), peer);
  return { peer, accepted };
}

function connected(adapter: TrunkAdapter, headers: Record<string, string> = {}) {
  const { peer, accepted } = dial(adapter, headers);
  assert.ok(accepted);
  return { peer, server: accepted.socket };
}

/** Canonical `h2a` `TrunkAuthPayload` fields signed by the workstation key. */
function challenge(hello: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    nonce: hello.nonce,
    meshId: hello.meshId,
    endpoint: hello.endpoint,
    tenantId: hello.tenantId,
    serverTime: hello.serverTime,
    nodeId: 'workstation-1',
    enrolmentRef: 'remote-pinned-node',
    protocolVersions: [1, 2],
    clientTime: typeof hello.serverTime === 'number' ? hello.serverTime : 0,
    clientMeta: { clientVersion: '0.98.12', platform: 'linux', arch: 'x64' },
    ...extra,
  };
}

/** Canonical `h2a` `auth` record carrying `signature` over the payload. */
function auth(body: Record<string, unknown>, privateKey = keys.privateKey, s = 1) {
  return {
    v: 1,
    t: 'auth',
    ch: 0,
    s,
    nodeId: body.nodeId,
    enrolmentRef: body.enrolmentRef,
    protocolVersions: body.protocolVersions,
    clientTime: body.clientTime,
    ...(body.clientMeta !== undefined ? { clientMeta: body.clientMeta } : {}),
    signature: sign(null, canonicalBytes(body), privateKey).toString('base64'),
  };
}

function stateApplied(peer: Peer, s = 2) {
  const begin = peer.last('state.begin');
  const imageSha256 = createHash('sha256').update(canonicalBytes(begin)).digest('hex');
  return { v: 1, t: 'state.applied', ch: 0, s, syncGeneration: 1, stateRevision: 0, imageSha256 };
}

for (const phase of ['auth', 'activation', 'sweep'] as const) {
  test(`should let the workstation retry a failed ${phase} lookup without declaring its key invalid`, async () => {
    let down = false;
    const { adapter, admissions } = harness(undefined, Infinity, true, () => {
      if (down) return Promise.reject(new Error('statement timeout'));
    });
    const { peer } = connected(adapter);
    down = phase === 'auth';
    peer.send(auth(challenge(peer.last('hello'))));
    if (!down) {
      down = phase === 'activation';
      peer.send(stateApplied(peer));
    }
    if (!down) {
      down = true;
      adapter.sweep();
    }
    await new Promise(resolve => setImmediate(resolve));
    const failure = peer.last('err');
    assert.equal(failure.code, 'broker-generation-unconfirmed');
    assert.equal(failure.retryable, true);
    assert.equal(peer.closes, 1);
    assert.equal(adapter.activeLinkCount(), 0);
    assert.equal(admissions.length, phase === 'sweep' ? 1 : 0);
    down = false;
    const next = connected(adapter).peer;
    next.send(auth(challenge(next.last('hello'))));
    next.send(stateApplied(next));
    assert.equal(adapter.activeLinkCount(), 1);
  });
}

test('should distinguish an empty answer from a synchronous database failure', async () => {
  let missing = false;
  const { adapter } = harness(undefined, Infinity, true, () => {
    if (missing) return Promise.resolve(undefined);
    throw new Error('unavailable');
  });
  const malformed = connected(adapter).peer;
  malformed.send({ ...auth(challenge(malformed.last('hello'))), nodeId: '' });
  assert.equal(malformed.last('err').code, 'invalid-record');
  for (const absent of [false, true]) {
    missing = absent;
    const { peer } = connected(adapter);
    peer.send(auth(challenge(peer.last('hello'))));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(peer.last('err').code, absent ? 'identity-mismatch' : 'broker-generation-unconfirmed');
    assert.equal(peer.last('err').retryable, !absent);
  }
});

test('should let a workstation retry when authority is missing before ready', () => {
  const { adapter, admissions } = harness(() => undefined);
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  const error = peer.last('err');
  assert.equal(error.code, 'broker-generation-unconfirmed');
  assert.equal(error.retryable, true);
  assert.equal(admissions.length, 0);
  assert.equal(peer.closes, 1);
});

test('should mark expired authority at ready and a lost generation as retryable', () => {
  const { adapter } = harness(() => ({
    brokerGeneration: 1, bootId: 'boot', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: 0,
  }));
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  assert.equal(peer.last('err').retryable, true);
  const pending = connected(adapter).peer;
  adapter.closeTrunk('unconfirmed');
  assert.equal(pending.last('err').retryable, true);
});

test('should expose a canonical hello challenge bound to the pinned node tuple without leaking nodeId', () => {
  const { adapter } = harness();
  const hello = connected(adapter).peer.last('hello');
  assert.deepEqual(
    [hello.v, hello.t, hello.ch, hello.s, hello.meshId, hello.tenantId, hello.endpoint],
    [1, 'hello', 0, 1, 'remote-preprod', 'sentropic', 'wss://preprod.remote.sent-tech.ca/trunk/v1'],
  );
  assert.deepEqual(hello.protocolVersions, [1, 2]);
  assert.match(String(hello.nonce), /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(typeof hello.serverTime, 'number');
  assert.equal('nodeId' in hello, false);
  assert.equal('enrolmentRef' in hello, false);
});

test('should verify the signature first, number per direction, and admit only on state.applied', () => {
  const { adapter, events, admissions, received } = harness();
  const { peer, server } = connected(adapter);
  const hello = peer.last('hello');
  peer.send(auth(challenge(hello)));
  assert.equal(peer.last('ready').s, 2);
  assert.match(String(peer.last('ready').serverTime), /^\d{4}-\d\d-\d\dT/u);
  assert.equal(peer.last('ready').stateSync, 'full');
  assert.deepEqual(peer.last('state.begin'), {
    v: 1, t: 'state.begin', ch: 0, s: 3, syncGeneration: 1, stateRevision: 0,
    revocationCount: 0, grantCount: 0, partCount: 0,
  });
  assert.equal(peer.last('state.end').s, 4);
  assert.equal(admissions.length, 0);
  peer.send(stateApplied(peer));
  assert.equal(peer.last('state.active').s, 5);
  assert.equal(peer.last('state.active').syncGeneration, 1);
  assert.equal(events.filter((event) => event === 'trunk-connected').length, 0);
  assert.equal(admissions.length, 1);
  assert.equal(admissions[0].socket, server);
  assert.equal(adapter.activeLinkCount(), 1);
  // Outbound broker frames carry v: 1 and the next outbound link sequence.
  assert.equal(admissions[0].socket.write({ t: 'watch.start', ch: 1 }), true);
  assert.deepEqual(peer.last('watch.start'), { v: 1, t: 'watch.start', ch: 1, s: 6 });
  // Inbound post-admission records advance the inbound sequence independently.
  const catEnd = {
    v: 1, t: 'cat.snapshot.end', ch: 1, s: 3, catSeq: 1, nodeId: 'workstation-1',
    snapId: 's1', partCount: 0, totalRows: 0, truncatedRows: 0,
  };
  peer.send(catEnd);
  assert.equal(received.length, 1);
  assert.equal(received[0].bytes, canonicalBytes(catEnd).length);
});

test('should accept clientTime skewed by years either way and never reject on it', () => {
  for (const body of [{ clientTime: 0 }, { clientTime: 4_102_444_800_000 }]) {
    const { adapter } = harness();
    const { peer } = connected(adapter);
    peer.send(auth(challenge(peer.last('hello'), body)));
    assert.equal(peer.last('state.begin').s, 3);
  }
});

test('should never lock out after 100 bad signatures and admit the 101st valid handshake', () => {
  const foreign = generateKeyPairSync('ed25519');
  const { adapter, events } = harness();
  for (let attempt = 0; attempt < 100; attempt++) {
    const { peer } = connected(adapter);
    peer.send(auth(challenge(peer.last('hello')), foreign.privateKey));
    assert.deepEqual(peer.records().map(({ t }) => t), ['hello', 'err'], 'attempt ' + attempt);
    assert.equal(peer.last('err').retryable, false);
    assert.equal(peer.closes, 1);
    assert.equal(peer.closeCodes[0], 1008);
  }
  // Refusals are sampled: a forged-key flood must not become an audit flood.
  assert.equal(events.filter((event) => event === 'auth-refused').length, 5);
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  assert.equal(peer.last('state.begin').s, 3);
});

test('should refuse a used nonce, an expired nonce, a foreign tenant, endpoint or key', () => {
  const foreign = generateKeyPairSync('ed25519');
  const { adapter, clock } = harness();
  const { peer } = connected(adapter);
  const hello = peer.last('hello');
  const reusable = auth(challenge(hello));
  peer.send(reusable);
  // The same nonce signed again is replayed onto a link that already consumed it.
  peer.send(auth(challenge(hello), keys.privateKey, 2));
  assert.deepEqual(peer.records().map(({ t }) => t), ['hello', 'ready', 'state.begin', 'state.end', 'err']);
  assert.equal(peer.closes, 1);
  for (const forged of [
    (carrier: Peer) => auth(challenge(carrier.last('hello'), { tenantId: 'other' })),
    (carrier: Peer) => auth(challenge(carrier.last('hello'), { endpoint: 'wss://remote.sent-tech.ca/trunk/v1' })),
    (carrier: Peer) => auth(challenge(carrier.last('hello')), foreign.privateKey),
  ]) {
    const probe = connected(adapter);
    probe.peer.send(forged(probe.peer));
    assert.deepEqual(probe.peer.records().map(({ t }) => t), ['hello', 'err']);
    assert.equal(probe.peer.closeCodes[0], 1008);
  }
  const expired = connected(adapter);
  const stale = auth(challenge(expired.peer.last('hello')));
  clock.advance(60_001);
  expired.peer.send(stale);
  assert.deepEqual(expired.peer.records().map(({ t }) => t), ['hello', 'err']);
  assert.equal(clock.now() >= 60_001, true);
});

test('should quarantine duplicate live workstation connections instead of silently superseding (S6)', () => {
  const { adapter, clock, events } = harness();
  const first = connected(adapter);
  first.peer.send(auth(challenge(first.peer.last('hello'))));
  first.peer.send(stateApplied(first.peer));
  const second = connected(adapter);
  second.peer.send(auth(challenge(second.peer.last('hello'))));
  assert.equal(second.peer.last('err').code, 'node-quarantined');
  assert.equal(second.peer.closes, 1);
  clock.advance(2_000);
  assert.equal(first.peer.closes, 1);
  assert.ok(events.includes('duplicate-key-quarantined'));
  assert.equal(adapter.activeLinkCount(), 0);
});

test('should refuse a Cookie or Origin header on the trunk upgrade', () => {
  const { adapter } = harness();
  for (const headers of [{ origin: 'https://remote.sent-tech.ca' }, { cookie: '__Host-remote_session=abc' }]) {
    const peer = new Peer();
    const { accepted } = dial(adapter, headers, peer);
    assert.equal(accepted, undefined);
    assert.deepEqual(peer.bytes, []);
    assert.equal(peer.closes, 1);
  }
});

test('should cap concurrent pre-auth sockets and evict them after the 60 s nonce TTL', () => {
  const { adapter, clock } = harness();
  for (let opened = 0; opened < 64; opened++) assert.equal(dial(adapter).peer.closes, 0);
  const overflow = new Peer();
  assert.equal(dial(adapter, {}, overflow).accepted, undefined);
  assert.equal(overflow.closes, 1);
  clock.advance(60_000);
  assert.ok(dial(adapter).accepted);
});

test('should fail closed past the v1 timebox for handshakes, active trunks, and control acquire (S2)', () => {
  const { adapter, clock, admissions } = harness();
  clock.advance(timeboxEnd - 5_000);
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  assert.equal(adapter.activeLinkCount(), 1);
  clock.advance(5_000);
  assert.equal(peer.last('enrol.lifecycle').kind, 'hard-expired');
  assert.equal(adapter.activeLinkCount(), 0);
  const late = new Peer();
  assert.equal(dial(adapter, {}, late).accepted, undefined);
  assert.equal(late.closes, 1);
  assert.equal(admissions[0].mayOperate(), false);
});

test('should send kill to every active trunk, wait for bye, and disconnect it', async () => {
  const { adapter, events } = harness();
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  const killDone = adapter.killAll({ revokeKey: true });
  assert.equal(peer.last('kill').ch, 0);
  const kill = peer.last('kill');
  peer.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
  await killDone;
  assert.equal(peer.closes, 1);
  assert.equal(adapter.activeLinkCount(), 0);
  assert.ok(events.includes('site-kill-all'));
  assert.ok(events.includes('disconnected'));
});

// Rows 10-11 (R2 B1): h2a mints the terminal generation (`randomUUID()`), so it is
// an opaque non-empty string. A per-link renumbering map made it lossy: the same
// terminal answered `1` on one link and `2` on the next, and the broker could no
// longer match the catalogue row, `term.opened` and a resume to one identity.
test('should forward the workstation opaque terminal generation verbatim, never renumber it', () => {
  const { adapter, admissions, received } = harness();
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  const generation = '1c9e4b3a-7f6d-4b6b-9f0e-2c1d3e4f5a6b';
  const identity = { sid: 'sess-1', generation, incarnation: 'inc-1' };
  peer.send({
    v: 1, t: 'term.opened', ch: 2, s: 3, ...identity, status: 'running', latestSeq: 0,
    gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  assert.equal(received.at(-1)?.record.generation, generation, 'the inbound generation is the workstation string');
  assert.equal(received.at(-1)?.record.holderKind, 'none');

  // The outbound direction carries the same identity back, untouched.
  admissions[0].socket.write({ t: 'term.in', ch: 2, ...identity, epoch: 7, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'eA==' });
  assert.equal(peer.last('term.in').generation, generation);

  // A second link sees the same opaque string, never a fresh per-link ordinal.
  const second = harness();
  const link = connected(second.adapter);
  link.peer.send(auth(challenge(link.peer.last('hello'))));
  link.peer.send(stateApplied(link.peer));
  link.peer.send({
    v: 1, t: 'term.opened', ch: 2, s: 3, ...identity, status: 'running', latestSeq: 0,
    gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  assert.equal(second.received.at(-1)?.record.generation, generation);
});

// h2a names the instance only when it grants control. The broker reads the rest by channel.
test('should hand a refusal or a loss of control that names only its channel to the broker', () => {
  const { adapter, received } = harness();
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  const states = [{ state: 'refused-recent-human' }, { state: 'released', epoch: 7 }];
  states.forEach((state, index) => peer.send({ v: 1, t: 'term.ctl.state', ch: 2, s: 3 + index, sid: 'sess-1', ...state }));
  assert.deepEqual(received.map(({ record }) => record), states.map((state, index) =>
    ({ v: 1, t: 'term.ctl.state', ch: 2, s: 3 + index, sid: 'sess-1', ...state })));
  assert.equal(peer.closes, 0);
});

// Row 18 (R2 B1, amendment 6): `stateGeneration` is fixed for the life of a link.
test('should cap broker renewals and close at the workstation deadline without a sweep', () => {
  const authority = { brokerGeneration: 1, bootId: 'boot-test', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: 1000 };
  const h = harness(() => authority, 2000);
  const { peer } = connected(h.adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  assert.equal(peer.last('ready').hardExpiresAt, new Date(2000).toISOString());
  peer.send(stateApplied(peer));
  authority.authorityExpiresAtMs = 3000;
  assert.equal(h.adapter.renewAuthority(authority), 1);
  assert.equal(peer.last('authority.renew').authorityExpiresAtMs, 2000);
  assert.equal(h.adapter.renewAuthority(authority), 0);
  h.clock.advance(1999);
  assert.equal(h.adapter.activeLinkCount(), 1);
  h.clock.advance(1);
  assert.equal(h.adapter.activeLinkCount(), 0);
  assert.ok(peer.closes > 0);
});

// A renewal that would carry a drifted generation is never sent — h2a keeps `===`
// and would fence the whole runner on it. The link is closed so the workstation
// re-handshakes the authority it actually holds.
test('should close a trunk link instead of renewing it under a drifted state generation', () => {
  let stateGeneration = 1;
  let authorityExpiresAtMs = timeboxEnd - 60_000;
  const h = harness(() => ({
    brokerGeneration: 1, bootId: 'boot-test', stateGeneration, trunkId: '', authorityExpiresAtMs,
  }));
  const { peer } = connected(h.adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  assert.equal(peer.last('ready').stateGeneration, '1');

  // The durable store advanced under the link: the next renewal would drift.
  stateGeneration = 2;
  authorityExpiresAtMs = timeboxEnd - 30_000;
  const renewed = h.adapter.renewAuthority({
    brokerGeneration: 1, bootId: 'boot-test', stateGeneration, trunkId: '', authorityExpiresAtMs,
  });
  assert.equal(renewed, 0, 'no link may be renewed under a drifted state generation');
  assert.deepEqual(peer.records().filter((record) => record.t === 'authority.renew'), []);
  assert.equal(peer.records().at(-1)?.code, 'broker-generation-unconfirmed');
  assert.equal(peer.last('err').retryable, true);
  assert.ok(peer.closes > 0, 'the link is closed so the workstation re-handshakes');
  assert.equal(h.adapter.activeLinkCount(), 0);
});

function chatPeer() {
  const { adapter, admissions, received } = harness();
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  return { peer, socket: admissions[0]!.socket, received };
}

test('the trunk forwards a filled terminal gap to the broker unchanged', () => {
  const { peer, received } = chatPeer();
  const gap = { v: 1, t: 'term.gap', ch: 2, s: 3, fromSeq: 1, toSeq: 8, filled: true };
  peer.send(gap);
  assert.deepEqual(received.at(-1)?.record, gap);
});

test('only an admitted workstation can send a canonical channel-zero summary, ignored extensions consume sequence', () => {
  const notice = { v: 1, t: 'x-sx-summary', ch: 0, sid: 'one', shareRevision: 'a'.repeat(22),
    name: 'Review', state: 'waiting', lastLine: 'Ready', activity: 'waiting_human' };
  const early = harness();
  const waiting = connected(early.adapter).peer;
  waiting.send({ ...notice, s: 1 });
  assert.deepEqual([early.received.length, waiting.closes], [0, 0]);
  const { peer, received } = chatPeer();
  peer.send({ ...notice, ch: 1, s: 3 });
  peer.send({ ...notice, s: 4, extra: 'é'.repeat(4096) });
  peer.raw(Buffer.from(JSON.stringify({ ...notice, s: 5 })));
  peer.raw(Buffer.from('{"ch":0,"s":6,"t":"x-sx-summary","v":1,"x":1e400}'));
  peer.raw(Buffer.from('{"ch":0,"s":7,"t":"x-sx-summary","v":1,"x":' + '['.repeat(3000) + ']'.repeat(3000) + '}'));
  const broken = Buffer.from(canonicalBytes({ ...notice, s: 8 }));
  broken[broken.indexOf('Review')] = 0xff;
  peer.raw(broken);
  const record = { ...notice, s: 9 };
  peer.raw(Buffer.from(trunkRecordJcsBytes(record)));
  assert.deepEqual(received, [{ record, bytes: canonicalBytes(record).length }]);
  assert.equal(peer.closes, 0);
});

test('a summary sent after a key revocation never reaches the broker and the bye still ends the kill', async () => {
  const { adapter, events, received } = harness();
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  const killDone = adapter.killAll({ revokeKey: true });
  const { killId } = peer.last('kill');
  peer.send({ v: 1, t: 'x-sx-summary', ch: 0, s: 3, sid: 'one', shareRevision: 'a'.repeat(22),
    name: 'Review', state: 'waiting', lastLine: 'Ready', activity: 'waiting_human' });
  peer.send({ v: 1, t: 'bye', ch: 0, s: 4, reason: 'killed', killId });
  await killDone;
  assert.deepEqual(received, []);
  assert.equal(peer.closes, 1);
  assert.equal(adapter.activeLinkCount(), 0);
  assert.ok(events.includes('disconnected'));
});

test('M4 vectors preserve both sequences, both decisions and exact encoded credit', () => {
  const { peer, socket, received } = chatPeer();
  const { appToNode, nodeToApp, invalid } = sxWireVectors();
  let outbound = Number(peer.last('state.active').s);
  for (const frame of [...invalid, ...nodeToApp]) assert.equal(socket.write(frame as TrunkFrame), false);
  for (const { v, s, ...frame } of appToNode) {
    assert.equal(socket.write(frame), true);
    assert.deepEqual(peer.last(frame.t), { ...frame, v, s: ++outbound });
  }
  let s = 2;
  for (const event of nodeToApp) {
    const record = { ...event, s: ++s };
    peer.send(record);
    assert.deepEqual(received.at(-1), { record, bytes: trunkRecordJcsBytes(record).length });
  }
  const large = { ...nodeToApp[2], s: ++s,
    payload: { turnId: 'a', sequence: 7, data: { delta: 'é'.repeat(12000) } } };
  peer.send(large);
  assert.equal(received.at(-1)?.bytes, trunkRecordJcsBytes(large).length);
  assert.equal(peer.closes, 0);
});

test('a rejected UTF-8 command consumes no sequence or PTY traffic', () => {
  const { peer, socket } = chatPeer();
  const next = Number(peer.last('state.active').s) + 1;
  const frame = { t: 'sx.input' as const, sid: 'session', ch: 2, inputId: '1-key', text: '🌐\n'.repeat(1500) };
  assert.equal(socket.write(frame), false);
  assert.equal(socket.write({ ...frame, text: 'hello' }), true);
  assert.equal(peer.last('sx.input').s, next);
});

test('reject structured traffic in the wrong direction, on reserved channels or outside the profile', () => {
  const { appToNode, nodeToApp, invalid } = sxWireVectors();
  for (const bad of [...invalid, ...appToNode, { ...appToNode[0], ch: 0 },
    { ...nodeToApp[0], ch: 1 }, { ...nodeToApp[0], t: 'sx.unknown' }]) {
    const { peer, received } = chatPeer();
    peer.send({ ...bad as object, s: 3 });
    assert.equal(received.length, 0);
    assert.equal(peer.closes, 1);
  }
});

test('should enforce approval.operate in the admitted trunk write check', () => {
  for (const operate of [true, false]) {
    const h = harness(undefined, Infinity, operate);
    const { peer } = connected(h.adapter);
    peer.send(auth(challenge(peer.last('hello'))));
    peer.send(stateApplied(peer));
    assert.equal(h.admissions.length, 1);
    assert.equal(h.admissions[0].mayOperate(), operate);
  }
});

test('should emit hard-expired instead of public-key-revoked when async revalidation finishes past v1ExpiresAtMs', async () => {
  let now = timeboxEnd - 10;
  const clock = {
    now: () => now,
    schedule: (_delay: number, _run: () => void) => () => {},
  };
  let resolveLookup: ((value: ReturnType<ReturnType<typeof approvedKey>>) => void) | undefined;
  let defer = false;
  const baseLookup = approvedKey({ nodeId: 'workstation-1', enrollmentRef: 'remote-pinned-node', publicKey: keys.publicKey });
  const adapter = createTrunkAdapter({
    meshId: 'remote-preprod',
    endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    userId: 'owner',
    lookup: (nodeId, ref) => {
      const key = baseLookup(nodeId, ref);
      const approved = key && { ...key, expiresAt: timeboxEnd, operate: true };
      if (!defer) return approved;
      return new Promise((resolve) => { resolveLookup = resolve; });
    },
    publicKey: keys.publicKey,
    v1ExpiresAtMs: timeboxEnd,
    clock,
    audit: { record: () => {}, flush: () => Promise.resolve() } as unknown as BrokerAudit,
    barrierComplete: () => true,
    authority: () => ({
      brokerGeneration: 1, bootId: 'boot-test', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: timeboxEnd,
    }),
  });
  adapter.install({
    onAdmitted: () => ({ receive: () => {}, disconnect: () => {} }),
  }, '/trunk/v1');
  const { peer } = connected(adapter);
  peer.send(auth(challenge(peer.last('hello'))));
  peer.send(stateApplied(peer));
  assert.equal(adapter.activeLinkCount(), 1);

  // Start a sweep just before v1ExpiresAtMs, then let the clock cross the deadline
  // before the async lookup settles (and before the timebox timer fires).
  defer = true;
  adapter.sweep();
  assert.ok(resolveLookup, 'sweep started async revalidation');
  now = timeboxEnd;
  resolveLookup(undefined);
  await new Promise((resolve) => setImmediate(resolve));

  const lifecycle = peer.records().find((record) => record.t === 'enrol.lifecycle');
  assert.equal(lifecycle?.kind, 'hard-expired', 'must emit hard-expired notice');
  assert.equal(peer.records().find((record) => record.t === 'err' && record.code === 'public-key-revoked'), undefined);
  assert.equal(peer.closeCodes.at(-1), 1008);
  assert.equal(adapter.activeLinkCount(), 0);
});

test('Claude frames require canonical bytes, closed payloads and the correct direction', () => {
  const { peer, received, socket } = chatPeer();
  const value = { availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
    current: { model: null, level: null }, choices: [] };
  const state = { v: 1, t: 'x-sx-claude', s: 3, ch: 2, sid: 'one', kind: 'state', value };
  const query = { t: 'x-sx-claude', kind: 'query', sid: 'one', ch: 2 } as const;
  const outbound = Number(peer.records().at(-1)?.s);
  assert.equal(socket.write({ ...query, ch: 1 }), false);
  assert.equal(socket.write(query), true);
  assert.deepEqual(peer.last('x-sx-claude'), { ...query, v: 1, s: outbound + 1 });
  peer.send({ ...query, v: 1, s: 3 });
  peer.send({ ...state, s: 4, value: { ...value, choices: [{ id: 'invalid' }] } });
  const canonical = Buffer.from(canonicalBytes({ ...state, s: 5 })).toString();
  peer.raw(Buffer.from(canonical.replace('"sid":"one"', '"sid":"other","sid":"one"')));
  const oversized = Buffer.from(canonicalBytes({ ...state, s: 6 })).toString();
  peer.raw(Buffer.from(oversized + ' '.repeat(8193 - Buffer.byteLength(oversized))));
  const valid = { ...state, s: 7 };
  peer.send(valid);
  assert.deepEqual(received, [{ record: valid, bytes: canonicalBytes(valid).length }]);
  assert.equal(peer.closes, 0);
});
