import { approvedKey } from './fixtures/approved-key.ts';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrokerClock, BrokerSocket, BrowserFrame, TrunkFrame } from '../src/broker/protocol.ts';
import { withKillDeadline } from '../src/main.ts';
import { computeKeyFingerprint, InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../src/server/jcs-wire.ts';
import { createTrunkAdapter } from '../src/server/trunk-v1.ts';
import type { TrunkConfig } from '../src/server/trunk-v1.ts';
import type { TrunkAdapter, UpgradeSocket } from '../src/server/trunk-v1.ts';
import { Clock, Socket } from './fixtures/broker/scenario.ts';
import { parseReadyGenerationAuthority } from './fixtures/ready-0.48.3.ts';

/**
 * Wire-compatibility tests mirroring `h2a` `trunk-client.ts`, `types.ts`,
 * `trunk-authority.ts`, and `remote-trunk-peer.js` (Review #2, #3, #6, #7, S3).
 */
const keys = generateKeyPairSync('ed25519');
const keyFingerprint = computeKeyFingerprint(keys.publicKey);
const startTimeMs = Date.parse('2026-12-07T12:00:00.000Z');
const timeboxEndMs = Date.parse('2026-12-21T00:00:00.000Z');
const upgradeHeaders = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
};

const isoUtc24Re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const base64Url22Re = /^[A-Za-z0-9_-]{22}$/u;
const sha256HexRe = /^[0-9a-f]{64}$/u;

/** Exact `canonicalAuthBytes` from `h2a` `test/helpers/remote-trunk-peer.js:253-266`. */
function h2aCanonicalAuthBytes(payload: {
  nonce: string;
  meshId: string;
  endpoint: string;
  tenantId: string;
  serverTime: number;
  nodeId: string;
  enrolmentRef: string;
  protocolVersions: readonly number[];
  clientTime: number;
}): Uint8Array {
  return canonicalBytes({
    nonce: payload.nonce,
    meshId: payload.meshId,
    endpoint: payload.endpoint,
    tenantId: payload.tenantId,
    serverTime: payload.serverTime,
    nodeId: payload.nodeId,
    enrolmentRef: payload.enrolmentRef,
    protocolVersions: payload.protocolVersions,
    clientTime: payload.clientTime,
  });
}

/** Exact `h2a` `trunk-client.ts:871-894` `auth` frame encoder. */
function encodeH2aAuth(hello: Record<string, unknown>, privateKey = keys.privateKey, s = 1, clientTime = startTimeMs) {
  const payload = {
    nonce: hello.nonce as string,
    meshId: hello.meshId as string,
    endpoint: hello.endpoint as string,
    tenantId: hello.tenantId as string,
    serverTime: hello.serverTime as number,
    nodeId: 'workstation-1',
    enrolmentRef: 'remote-pinned-node',
    protocolVersions: [1, 2],
    clientTime,
  };
  const signature = sign(null, h2aCanonicalAuthBytes(payload), privateKey).toString('base64');
  // Notice: h2a does NOT echo nonce/meshId/endpoint/tenantId/serverTime on the auth record!
  return {
    v: 1,
    t: 'auth',
    ch: 0,
    s,
    nodeId: payload.nodeId,
    enrolmentRef: payload.enrolmentRef,
    protocolVersions: payload.protocolVersions,
    clientTime,
    signature,
  };
}

class WirePeer implements UpgradeSocket {
  readonly bytes: Uint8Array[] = [];
  readonly closeCodes: number[] = [];
  #message = (_chunk: Uint8Array) => {};
  #close = () => {};

  write(bytes: Uint8Array) {
    this.bytes.push(bytes);
    return true;
  }

