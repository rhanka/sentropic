import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import type { BrokerAudit } from '../src/audit/broker.ts';
import { computeKeyFingerprint, InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../src/server/jcs-wire.ts';
import { createTrunkAdapter } from '../src/server/trunk-v1.ts';
import type { TrunkAdapter, TrunkConfig, UpgradeSocket } from '../src/server/trunk-v1.ts';
import type { ControlStateStore } from '../src/server/control-state-store.ts';
import { approvedKey } from './fixtures/approved-key.ts';
import { Clock } from './fixtures/broker/scenario.ts';

// The site answer to the workstation's `link.query` (cluster-mesh
// src/workstation/link/link-query.ts): a separate signed question, answered
// `clear` only when no open link of the same key is left.
const keys = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const timeboxEnd = 1_798_761_600_000;
const upgrade = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };

class Peer implements UpgradeSocket {
  readonly bytes: Uint8Array[] = [];
  closes = 0;
  #message = (_chunk: Uint8Array) => {};
  #close = () => {};
  write(bytes: Uint8Array) { this.bytes.push(bytes); return true; }
  flush = () => Promise.resolve();
  close = () => { this.closes += 1; this.#close(); };
  onMessage(listener: (chunk: Uint8Array) => void) { this.#message = listener; }
  onClose(listener: () => void) { this.#close = listener; }
  send(record: unknown) { this.#message(encodeRecord(record, 32_768)); }
  hangUp() { this.#close(); }
  records(): Record<string, unknown>[] {
    const decoder = new FrameDecoder();
    return this.bytes.flatMap((chunk) => decoder.push(chunk));
  }
  types() { return this.records().map((record) => record.t); }
  last(t: string) {
    const record = this.records().filter((frame) => frame.t === t).at(-1);
    assert.ok(record, 'expected ' + t + ' in ' + JSON.stringify(this.types()));
    return record;
  }
}

function site(options: { linkQuery?: boolean; lookup?: () => Promise<void>; config?: Partial<TrunkConfig>;
  holdsLinkAuthority?: ControlStateStore['holdsLinkAuthority'] } = {}) {
  const clock = new Clock();
  const events: string[] = [];
  const lookups: string[] = [];
  const admitted: string[] = [];
  const controlState: ControlStateStore = Object.assign(new InMemoryControlStateStore({ now: () => clock.now() }),
    options.holdsLinkAuthority ? { holdsLinkAuthority: options.holdsLinkAuthority } : {});
  const audit = { record: (event: string) => { events.push(event); }, flush: () => Promise.resolve() } as unknown as BrokerAudit;
  const key = approvedKey({ nodeId: 'workstation-1', enrollmentRef: 'remote-pinned-node', publicKey: keys.publicKey });
  const adapter = createTrunkAdapter({
    meshId: 'remote-preprod',
    endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    userId: 'owner',
    linkQuery: options.linkQuery ?? true,
    lookup: async (nodeId, ref) => {
      lookups.push(nodeId);
      await options.lookup?.();
      return key(nodeId, ref);
    },
    publicKey: keys.publicKey,
    v1ExpiresAtMs: timeboxEnd,
    clock,
    audit,
    controlState,
    barrierComplete: () => true,
    authority: () => ({ brokerGeneration: 1, bootId: 'boot-test', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: timeboxEnd }),
    ...options.config,
  });
  adapter.install({
    onAdmitted: (attachment) => {
      admitted.push(attachment.nodeId);
      return { receive() {}, disconnect: () => { events.push('disconnected'); } };
    },
  }, '/trunk/v1');
  return { adapter, clock, events, lookups, admitted, controlState };
}

function dial(adapter: TrunkAdapter) {
  const peer = new Peer();
  assert.ok(adapter.dial(new Request('https://preprod.remote.sent-tech.ca/trunk/v1', { headers: upgrade }), peer));
  return peer;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fields(peer: Peer, clientTime = 1000) {
  const hello = peer.last('hello');
  return {
    nonce: hello.nonce, meshId: hello.meshId, endpoint: hello.endpoint, tenantId: hello.tenantId,
    serverTime: hello.serverTime, nodeId: 'workstation-1', enrolmentRef: 'remote-pinned-node',
    protocolVersions: [1, 2], clientTime,
  };
}

/** What cluster-mesh trunk-client.ts `#sendProof` sends for either proof. */
function proof(t: 'link.query' | 'auth', signed: Record<string, unknown>, s: number, privateKey = keys.privateKey) {
  return {
    v: 1, t, ch: 0, s, nodeId: signed.nodeId, enrolmentRef: signed.enrolmentRef,
    protocolVersions: signed.protocolVersions, clientTime: signed.clientTime,
    signature: sign(null, canonicalBytes(signed), privateKey).toString('base64'),
  };
}

const query = (peer: Peer, s = 1, clientTime = 1000) =>
  proof('link.query', { t: 'link.query', ...fields(peer, clientTime) }, s);
const auth = (peer: Peer, s = 1, clientTime = 1000) => proof('auth', fields(peer, clientTime), s);

function applied(peer: Peer, s: number) {
  const imageSha256 = createHash('sha256').update(canonicalBytes(peer.last('state.begin'))).digest('hex');
  return { v: 1, t: 'state.applied', ch: 0, s, syncGeneration: 1, stateRevision: 0, imageSha256 };
}

async function connect(adapter: TrunkAdapter, asked = true) {
  const peer = dial(adapter);
  let s = 1;
  if (asked) {
    peer.send(query(peer, s++));
    await settle();
    assert.equal(peer.last('link.state').state, 'clear');
  }
  peer.send(auth(peer, s++, 2000));
  await settle();
  peer.send(applied(peer, s++));
  await settle();
  assert.equal(peer.types().at(-1), 'state.active');
  return peer;
}

test('offers linkQuery only when the site enables it', () => {
  assert.equal(dial(site().adapter).last('hello').linkQuery, 1);
  assert.equal('linkQuery' in dial(site({ linkQuery: false }).adapter).last('hello'), false);
});

test('answers clear with exactly the record the workstation accepts and opens nothing', async () => {
  const { adapter, events, admitted, controlState } = site();
  const before = controlState.snapshot();
  const peer = dial(adapter);
  peer.send(query(peer));
  await settle();
  const answer = peer.records().at(-1)!;
  assert.deepEqual(answer, { v: 1, t: 'link.state', ch: 0, s: 2, nonce: peer.last('hello').nonce, state: 'clear' });
  assert.equal(peer.closes, 0);
  assert.equal(adapter.activeLinkCount(), 0);
  assert.deepEqual(admitted, []);
  assert.deepEqual(events, []);
  assert.deepEqual(controlState.snapshot(), before);
  // A question that opened nothing is no link: a second asker is told clear too.
  const second = dial(adapter);
  second.send(query(second));
  await settle();
  assert.equal(second.last('link.state').state, 'clear');
});

test('accepts one question then one connection proof on the same nonce, in that order', async () => {
  const { adapter, admitted } = site();
  const peer = await connect(adapter);
  assert.deepEqual(peer.types(), ['hello', 'link.state', 'ready', 'state.begin', 'state.end', 'state.active']);
  assert.deepEqual(admitted, ['workstation-1']);
  assert.equal(adapter.activeLinkCount(), 1);
});

test('answers occupied while a link of the same key is open, in any phase, and clear once it is shut', async () => {
  const { adapter, events } = site();
  const first = await connect(adapter);
  const ask = async () => {
    const peer = dial(adapter);
    peer.send(query(peer));
    await settle();
    return peer;
  };
  const busy = await ask();
  assert.equal(busy.last('link.state').state, 'occupied');
  assert.equal(adapter.activeLinkCount(), 1);
  assert.equal(events.includes('duplicate-key-quarantined'), false);
  // Authenticated and still syncing is not closed either.
  first.hangUp();
  const syncing = dial(adapter);
  syncing.send(auth(syncing));
  await settle();
  assert.equal(syncing.types().at(-1), 'state.end');
  assert.equal((await ask()).last('link.state').state, 'occupied');
  syncing.hangUp();
  assert.equal((await ask()).last('link.state').state, 'clear');
});

test('a link waiting for its removal reply is not closed', async () => {
  const { adapter, clock } = site();
  const first = await connect(adapter);
  // Already durable elsewhere: the site waits for the removal reply without a local latch.
  const removal = adapter.killAll({ revokeKey: true, persist: false });
  assert.equal(first.types().at(-1), 'kill');
  assert.equal(adapter.activeLinkCount(), 0);
  const peer = dial(adapter);
  peer.send(query(peer));
  await settle();
  assert.equal(peer.last('link.state').state, 'occupied');
  clock.advance(1_500);
  await removal;
  const after = dial(adapter);
  after.send(query(after));
  await settle();
  assert.equal(after.last('link.state').state, 'clear');
});

test('refuses a second question on the same nonce', async () => {
  const { adapter } = site();
  const peer = dial(adapter);
  peer.send(query(peer));
  await settle();
  peer.send(query(peer, 2));
  await settle();
  assert.equal(peer.last('err').code, 'unexpected-record-before-ready');
  assert.equal(peer.closes, 1);
  assert.equal(adapter.activeLinkCount(), 0);
});

test('refuses a question after the connection proof on the same nonce', async () => {
  const { adapter, admitted } = site();
  const peer = dial(adapter);
  peer.send(auth(peer));
  await settle();
  peer.send(query(peer, 2));
  await settle();
  assert.equal(peer.last('err').code, 'unexpected-record-before-ready');
  assert.equal(peer.types().includes('link.state'), false);
  assert.equal(peer.closes, 1);
  assert.deepEqual(admitted, []);
});

test('refuses a connection proof sent before the answer', async () => {
  let release!: () => void;
  const { adapter, admitted } = site({ lookup: () => new Promise<void>((resolve) => { release = resolve; }) });
  const peer = dial(adapter);
  peer.send(query(peer));
  peer.send(auth(peer, 2));
  release();
  await settle();
  assert.equal(peer.last('err').code, 'unexpected-record-before-ready');
  assert.equal(peer.types().includes('link.state'), false);
  assert.deepEqual(admitted, []);
});

test('never accepts a question proof as a connection proof', async () => {
  const { adapter, admitted } = site();
  const peer = dial(adapter);
  const asked = query(peer);
  peer.send(asked);
  await settle();
  assert.equal(peer.last('link.state').state, 'clear');
  peer.send({ ...asked, t: 'auth', s: 2 });
  await settle();
  assert.equal(peer.last('err').code, 'invalid-signature');
  assert.deepEqual(admitted, []);
  assert.equal(adapter.activeLinkCount(), 0);
});

test('never accepts a connection proof as a question proof', async () => {
  const { adapter } = site();
  const peer = dial(adapter);
  peer.send({ ...auth(peer), t: 'link.query' });
  await settle();
  assert.equal(peer.last('err').code, 'invalid-signature');
  assert.equal(peer.types().includes('link.state'), false);
});

test('verifies the question like a connection: key, enrolment reference and this nonce', async () => {
  const { adapter } = site();
  const cases: [string, (peer: Peer) => Record<string, unknown>, string][] = [
    ['other key', (peer) => proof('link.query', { t: 'link.query', ...fields(peer) }, 1, other.privateKey), 'invalid-signature'],
    ['other reference', (peer) => proof('link.query', { t: 'link.query', ...fields(peer), enrolmentRef: 'other' }, 1), 'identity-mismatch'],
    ['other nonce', (peer) => proof('link.query', { t: 'link.query', ...fields(peer), nonce: 'A'.repeat(43) }, 1), 'invalid-signature'],
    ['protocol 1 only', (peer) => ({ ...query(peer), protocolVersions: [1] }), 'invalid-record'],
    ['extra field', (peer) => ({ ...query(peer), clientMeta: {} }), 'invalid-record'],
    ['echoed nonce', (peer) => ({ ...query(peer), nonce: peer.last('hello').nonce }), 'invalid-record'],
    ['bad signature', (peer) => ({ ...query(peer), signature: 'bad' }), 'invalid-signature'],
  ];
  for (const [name, record, code] of cases) {
    const peer = dial(adapter);
    peer.send(record(peer));
    await settle();
    assert.equal(peer.last('err').code, code, name);
    assert.equal(peer.types().includes('link.state'), false, name);
    assert.equal(peer.closes, 1, name);
  }
});

test('refuses a question past the nonce lifetime', async () => {
  const { adapter, clock } = site();
  const peer = dial(adapter);
  clock.advance(59_999);
  peer.send(query(peer));
  await settle();
  assert.equal(peer.last('link.state').state, 'clear');
  const late = dial(adapter);
  clock.advance(60_000);
  late.send(query(late));
  await settle();
  assert.equal(late.last('err').code, 'challenge-expired');
  assert.equal(late.types().includes('link.state'), false);
});

test('keeps the legacy handshake: no question on an old workstation, none accepted on an old site', async () => {
  const { adapter } = site();
  await connect(adapter, false);
  const legacy = site({ linkQuery: false });
  const peer = dial(legacy.adapter);
  peer.send(query(peer));
  await settle();
  assert.equal(peer.last('err').code, 'unexpected-record-before-active');
  assert.deepEqual(legacy.lookups, []);
  await connect(legacy.adapter, false);
});

test('a quick redial of the same key after a close is clear and not quarantined', async () => {
  const { adapter, events, controlState } = site();
  const first = await connect(adapter);
  first.hangUp();
  const again = await connect(adapter);
  assert.equal(again.closes, 0);
  assert.equal(adapter.activeLinkCount(), 1);
  assert.equal(controlState.snapshot().quarantined, false);
  assert.equal(events.includes('duplicate-key-quarantined'), false);
});

async function asked(adapter: TrunkAdapter) {
  const peer = dial(adapter);
  peer.send(query(peer));
  await settle();
  return peer.records().at(-1)!;
}

test('never answers clear while this process cannot rule out another server', async () => {
  // Each doubt appears after the hello: the dial itself refuses a site that already doubts.
  // A doubt a connection proof is refused for gets the same refusal; the others, occupied.
  const doubts: [string, (sure: () => boolean, now: () => number) => Partial<TrunkConfig>, string][] = [
    ['generation unconfirmed', (sure) => ({ generationConfirmed: sure }), 'broker-generation-unconfirmed'],
    ['predecessor barrier pending', (sure) => ({ barrierComplete: sure }), 'broker-fence-pending'],
    ['doubtful clock', (sure) => ({ clockQualified: sure }), 'occupied'],
    ['no authority', (sure) => ({ authority: () => sure() ? { brokerGeneration: 1, bootId: 'b', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: timeboxEnd } : undefined }), 'broker-generation-unconfirmed'],
    ['authority window over', (sure, now) => ({ authority: () => ({ brokerGeneration: 1, bootId: 'b', stateGeneration: 1, trunkId: '', authorityExpiresAtMs: sure() ? timeboxEnd : now() }) }), 'broker-generation-unconfirmed'],
  ];
  for (const [name, doubt, expected] of doubts) {
    let sure = true;
    let now = () => 0;
    const { adapter, events, clock } = site({ config: doubt(() => sure, () => now()) });
    now = clock.now;
    const peer = dial(adapter);
    sure = false;
    peer.send(query(peer));
    await settle();
    const answer = peer.records().at(-1)!;
    assert.equal(answer.t === 'link.state' ? answer.state : answer.code, expected, name);
    assert.equal(peer.types().includes('link.state'), expected === 'occupied', name);
    assert.equal(peer.closes, expected === 'occupied' ? 0 : 1, name);
    assert.deepEqual(events.filter((event) => event !== 'auth-refused'), [], name);
  }
});

test('with shared state, answers clear only when the durable row proves this generation alone', async () => {
  const owners: unknown[] = [];
  for (const [proof, expected] of [[true, 'clear'], [false, 'occupied'], ['throws', 'occupied']] as const) {
    const { adapter } = site({ holdsLinkAuthority: async (owner) => {
      owners.push(owner);
      if (proof === 'throws') throw new Error('statement timeout');
      return proof;
    } });
    assert.equal((await asked(adapter)).state, expected, String(proof));
  }
  assert.deepEqual(owners.map((owner) => (owner as { bootId: string }).bootId), ['boot-test', 'boot-test', 'boot-test']);
});

test('a local link or a local doubt answers occupied without asking the shared state', async () => {
  let reads = 0;
  const { adapter } = site({ holdsLinkAuthority: async () => { reads += 1; return true; } });
  const first = await connect(adapter);
  assert.equal(reads, 1);
  assert.equal((await asked(adapter)).state, 'occupied');
  assert.equal(reads, 1);
  first.hangUp();
  let barrier = true;
  const doubt = site({ holdsLinkAuthority: async () => { reads += 1; return true; }, config: { barrierComplete: () => barrier } });
  const peer = dial(doubt.adapter);
  barrier = false;
  peer.send(query(peer));
  await settle();
  assert.equal(peer.last('err').code, 'broker-fence-pending');
  assert.equal(reads, 1);
});

test('a link authenticated while the shared state is read still makes the answer occupied', async () => {
  let release!: (held: boolean) => void;
  const { adapter } = site({ holdsLinkAuthority: () => new Promise<boolean>((resolve) => { release = resolve; }) });
  const peer = dial(adapter);
  peer.send(query(peer));
  await settle();
  const other = dial(adapter);
  other.send(auth(other));
  await settle();
  assert.equal(other.types().at(-1), 'state.end');
  release(true);
  await settle();
  assert.equal(peer.last('link.state').state, 'occupied');
});

// Each gate of a connection proof, applied after the hello: the question gets
// the refusal the proof gets, before any answer, so a revoked key or a latch
// learns nothing about the links of its key.
const gates: [string, (control: InMemoryControlStateStore) => void | Promise<unknown>, string][] = [
  ['revoked key', () => {}, 'public-key-revoked'],
  ['site stop', (control) => control.restrict('killed'), 'handshake_busy'],
  ['quarantine', (control) => control.restrict('quarantined'), 'node-quarantined'],
];
for (const [name, close, code] of gates) {
  test(`refuses a question for a ${name} exactly as a connection proof`, async () => {
    const outcome = async (record: (peer: Peer) => Record<string, unknown>) => {
      const clock = new Clock();
      const control = new InMemoryControlStateStore({ now: () => clock.now(),
        initial: name === 'revoked key' ? { revokedNodeFingerprints: [computeKeyFingerprint(keys.publicKey)] } : {} });
      const { adapter } = site({ config: { clock, controlState: control } });
      const peer = dial(adapter);
      await close(control);
      peer.send(record(peer));
      await settle();
      return [peer.records().at(-1)!.code, peer.types().includes('link.state'), peer.closes];
    };
    const asked = await outcome((peer) => query(peer));
    assert.deepEqual(asked, await outcome((peer) => auth(peer)));
    assert.deepEqual(asked, [code, false, 1]);
  });
}

test('refuses a question past the v1 deadline exactly as a connection proof', async () => {
  const outcome = async (record: (peer: Peer) => Record<string, unknown>) => {
    const clock = new Clock();
    let late = 0;
    // Time moves past the deadline without the timebox timer firing first.
    const { adapter } = site({ config: { v1ExpiresAtMs: 1_000,
      clock: { now: () => clock.now() + late, schedule: (ms, run) => clock.schedule(ms, run) } } });
    const peer = dial(adapter);
    late = 1_000;
    peer.send(record(peer));
    await settle();
    return [peer.records().at(-1)!.code, peer.types().includes('link.state')];
  };
  const asked = await outcome((peer) => query(peer));
  assert.deepEqual(asked, await outcome((peer) => auth(peer)));
  assert.deepEqual(asked, ['v1-timebox-expired', false]);
});

test('a link held for its duplicate probe never lets a question through', async () => {
  const { adapter } = site();
  const first = await connect(adapter);
  const second = dial(adapter);
  second.send(auth(second));
  await settle();
  assert.equal(second.last('err').code, 'node-quarantined');
  assert.equal(typeof first.last('ping').probeId, 'string');
  // The probe latches the site: a later dial is refused before any question.
  const peer = new Peer();
  assert.equal(adapter.dial(new Request('https://preprod.remote.sent-tech.ca/trunk/v1', { headers: upgrade }), peer), undefined);
  assert.equal(peer.last('err').code, 'node-quarantined');
});

test('refuses a question on another channel or with a non-canonical signature', async () => {
  const { adapter } = site();
  for (const change of [{ ch: 5 }, { signature: null }]) {
    const peer = dial(adapter);
    const record = query(peer);
    const signature = String(record.signature);
    // Same 64 bytes, other text: base64 without its padding is still decoded alike.
    const altered = change.signature === null ? { signature: signature.replace(/=+$/u, '') + 'A=' } : change;
    peer.send({ ...record, ...altered });
    await settle();
    assert.equal(peer.types().includes('link.state'), false, JSON.stringify(change));
    assert.equal(peer.closes, 1);
  }
});

test('a key revoked or a latch set during the shared read answers occupied', async () => {
  for (const change of ['revoked', 'killed', 'quarantined'] as const) {
    let release!: (held: boolean) => void;
    const clock = new Clock();
    const control = new InMemoryControlStateStore({ now: () => clock.now() });
    const store = Object.assign(control, { holdsLinkAuthority: () => new Promise<boolean>((resolve) => { release = resolve; }) });
    const { adapter } = site({ config: { clock, controlState: store } });
    const peer = dial(adapter);
    peer.send(query(peer));
    await settle();
    if (change === 'revoked') await control.restrict('quarantined', { revokeKeyFingerprint: computeKeyFingerprint(keys.publicKey) });
    else await control.restrict(change);
    release(true);
    await settle();
    assert.equal(peer.last('link.state').state, 'occupied', change);
  }
});