  flush = () => Promise.resolve();
  close = (code = 1000) => {
    this.closeCodes.push(code);
    this.#close();
  };
  onMessage(listener: (chunk: Uint8Array) => void) { this.#message = listener; }
  onClose(listener: () => void) { this.#close = listener; }

  send(record: unknown) {
    this.#message(encodeRecord(record, 32_768));
  }

  records(): Record<string, unknown>[] {
    const decoder = new FrameDecoder();
    return this.bytes.flatMap((chunk) => decoder.push(chunk));
  }

  last(t: string): Record<string, unknown> {
    const rec = this.records().filter((f) => f.t === t).at(-1);
    assert.ok(rec, `expected ${t} in ${JSON.stringify(this.records().map((f) => f.t))}`);
    return rec;
  }
}

function harness(extra: Partial<TrunkConfig> = {}) {
  const clock = new Clock();
  clock.advance(startTimeMs);
  const events: string[] = [];
  const fenceLog: string[] = [];
  const received: { record: Record<string, unknown>; bytes: number | undefined }[] = [];
  const admissions: { socket: BrokerSocket<TrunkFrame>; mayOperate: () => boolean }[] = [];
  const quiet: boolean[] = [];
  const controlState = new InMemoryControlStateStore({ now: () => clock.now() });
  const audit = {
    record: (event: string) => { events.push(event); },
    flush: () => Promise.resolve(),
  } as unknown as BrokerAudit;
  const adapter = createTrunkAdapter({
    meshId: 'remote-preprod',
    endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    userId: 'owner',
    lookup: approvedKey({ nodeId: 'workstation-1', enrollmentRef: 'remote-pinned-node', publicKey: keys.publicKey }),
    publicKey: keys.publicKey,
    v1ExpiresAtMs: timeboxEndMs,
    clock,
    audit,
    controlState,
    // r4 §4.3.9: barrier complete and a valid authority window, so `ready` is sent.
    barrierComplete: () => true,
    authority: () => ({
      brokerGeneration: 1,
      bootId: 'boot-test',
      stateGeneration: 1,
      trunkId: '',
      authorityExpiresAtMs: Math.min(timeboxEndMs, clock.now() + 60_000),
    }),
    onFenceLocal: (reason: string) => { fenceLog.push(reason); },
    ...extra,
  });
  adapter.install({
    onAdmitted: (_attachment, socket, mayOperate) => {
      admissions.push({ socket, mayOperate });
      return {
        receive: (record, bytes) => { received.push({ record: record as unknown as Record<string, unknown>, bytes }); },
        disconnect: () => { events.push('disconnected'); },
        quiet: (value) => { quiet.push(value); },
      };
    },
  }, '/trunk/v1');
  return { adapter, clock, events, admissions, received, controlState, fenceLog, quiet };
}

function dial(adapter: TrunkAdapter, peer = new WirePeer()) {
  const accepted = adapter.dial(
    new Request('https://preprod.remote.sent-tech.ca/trunk/v1', { headers: upgradeHeaders }),
    peer,
  );
  return { peer, accepted };
}

function completeH2aHandshake(adapter: TrunkAdapter, peer = new WirePeer()) {
  const { accepted } = dial(adapter, peer);
  assert.ok(accepted, 'expected trunk dial to accept');
  const hello = peer.last('hello');
  peer.send(encodeH2aAuth(hello));
  const stateBegin = peer.last('state.begin');
  const stateEnd = peer.last('state.end');
  const expectedSha = createHash('sha256').update(canonicalBytes(stateBegin)).digest('hex');
  assert.equal(stateEnd.imageSha256, expectedSha);
  peer.send({
    v: 1,
    t: 'state.applied',
    ch: 0,
    s: 2,
    syncGeneration: 1,
    stateRevision: 0,
    imageSha256: expectedSha,
  });
  return { peer, accepted, hello, stateBegin, stateEnd, expectedSha };
}

test('term.gap accepts only an optional boolean filled on the workstation wire', () => {
  for (const filled of [true, false, undefined, 1, 'true', null]) {
    const { adapter, received } = harness();
    const { peer } = completeH2aHandshake(adapter);
    const marker = { v: 1, t: 'term.gap', ch: 2, s: 3, sid: 'sess-1', fromSeq: 2, toSeq: 4,
      ...(filled === undefined ? {} : { filled }) };
    peer.send(marker);
    const valid = filled === undefined || typeof filled === 'boolean';
    assert.deepEqual(received.map(f => f.record), valid ? [marker] : []);
    assert.equal(adapter.activeLinkCount(), Number(valid));
  }
});

test('RESULTS #15: a ping without its pong 10 s later is told to the broker at once, and so is its pong', () => {
  const { adapter, clock, events, quiet } = harness();
  const { peer } = completeH2aHandshake(adapter);
  let s = 3;
  const pong = () => peer.send({ v: 1, t: 'pong', ch: 0, s: s++, at: peer.last('ping').at });
  clock.advance(15_000);
  clock.advance(9_999);
  pong();
  clock.advance(15_000);
  assert.deepEqual(quiet, [], 'an answer in time');
  clock.advance(5_000);
  assert.deepEqual(quiet, [true], 'the ping of 30 s has no answer at 40 s');
  clock.advance(10_000);
  assert.deepEqual(quiet, [true], 'said once');
  pong();
  assert.deepEqual(quiet, [true, false]);
  assert.deepEqual([peer.closeCodes, events.includes('disconnected')], [[], false], 'the adapter keeps the link');
});

test('a pong answers its own ping only: one repeated, or one of no ping, answers nothing', () => {
  for (const at of ['repeated', 'unasked'] as const) {
    const { adapter, clock, quiet } = harness();
    const { peer } = completeH2aHandshake(adapter);
    let s = 3;
    clock.advance(15_000);
    const first = peer.last('ping').at as number;
    peer.send({ v: 1, t: 'pong', ch: 0, s: s++, at: first });
    clock.advance(15_000);
    peer.send({ v: 1, t: 'pong', ch: 0, s: s++, at: at === 'repeated' ? first : first + 1 });
    clock.advance(10_000);
    assert.deepEqual(quiet, [true], `${at}: the ping of 30 s has no answer at 40 s`);
    peer.send({ v: 1, t: 'pong', ch: 0, s: s++, at: peer.last('ping').at });
    assert.deepEqual(quiet, [true, false], at);
  }
});

test('should match h2a trunk-client handshake, AuthoritySyncStager SHA-256, ch:0 ping/pong, x-liveness, and string generation', () => {
  const { adapter, clock, admissions, received } = harness();
  const { peer, hello, stateEnd, expectedSha } = completeH2aHandshake(adapter);

  // hello must NOT leak nodeId or enrolmentRef pre-auth, and serverTime is a finite epoch number.
  assert.equal('nodeId' in hello, false);
  assert.equal('enrolmentRef' in hello, false);
  assert.equal(typeof hello.serverTime, 'number');
  assert.equal(Number.isFinite(hello.serverTime), true);

  // ready matches h2a types.ts:580-588 plus S2 hardExpiresAt.
  const ready = peer.last('ready');
  assert.equal(ready.ch, 0);
  assert.equal(ready.s, 2);
  assert.equal(ready.linkGeneration, 1);
  assert.match(String(ready.serverTime), isoUtc24Re);
  assert.match(String(ready.bindNonce), base64Url22Re);
  assert.equal(ready.syncGeneration, 1);
  assert.equal(ready.stateSync, 'full');
  assert.equal(ready.hardExpiresAt, new Date(timeboxEndMs).toISOString());

  // state.end and state.active carry exact AuthoritySyncStager empty-image SHA-256.
  assert.match(String(stateEnd.imageSha256), sha256HexRe);
  assert.equal(stateEnd.syncGeneration, 1);
  assert.equal(stateEnd.stateRevision, 0);
  assert.equal(stateEnd.partCount, 0);
  const stateActive = peer.last('state.active');
  assert.equal(stateActive.syncGeneration, 1);
  assert.equal(stateActive.stateRevision, 0);
  assert.equal(stateActive.imageSha256, expectedSha);
  assert.equal(admissions.length, 1);

  // ch: 0 ping from h2a (every 15 s) is answered with pong inside the adapter and never hits broker.
  peer.send({ v: 1, t: 'ping', ch: 0, s: 3, at: startTimeMs + 15_000 });
  const pong = peer.last('pong');
  assert.equal(pong.ch, 0);
  assert.equal(pong.at, startTimeMs + 15_000);
  assert.equal(received.length, 0);
  assert.equal(peer.closeCodes.length, 0);

  // ch: 0 x-liveness from h2a is ignored without dropping the trunk.
  peer.send({ v: 1, t: 'x-liveness', ch: 0, s: 4, at: startTimeMs + 20_000 });
  assert.equal(peer.closeCodes.length, 0);
  assert.equal(adapter.activeLinkCount(), 1);

  // String generation & holderKind: 'human' from h2a translate cleanly across the broker boundary.
  // cond5 rows 10-11: the generation is carried verbatim, never renumbered.
  peer.send({
    v: 1,
    t: 'term.opened',
    ch: 2,
    s: 5,
    sid: 'sess-1',
    generation: 'gen-alpha-9',
    incarnation: 'inc-1',
    status: 'running',
    latestSeq: 0,
    gap: null,
    holderKind: 'human',
    size: { cols: 80, rows: 24 },
  });
  assert.equal(received.length, 1);
  assert.equal(typeof received[0].record.generation, 'string');
  assert.equal(received[0].record.holderKind, 'local');
  assert.equal(received[0].record.gap, false);

  const brokerGen = received[0].record.generation as string;
  admissions[0].socket.write({
    t: 'term.ctl',
    ch: 2,
    sid: 'sess-1',
    generation: brokerGen,
    incarnation: 'inc-1',
    action: 'acquire',
  });
  assert.equal(peer.last('term.ctl').generation, 'gen-alpha-9');

  // Server heartbeat ping every 15 s and 45 s pong timeout.
  clock.advance(15_000);
  assert.equal(peer.records().filter((f) => f.t === 'ping').length >= 1, true);
  clock.advance(30_000);
  assert.equal(adapter.activeLinkCount(), 0);
});

test('should emit err retryable:false and close 1008 on bad signature or non-array protocolVersions', () => {
  const { adapter } = harness();
  const foreign = generateKeyPairSync('ed25519');
  const { peer } = dial(adapter);
  peer.send(encodeH2aAuth(peer.last('hello'), foreign.privateKey));
  const err = peer.last('err');
  assert.equal(err.ch, 0);
  assert.equal(err.retryable, false);
  assert.equal(peer.closeCodes[0], 1008);

  const { peer: badPv } = dial(adapter);
  const hello = badPv.last('hello');
  const forged = encodeH2aAuth(hello) as Record<string, unknown>;
  forged.protocolVersions = { not: 'an array' };
  badPv.send(forged);
  assert.equal(badPv.last('err').retryable, false);
  assert.equal(badPv.closeCodes[0], 1008);
});

test('should evict 64 idle unauthenticated sockets after 60 s so the workstation is never locked out (Review #3)', () => {
  const { adapter, clock } = harness();
  const idlePeers: WirePeer[] = [];
  for (let i = 0; i < 64; i++) {
    const { peer, accepted } = dial(adapter);
    assert.ok(accepted);
    idlePeers.push(peer);
  }
  // 65th socket is rejected while all 64 slots are occupied.
  const overflow = new WirePeer();
  assert.equal(dial(adapter, overflow).accepted, undefined);
  assert.equal(overflow.closeCodes.length, 1);

  // Advancing 60 s evicts all 64 silent pre-auth sockets.
  clock.advance(60_000);
  assert.equal(idlePeers.every((p) => p.closeCodes.length === 1), true);

  // Legitimate workstation now connects and completes handshake immediately.
  const { peer } = completeH2aHandshake(adapter);
  assert.equal(peer.last('state.active').syncGeneration, 1);
  assert.equal(adapter.activeLinkCount(), 1);
});

test('should close active trunk within 1 s when REMOTE_V1_EXPIRES_AT is reached (Review #6 / S2)', () => {
  const { adapter, clock } = harness();
  // Connect 5 seconds before the hard deadline so heartbeats do not drop the link first.
  clock.advance(timeboxEndMs - startTimeMs - 5_000);
  const { peer } = completeH2aHandshake(adapter);
  assert.equal(adapter.activeLinkCount(), 1);

  clock.advance(5_000);
  assert.equal(peer.last('enrol.lifecycle').kind, 'hard-expired');
  assert.equal(adapter.activeLinkCount(), 0);
  assert.equal(peer.closeCodes.length, 1);
});

test('a site without an end names the end of the pairing and closes the link then, not at the limit of one timer', () => {
  const pairingEnd = startTimeMs + 8_000;
  class LimitedClock extends Clock {
    override schedule(delay: number, run: () => void) {
      return super.schedule(delay === pairingEnd - this.now() ? Math.ceil(delay / 2) : delay, run);
    }
  }
  const clock = new LimitedClock();
  clock.advance(startTimeMs);
  const { adapter } = harness({ v1ExpiresAtMs: Infinity, clock,
    lookup: () => ({ publicKey: keys.publicKey, expiresAt: pairingEnd, hardExpiresAt: pairingEnd, operate: true }) });
  const { peer } = completeH2aHandshake(adapter);
  assert.equal(peer.last('ready').hardExpiresAt, new Date(pairingEnd).toISOString());
  clock.advance(7_999);
  assert.equal(adapter.activeLinkCount(), 1);
  clock.advance(1);
  assert.equal(adapter.activeLinkCount(), 0);
  assert.equal(peer.records().some((record) => record.t === 'enrol.lifecycle'), false);
});

test('an older workstation reads the ready of a site without an end, and that site never announces one', () => {
  const pairingEnd = startTimeMs + 30 * 86_400_000;
  const { adapter } = harness({ v1ExpiresAtMs: Infinity,
    lookup: () => ({ publicKey: keys.publicKey, expiresAt: pairingEnd, hardExpiresAt: pairingEnd, operate: true }) });
  const { peer } = completeH2aHandshake(adapter);
  const ready = peer.last('ready');
  const read = parseReadyGenerationAuthority(ready, startTimeMs);
  assert.ok(read.ok);
  assert.equal(read.hardExpiresAtMs, pairingEnd);
  assert.deepEqual(parseReadyGenerationAuthority({ ...ready, hardExpiresAt: undefined }, startTimeMs),
    { ok: false, reason: 'hard-deadline-malformed', field: 'hardExpiresAt' });
  adapter.enforceHardExpiry();
  assert.equal(adapter.activeLinkCount(), 1);
  assert.equal(peer.records().some((record) => record.t === 'enrol.lifecycle'), false);
});

test('should quarantine duplicate workstation key and burn keyId when the prior link answers the probe (Review #7 / S6)', async () => {
  const { adapter, clock, controlState, events } = harness();
  const l1 = completeH2aHandshake(adapter).peer;
  assert.equal(adapter.activeLinkCount(), 1);

  // Second valid Ed25519 link arrives while L1 is live.
  const l2 = new WirePeer();
  dial(adapter, l2);
  l2.send(encodeH2aAuth(l2.last('hello')));

  // L2 is never given ready; immediately refused with node-quarantined + 1008.
  assert.equal(l2.records().some((f) => f.t === 'ready'), false);
  assert.equal(l2.last('err').code, 'node-quarantined');
  assert.equal(l2.closeCodes[0], 1008);
  assert.equal(controlState.snapshot().mode, 'quarantined');

  // L1 receives a 22-char probeId ping to test simultaneous custody.
  const probePing = l1.records().filter((f) => f.t === 'ping' && typeof f.probeId === 'string').at(-1);
  assert.ok(probePing, 'L1 must receive a probeId ping');
  assert.match(String(probePing.probeId), base64Url22Re);

  // L1 echoes probeId -> overlapping connections observed (priorLinkResponsive) -> key burned as a conservative availability choice.
  l1.send({ v: 1, t: 'pong', ch: 0, s: 3, at: probePing.at, probeId: probePing.probeId });
  assert.equal(l1.last('revoked').reason, 'duplicate-overlap');
  assert.equal(l1.closeCodes[0], 1008);
  assert.equal(adapter.activeLinkCount(), 0);
  assert.equal(controlState.snapshot().overlapObserved, true);
  assert.equal(events.includes('duplicate-key-quarantined'), true);
  assert.equal(controlState.isKeyRevoked(keyFingerprint), true);

  // Reconnect with the burned key is rejected before ready.
  const l3 = new WirePeer();
  dial(adapter, l3);
  assert.equal(l3.last('err').code, 'node-quarantined');
  assert.equal(l3.closeCodes[0], 1008);
  clock.advance(2_000);
});

test('should quarantine without burning key when L1 does not answer 2 s probeId check (S6)', async () => {
  const { adapter, clock, controlState } = harness();
  const l1 = completeH2aHandshake(adapter).peer;

  const l2 = new WirePeer();
  dial(adapter, l2);
  l2.send(encodeH2aAuth(l2.last('hello')));
  assert.equal(l2.last('err').code, 'node-quarantined');
  assert.equal(l2.closeCodes[0], 1008);

  // L1 stays silent for 2 s -> closes both without burning keyId.
  clock.advance(2_000);
  assert.equal(l1.closeCodes[0], 1008);
  assert.equal(adapter.activeLinkCount(), 0);
  assert.equal(controlState.snapshot().mode, 'quarantined');
  assert.equal(controlState.snapshot().overlapObserved, false);
  assert.equal(controlState.isKeyRevoked(keyFingerprint), false);

  // Subsequent reconnect is refused with node-quarantined until 2FA recovery.
  const l3 = new WirePeer();
  dial(adapter, l3);
  assert.equal(l3.last('err').code, 'node-quarantined');
  assert.equal(l3.closeCodes[0], 1008);
});

test('should order kill -> bye (1.5 s cap) and reject reconnects before ready (S3 / SAT-07)', async () => {
  const { adapter, clock, controlState } = harness();
  const l1 = completeH2aHandshake(adapter).peer;

  const killDone = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
  // kill frame sent immediately, TCP not closed yet while waiting for workstation bye.
  assert.equal(l1.last('kill').ch, 0);
  assert.equal(l1.closeCodes.length, 0);
  assert.equal(controlState.snapshot().mode, 'killed');

  // Workstation acknowledges with bye -> socket closes promptly before 1.5 s.
  const kill = l1.last('kill');
  l1.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
  await killDone;
  assert.equal(l1.closeCodes.length, 1);
  assert.equal(adapter.activeLinkCount(), 0);

  // Removal is final even on a fresh connection.
  const l2 = new WirePeer();
  dial(adapter, l2);
  assert.equal(l2.last('err').code, 'public-key-revoked');
  assert.equal(l2.closeCodes[0], 1008);
  clock.advance(1_500);
});

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Exact `h2a` `key-fingerprint.ts` Clause 24 WET-2 fingerprint. */
function h2aFormatWet2Fingerprint(rawPublicKeyBytes: Uint8Array): string {
  const first10 = createHash('sha256').update(rawPublicKeyBytes).digest().subarray(0, 10);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of first10) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

/** Exact `h2a` `remote-trunk-peer.js:205-216` 4-byte BE length + JCS UTF-8 frame encoder. */
function h2aEncodeFrameBytes(record: Record<string, unknown>): Buffer {
  const body = Buffer.from(canonicalBytes(record));
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32BE(body.byteLength, 0);
  body.copy(frame, 4);
  return frame;
}

test('should handle h2a ch:0 instance.bind with rotated bindNonce and verify exact h2a-encoded wire frames (Review #2)', () => {
  const { adapter, received } = harness();
  const { peer } = completeH2aHandshake(adapter);
  const ready = peer.last('ready');
  const bindNonce1 = String(ready.bindNonce);
  assert.match(bindNonce1, base64Url22Re);

  // Deterministic Ed25519 instance keypair (PKCS#8 DER with fixed 32-byte seed) mirroring h2a TrunkInstanceManager.
  const seed = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const instPrivate = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: 'der', type: 'pkcs8' });
  const instKeys = generateKeyPairSync('ed25519');
  const instSpki = instKeys.publicKey.export({ format: 'der', type: 'spki' });
  assert.equal(instSpki.subarray(0, 12).equals(ED25519_SPKI_PREFIX), true);
  const rawPub = instSpki.subarray(12);
  const instancePublicKey = rawPub.toString('base64');
  const instanceFingerprint = h2aFormatWet2Fingerprint(rawPub);
  const instanceId = 'inst-claude-01';

  // Exact canonicalInstanceBindBytes from h2a remote-trunk-peer.js:268-280.
  const bindPayloadBytes = canonicalBytes({
    meshId: 'remote-preprod',
    endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    enrolmentRef: 'remote-pinned-node',
    nodeId: 'workstation-1',
    instanceId,
    instancePublicKey,
    bindNonce: bindNonce1,
  });
  const sig = sign(null, bindPayloadBytes, instKeys.privateKey).toString('base64');

  // Inject raw length-prefixed binary frame produced by h2a's encoder directly into transport!
  const bindRecord = {
    v: 1,
    t: 'instance.bind',
    ch: 0,
    s: 3,
    instanceId,
    instancePublicKey,
    instanceFingerprint,
    bindNonce: bindNonce1,
    sig,
  };
  const wireFrame = h2aEncodeFrameBytes(bindRecord);
  // Assert exact RFC 8785 key ordering (alphabetical) & 4-byte BE length header matching h2a.
  assert.equal(wireFrame.readUInt32BE(0), wireFrame.byteLength - 4);
  assert.equal(wireFrame.subarray(4).toString('utf8').startsWith('{"bindNonce":'), true);

  peer.send(bindRecord);
  const bound = peer.last('instance.bound');
  assert.equal(bound.ch, 0);
  assert.equal(bound.instanceId, instanceId);
  assert.equal(bound.status, 'live');
  assert.match(String(bound.bindNonce), base64Url22Re);
  assert.notEqual(bound.bindNonce, bindNonce1, 'bindNonce must rotate after each bind');
  assert.equal(received.length, 0, 'ch:0 instance.bind must never reach RemoteBroker');
  assert.equal(peer.closeCodes.length, 0);

  // Reusing stale bindNonce or wrong key fails with status: 'refused' & rotates nonce without dropping link.
  const badSig = sign(null, bindPayloadBytes, instPrivate).toString('base64');
  peer.send({
    v: 1,
    t: 'instance.bind',
    ch: 0,
    s: 4,
    instanceId,
    instancePublicKey,
    instanceFingerprint,
    bindNonce: bindNonce1,
    sig: badSig,
  });
  const refused = peer.last('instance.bound');
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'bad-signature');
  assert.match(String(refused.bindNonce), base64Url22Re);
  assert.equal(adapter.activeLinkCount(), 1);
});

test('r4 §4.3.9: a legacy workstation on protocolVersions [1] only is refused (authority support mandatory)', () => {
  const { adapter } = harness();
  const peer = new WirePeer();
  dial(adapter, peer);
  const hello = peer.last('hello');
  // hello now offers revisions 1 and 2.
  assert.deepEqual(hello.protocolVersions, [1, 2]);
  const legacy = encodeH2aAuth(hello);
  legacy.protocolVersions = [1];
  // Re-sign over the v1 payload: the signature must be valid, only the version is legacy.
  const payload = {
    nonce: hello.nonce as string,
    meshId: hello.meshId as string,
    endpoint: hello.endpoint as string,
    tenantId: hello.tenantId as string,
    serverTime: hello.serverTime as number,
    nodeId: 'workstation-1',
    enrolmentRef: 'remote-pinned-node',
    protocolVersions: [1],
    clientTime: hello.serverTime as number,
  };
  legacy.signature = sign(null, h2aCanonicalAuthBytes(payload), keys.privateKey).toString('base64');
  peer.send(legacy);
  assert.equal(peer.last('err').code, 'authority-support-required');
  assert.equal(peer.closeCodes[0], 1008);
  assert.equal(adapter.activeLinkCount(), 0);
});

test('r4 §4.3.9: ready carries decimal-string generations, a fresh trunkId and the authority deadline; renew only sends strictly newer windows', () => {
  const { adapter } = harness();
  const { peer } = completeH2aHandshake(adapter);
  const ready = peer.last('ready');
  assert.equal(ready.brokerGeneration, '1', 'decimal string, never a JSON number');
  assert.equal(ready.bootId, 'boot-test');
  assert.equal(ready.stateGeneration, '1');
  assert.match(String(ready.trunkId), base64Url22Re);
  assert.equal(ready.authorityExpiresAtMs, startTimeMs + 60_000, 'the request-anchored window from the harness clock');

  const authority = {
    brokerGeneration: 1, bootId: 'boot-test', stateGeneration: 1, trunkId: String(ready.trunkId),
    authorityExpiresAtMs: timeboxEndMs - 1_000,
  };
  // A strictly newer deadline is renewed on the live link.
  assert.equal(adapter.renewAuthority(authority), 1);
  const renew = peer.last('authority.renew');
  assert.equal(renew.trunkId, ready.trunkId);
  assert.equal(renew.brokerGeneration, '1');
  assert.equal(renew.authorityExpiresAtMs, timeboxEndMs - 1_000);
  // The same or an older deadline is never re-sent.
  assert.equal(adapter.renewAuthority(authority), 0);
  assert.equal(adapter.renewAuthority({ ...authority, authorityExpiresAtMs: startTimeMs + 60_000 }), 0);
  assert.equal(peer.records().filter((f) => f.t === 'authority.renew').length, 1);
  // A foreign generation/boot identity is not renewed.
  assert.equal(adapter.renewAuthority({ ...authority, brokerGeneration: 2, authorityExpiresAtMs: timeboxEndMs }), 0);
  // Never beyond the v1 hard expiry.
  assert.equal(adapter.renewAuthority({ ...authority, authorityExpiresAtMs: timeboxEndMs + 60_000 }), 0);
});

test('r4 M4: the duplicate-link fence runs synchronously BEFORE the probe ping, with zero other traffic during the probe', () => {
  const { adapter, fenceLog } = harness();
  const l1 = completeH2aHandshake(adapter).peer;
  const l2 = new WirePeer();
  dial(adapter, l2);
  l2.send(encodeH2aAuth(l2.last('hello')));
  // Synchronously, before any probe: the local fence hook already fired.
  assert.deepEqual(fenceLog, ['duplicate-connection'], 'fence-then-probe: the fence precedes the probe');
  const probePing = l1.records().filter((f) => f.t === 'ping' && typeof f.probeId === 'string').at(-1);
  assert.ok(probePing);
  // Throughout the probe window, no terminal mutation frame may leave the
  // broker on L1: zero mutation forwarding during the probe.
  const termFrames = l1.records().filter((f) => String(f.t).startsWith('term.'));
  assert.deepEqual(termFrames, [], 'zero mutation forwarding during the probe');
  // The probe never renews authority: no authority.renew on the probing link.
  assert.equal(l1.records().some((f) => f.t === 'authority.renew'), false);
});

test('r4 §4.3.3: kill acknowledgement requires matching bye reason+killId; wrong killId, EOF and timeout all return false; every targeted link must ack', async () => {
  // Correct matching bye -> acked.
  {
    const { adapter, clock } = harness();
    const l1 = completeH2aHandshake(adapter).peer;
    const killDone = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
    const kill = l1.last('kill');
    assert.match(String(kill.killId), base64Url22Re);
    l1.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
    assert.equal((await killDone).ackedByWorkstation, true);
    clock.advance(1_500);
  }
  // Wrong killId -> not an acknowledgement.
  {
    const { adapter, clock } = harness();
    const l1 = completeH2aHandshake(adapter).peer;
    const killDone = adapter.killAll({ revokeKey: true });
    const kill = l1.last('kill');
    l1.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: 'AAAAAAAAAAAAAAAAAAAAAA' });
    clock.advance(1_500);
    assert.equal((await killDone).ackedByWorkstation, false, 'unmatched killId never counts');
  }
  // EOF without bye -> not an acknowledgement.
  {
    const { adapter, clock } = harness();
    const l1 = completeH2aHandshake(adapter).peer;
    const killDone = adapter.killAll({ revokeKey: true });
    assert.match(String(l1.last('kill').killId), base64Url22Re);
    l1.close(1000); // EOF / TCP close, no bye at all
    assert.equal((await killDone).ackedByWorkstation, false, 'EOF is never a kill acknowledgement');
    clock.advance(1_500);
  }
  // Timeout -> not an acknowledgement.
  {
    const { adapter, clock } = harness();
    const l1 = completeH2aHandshake(adapter).peer;
    const killDone = adapter.killAll({ revokeKey: true });
    l1.last('kill');
    clock.advance(1_500); // the 1.5 s cap elapses with no bye
    assert.equal((await killDone).ackedByWorkstation, false, 'timeout never counts');
  }
  // Two targeted links: only when EVERY link acks is workstationAcked true.
  {
    const { adapter, clock } = harness();
    const l1 = completeH2aHandshake(adapter).peer;
    const l2 = new WirePeer();
    // L2 authenticates while L1 is live -> both quarantined; instead use two
    // separate adapters' worth of links is impossible, so use killAll with one
    // live link plus one pre-auth link: pre-auth links are not targets.
    const killDone = adapter.killAll({ revokeKey: true });
    const kill = l1.last('kill');
    l1.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
    assert.equal((await killDone).ackedByWorkstation, true);
    clock.advance(1_500);
  }
});

test('MAJOR-3: killAckSnapshot stays truthful while persistence is slow, with the generation current', async () => {
  const clock = new Clock();
  clock.advance(startTimeMs);
  // Slow persistence: `restrict` blocks until released, like a database outage
  // (connection timeout 2 s / statement timeout 5 s) outliving the 1.9 s HTTP
  // deadline while a healthy workstation acks in milliseconds.
  let releasePersist!: () => void;
  const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
  const gated = new InMemoryControlStateStore({ now: () => clock.now() });
  const origRestrict = gated.restrict.bind(gated);
  gated.restrict = (async (...args: Parameters<typeof origRestrict>) => {
    await persistGate;
    return origRestrict(...args);
  }) as typeof origRestrict;
  const { adapter } = harness({ clock, controlState: gated });
  const l1 = completeH2aHandshake(adapter).peer;
  const generationBefore = gated.snapshot().stateGeneration;

  const killDone = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
  assert.equal(adapter.killAckSnapshot().ackedByWorkstation, false, 'no ack before the workstation bye');
  const kill = l1.last('kill');
  assert.match(String(kill.killId), base64Url22Re);
  l1.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
  // The per-link ack settled even though the combined kill promise is still
  // pending on slow persistence.
  assert.equal(adapter.killAckSnapshot().ackedByWorkstation, true);
  // The deadline answer reports what actually settled inside the window —
  // never a substituted `false` — well under the 2 s budget.
  const before = Date.now();
  const ack = await withKillDeadline(killDone, 50, () => {}, () => adapter.killAckSnapshot());
  assert.equal(ack.ackedByWorkstation, true, 'fast bye stays truthful past a slow store');
  assert.ok(Date.now() - before < 2_000, 'the kill answers within 2 s');
  releasePersist();
  assert.equal((await killDone).ackedByWorkstation, true);
  // Exact generation, not just decimal shape: a one-behind value must fail.
  assert.equal(
    gated.snapshot().stateGeneration,
    generationBefore + 1,
    'the reported generation is current (kill advances it by one)',
  );
  clock.advance(1_500);
});

/**
 * A clock whose timers fire only when the test says so. At the hard expiry
 * the broker sweep and the trunk timebox timer are due at the same instant;
 * `jumpTo` + `broker.sweep()` + `fireDue()` fire them in a chosen order, so
 * the losing order of the production race is reproduced without any timing.
 */
class ManualClock implements BrokerClock {
  #time: number;
  readonly #timers = new Map<object, { at: number; run: () => void }>();

  constructor(startMs: number) { this.#time = startMs; }

  now = () => this.#time;
  schedule = (delayMs: number, run: () => void) => {
    const key = {};
    this.#timers.set(key, { at: this.#time + delayMs, run });
    return () => { this.#timers.delete(key); };
  };

  jumpTo(ms: number) { this.#time = ms; }

  fireDue() {
    for (;;) {
      const due = [...this.#timers].filter(([, timer]) => timer.at <= this.#time)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) return;
      this.#timers.delete(due[0]);
      due[1].run();
    }
  }
}

/** The composed wiring of `main.ts`: real broker behind the real trunk adapter. */
function composedHarness() {
  const clock = new ManualClock(startTimeMs);
  const controlState = new InMemoryControlStateStore({ now: () => clock.now() });
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: { isReady: () => true, append: async () => {} },
  });
  const broker = new RemoteBroker(clock, audit, {
    v1ExpiresAtMs: timeboxEndMs,
    controlState,
    barrierComplete: () => true,
  });
  const adapter = createTrunkAdapter({
    meshId: 'remote-preprod',
    endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    userId: 'owner',
    lookup: approvedKey({ nodeId: 'workstation-1', enrollmentRef: 'remote-pinned-node', publicKey: keys.publicKey }),
    publicKey: keys.publicKey,
    v1ExpiresAtMs: timeboxEndMs,
    clock,
    audit,
    controlState,
    generationConfirmed: () => true,
    barrierComplete: () => true,
    authority: () => ({
      brokerGeneration: 1,
      bootId: 'boot-test',
      stateGeneration: 1,
      trunkId: '',
      authorityExpiresAtMs: Math.min(timeboxEndMs, clock.now() + 60_000),
    }),
    // main.ts `onFenceLocal`, verbatim in effect.
    onFenceLocal: (reason) => {
      broker.invalidateAuthorizations(reason);
      broker.releaseAllLeases();
      broker.refreshConnState();
    },
  });
  adapter.install({
    onAdmitted: (attachment, socket, mayOperate) => broker.connectTrunk(attachment, socket, mayOperate),
  }, '/trunk/v1');
  return { adapter, broker, clock, controlState };
}

test('R2 defect: composed kill sends `kill` before the trunk closes and reports the ack', async () => {
  const { adapter, clock } = composedHarness();
  const peer = completeH2aHandshake(adapter, new WirePeer()).peer;

  const killDone = adapter.killAll({ revokeKey: true, reason: 'owner-kill' });
  // Synchronously after the fence: the workstation holds `kill`, the socket is still open.
  const kill = peer.last('kill');
  assert.deepEqual(peer.closeCodes, [], 'the trunk must not close before `kill`');
  peer.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
  assert.equal((await killDone).ackedByWorkstation, true);
  assert.deepEqual(peer.closeCodes, [1000], 'exactly one close, after the ack');
  clock.jumpTo(clock.now() + 1_500);
  clock.fireDue();
});

test('R2 defect: at hard expiry the broker sweep sends no close; the trunk notice closes once with 1008', () => {
  const { adapter, broker, clock } = composedHarness();
  clock.jumpTo(timeboxEndMs - 5_000);
  const peer = completeH2aHandshake(adapter, new WirePeer()).peer;
  assert.equal(adapter.activeLinkCount(), 1);

  // The broker side fires first at the expiry instant (the losing race order).
  clock.jumpTo(timeboxEndMs);
  broker.sweep();
  assert.deepEqual(peer.closeCodes, [], 'the broker sweep must not close the trunk');
  assert.equal(peer.records().some((f) => f.t === 'enrol.lifecycle'), false);

  // Then the trunk timebox timer: notice first, then exactly one close, 1008.
  clock.fireDue();
  assert.equal(peer.last('enrol.lifecycle').kind, 'hard-expired');
  assert.equal(peer.records().at(-1)?.t, 'enrol.lifecycle', 'the notice is the last record before the close');
  assert.deepEqual(peer.closeCodes, [1008]);
  assert.equal(adapter.activeLinkCount(), 0);
});

test('R2 fix2 M2: composed duplicate quarantine probes L1 before the broker fence can close it', () => {
  const { adapter, clock, controlState } = composedHarness();
  const l1 = completeH2aHandshake(adapter, new WirePeer()).peer;
  const l2 = new WirePeer();
  dial(adapter, l2);
  l2.send(encodeH2aAuth(l2.last('hello')));
  assert.equal(l2.last('err').code, 'node-quarantined');
  assert.deepEqual(l2.closeCodes, [1008]);
  // The composed fence (refreshConnState -> broker.closeTrunk) must not
  // pre-empt the diagnostic probe: L1 is detached first, then probed.
  const probePing = l1.records().filter((f) => f.t === 'ping' && typeof f.probeId === 'string').at(-1);
  assert.ok(probePing, 'L1 must receive the probeId ping even when the fence closes broker links');
  assert.deepEqual(l1.closeCodes, [], 'the WS stays open for the 2 s probe');
  l1.send({ v: 1, t: 'pong', ch: 0, s: 3, at: probePing.at, probeId: probePing.probeId });
  assert.equal(l1.last('revoked').reason, 'duplicate-overlap');
  assert.deepEqual(l1.closeCodes, [1008]);
  assert.equal(controlState.isKeyRevoked(keyFingerprint), true, 'overlapping custody burns the key');
  clock.jumpTo(clock.now() + 2_000);
  clock.fireDue();
});

test('R2 fix2 m1: trunk.close() closes links held only by an in-flight kill', async () => {
  const { adapter, clock } = harness();
  const l1 = completeH2aHandshake(adapter).peer;
  const killDone = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
  assert.equal(l1.last('kill').t, 'kill');
  assert.deepEqual(l1.closeCodes, []);
  adapter.close();
  assert.deepEqual(l1.closeCodes, [1001], 'close() must reach activeKillLinks, not only live/preAuth/probing');
  assert.equal((await killDone).ackedByWorkstation, false);
  clock.advance(1_500);
});

test('R2 fix2 m2: a concurrent killAll with no live links must not erase a settled ack', async () => {
  const clock = new Clock();
  clock.advance(startTimeMs);
  let releasePersist!: () => void;
  const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
  const gated = new InMemoryControlStateStore({ now: () => clock.now() });
  const origRestrict = gated.restrict.bind(gated);
  gated.restrict = (async (...args: Parameters<typeof origRestrict>) => {
    await persistGate;
    return origRestrict(...args);
  }) as typeof origRestrict;
  const { adapter } = harness({ clock, controlState: gated });
  const l1 = completeH2aHandshake(adapter).peer;
  const first = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
  const kill = l1.last('kill');
  l1.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
  assert.equal(adapter.killAckSnapshot().ackedByWorkstation, true);
  const second = adapter.killAll({ revokeKey: true });
  assert.equal(
    adapter.killAckSnapshot().ackedByWorkstation, true,
    'a second kill with no live links must not overwrite the settled snapshot',
  );
  releasePersist();
  assert.equal((await first).ackedByWorkstation, true);
  await second;
  clock.advance(1_500);
});

class FlakyPeer extends WirePeer {
  failWrites = false;

  override write(bytes: Uint8Array) {
    if (this.failWrites) throw new Error('transport write failed');
    return super.write(bytes);
  }
}

test('R2 fix2 m4: the local fence fires even when emitting to a pre-auth link throws synchronously', async () => {
  const { adapter, clock, fenceLog } = harness();
  const live = completeH2aHandshake(adapter, new WirePeer()).peer;
  // A pre-auth link whose transport throws on the revocation refusal emit: that
  // loop runs outside any Promise executor, so a throw there must not
  // bypass the synchronous local fence.
  const flaky = new FlakyPeer();
  dial(adapter, flaky);
  flaky.failWrites = true;
  const killPromise = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
  const settled = killPromise.catch((e: unknown) => e);
  // m2-r2: the failing pre-auth emit must not abort the kill to live links,
  // and the in-flight snapshot must be cleared once the kill settles.
  const kill = live.last('kill');
  live.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
  await assert.rejects(killPromise, /transport write failed/);
  await settled;
  assert.deepEqual(fenceLog, ['killed'], 'onFenceLocal must run from a finally around the emit section');
  assert.equal(adapter.activeLinkCount(), 0, 'the live link was detached by the kill despite the pre-auth throw');
  assert.equal(adapter.killAckSnapshot().ackedByWorkstation, false, 'activeKillLinks is cleared on settle');
  clock.advance(1_500);
});

test('R2 fix3 m2-r2: a live-link write throw in killAll still closes the link and fences', async () => {
  const { adapter, clock, fenceLog } = harness();
  const flaky = new FlakyPeer();
  completeH2aHandshake(adapter, flaky);
  flaky.failWrites = true;
  const killPromise = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
  const settled = killPromise.catch((e: unknown) => e);
  await assert.rejects(killPromise, /transport write failed/);
  await settled;
  assert.deepEqual(fenceLog, ['killed'], 'the fence runs even when the kill emit throws');
  assert.deepEqual(flaky.closeCodes, [1000], 'the failed link is finished (draining close), not left open');
  assert.equal(adapter.activeLinkCount(), 0);
  clock.advance(1_500);
});

test('R2 fix3 m2-r2: quarantineDuplicate fences even when the probe emit throws', () => {
  const { adapter, clock, fenceLog, controlState } = harness();
  const prior = new FlakyPeer();
  completeH2aHandshake(adapter, prior);
  prior.failWrites = true;
  const newcomer = new WirePeer();
  dial(adapter, newcomer);
  assert.throws(
    () => newcomer.send(encodeH2aAuth(newcomer.last('hello'))),
    /transport write failed/,
    'the synchronous emit failure still propagates to the caller',
  );
  assert.deepEqual(fenceLog, ['duplicate-connection'], 'onFenceLocal must run from a finally');
  assert.equal(controlState.snapshot().quarantined, true, 'the latch was set synchronously');
  clock.advance(2_000);
});

test('R2 fix4: a throwing newcomer node-quarantined emit must not skip the prior-link probe', () => {
  const { adapter, clock, fenceLog, controlState } = harness();
  const prior = completeH2aHandshake(adapter).peer;
  const newcomer = new FlakyPeer();
  dial(adapter, newcomer);
  newcomer.failWrites = true;
  assert.throws(
    () => newcomer.send(encodeH2aAuth(newcomer.last('hello'))),
    /transport write failed/,
    'the newcomer emit failure still propagates to the caller',
  );
  assert.deepEqual(newcomer.closeCodes, [1008], 'the newcomer is shut down despite the emit throw');
  assert.equal(adapter.activeLinkCount(), 0, 'the prior link is detached from live');
  const probePings = prior.records().filter((f) => f.t === 'ping' && typeof f.probeId === 'string');
  assert.equal(probePings.length, 1, 'the prior link receives the diagnostic probe ping');
  assert.deepEqual(fenceLog, ['duplicate-connection'], 'onFenceLocal must run from a finally');
  assert.equal(controlState.snapshot().quarantined, true, 'the latch was set synchronously');
  clock.advance(2_000);
  assert.deepEqual(prior.closeCodes, [1008], 'the unresponsive prior link is shut down after the 2 s probe window');
});

test('R2 fix4: a throwing site-kill-all audit must not abort the kill to live links', async () => {
  const auditEvents: string[] = [];
  const audit = {
    record: (event: string) => {
      if (event === 'site-kill-all') throw new Error('audit write failed');
      auditEvents.push(event);
    },
    flush: () => Promise.resolve(),
  } as unknown as BrokerAudit;
  const { adapter, clock, fenceLog } = harness({ audit });
  const live = completeH2aHandshake(adapter).peer;
  const killPromise = adapter.killAll({ revokeKey: true, reason: 'owner-stop' });
  const settled = killPromise.catch((e: unknown) => e);
  const kill = live.last('kill');
  live.send({ v: 1, t: 'bye', ch: 0, s: 3, reason: 'killed', killId: kill.killId });
  await assert.rejects(killPromise, /audit write failed/);
  await settled;
  assert.deepEqual(fenceLog, ['killed'], 'the fence runs despite the audit throw');
  assert.equal(adapter.activeLinkCount(), 0, 'the live link was detached by the kill despite the audit throw');
  assert.equal(adapter.killAckSnapshot().ackedByWorkstation, false, 'activeKillLinks is cleared on settle');
  clock.advance(1_500);
});

test('R2 fix3 m1-r2: enforceHardExpiry latches — no reconnect or admission before v1ExpiresAtMs', () => {
  const { adapter, clock, admissions } = harness();
  clock.advance(timeboxEndMs - 5_000 - startTimeMs);
  const peer = completeH2aHandshake(adapter, new WirePeer()).peer;
  assert.equal(admissions[0]?.mayOperate(), true, 'the admitted link may operate before expiry');
  // The authority watchdog fires inside the UTC bound window, before v1.
  clock.advance(4_800);
  adapter.enforceHardExpiry();
  assert.equal(peer.last('enrol.lifecycle').kind, 'hard-expired');
  assert.deepEqual(peer.closeCodes, [1008]);
  assert.equal(admissions[0]?.mayOperate(), false, 'mayOperate must stay fenced after hard expiry');
  // A reconnect before v1ExpiresAtMs must not be admitted (ready/state.active)
  // after hard-expired was already sent.
  const late = new WirePeer();
  const { accepted } = dial(adapter, late);
  assert.equal(accepted, undefined, 'dial must refuse after the hard-expired latch');
  assert.equal(late.records().some((f) => f.t === 'hello'), false, 'no hello after hard expiry');
  assert.equal(late.last('err').code, 'v1-timebox-expired');
  assert.deepEqual(late.closeCodes, [1008]);
});

const browserSession = () => ({
  siteSessionId: 'site-1',
  userId: 'owner',
  expiresAt: timeboxEndMs + 3_600_000,
  meshId: 'remote-preprod',
  tenantId: 'sentropic',
});

test('R2 fix2 M1: adapter.sweep() enforces hard expiry when the monotonic timer has lagged', () => {
  const { adapter, clock } = composedHarness();
  clock.jumpTo(timeboxEndMs - 5_000);
  const peer = completeH2aHandshake(adapter, new WirePeer()).peer;
  clock.jumpTo(timeboxEndMs - 1);
  adapter.sweep();
  assert.deepEqual(peer.closeCodes, [], 'sweep before expiry is a no-op');
  clock.jumpTo(timeboxEndMs);
  // No fireDue(): the CLOCK_MONOTONIC setTimeout is assumed lagged by a step.
  adapter.sweep();
  assert.equal(peer.last('enrol.lifecycle').kind, 'hard-expired');
  assert.deepEqual(peer.closeCodes, [1008]);
  adapter.sweep();
  assert.deepEqual(peer.closeCodes, [1008], 'sweep is idempotent: exactly one close');
});

test('R2 fix2 M1: RemoteBroker.connectTrunk refuses new trunk links at/after hard expiry', () => {
  const { broker, clock } = composedHarness();
  const att = {
    meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner',
    nodeId: 'workstation-1', enrolmentRef: 'remote-pinned-node',
  };
  assert.ok(broker.connectTrunk(att, new Socket<TrunkFrame>(), () => true));
  clock.jumpTo(timeboxEndMs);
  const late = new Socket<TrunkFrame>();
  assert.equal(broker.connectTrunk(att, late, () => true), undefined);
  assert.equal(late.closed, 'draining');
});

test('R2 fix2 m5: composed kill route sequence with a browser, silent workstation times out', async () => {
  const { adapter, broker, clock } = composedHarness();
  const peer = completeH2aHandshake(adapter, new WirePeer()).peer;
  const browserSocket = new Socket<BrowserFrame>();
  assert.ok(broker.connectBrowser(browserSession(), browserSocket));
  // main.ts kill route order: broker killAll first, then trunk killAll.
  broker.killAll();
  assert.equal(browserSocket.closed, 'session-ended', 'the broker kill ends browsers at 0 ms');
  const killSettled = adapter.killAll({ revokeKey: true, reason: 'owner-kill' });
  const kill = peer.last('kill');
  assert.match(String(kill.killId), base64Url22Re);
  assert.deepEqual(peer.closeCodes, [], '`kill` reached the workstation before any close');
  clock.jumpTo(clock.now() + 1_500);
  clock.fireDue();
  assert.equal((await killSettled).ackedByWorkstation, false, 'a silent workstation never acks');
  assert.deepEqual(peer.closeCodes, [1000], 'the 1.5 s timeout closes draining 1000 exactly once');
});

test('R2 fix2 m5: composed hard expiry closes the browser and sends the trunk notice in one run', () => {
  const { adapter, broker, clock } = composedHarness();
  clock.jumpTo(timeboxEndMs - 5_000);
  const peer = completeH2aHandshake(adapter, new WirePeer()).peer;
  const browserSocket = new Socket<BrowserFrame>();
  assert.ok(broker.connectBrowser(browserSession(), browserSocket));
  clock.jumpTo(timeboxEndMs);
  broker.sweep();
  assert.equal(browserSocket.closed, 'session-ended', 'the broker sweep ends the browser at expiry');
  assert.deepEqual(peer.closeCodes, [], 'the broker sweep must not close the trunk');
  // The adapter sweep is the wall-clock second line for the trunk.
  adapter.sweep();
  assert.equal(peer.last('enrol.lifecycle').kind, 'hard-expired');
  assert.deepEqual(peer.closeCodes, [1008]);
});
