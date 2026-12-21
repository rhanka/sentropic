import { randomBytes, randomUUID } from 'node:crypto';
import { digest, sign, verify } from './wire.js';
import { validate } from './formats.js';

const nonce = () => randomBytes(32).toString('hex');
const unsigned = ({ mac, ...payload }) => payload;
const context = m => ({ service: m.service, namespaceId: m.namespaceId, generation: m.generation });
export const CENTRAL_PROBE_PATH = '/_h2a-central/probe';
const probeIdentity = (attachmentId, transportEpoch) => attachmentId === 'control' && transportEpoch === 1;
const probeGrantKeys = 'clientNonce,generation,grantNonce,mac,namespaceId,publicationEpoch,schemaVersion,service';
// Replay memory for consumed probe grants. Bounded on its own so the probe route
// keeps working when the challenge capacity is small: the A2 fixture lowers it
// to saturate the ordinary pools, which says nothing about how many grants a
// 30 s window may hold.
const probeGrantReplayCapacity = 128;
export function isControlRequest(path, wireBody) {
  if (path.startsWith('/_h2a-central/')) return true;
  try {
    const message = JSON.parse(wireBody.body);
    if (message?.method === 'initialize') return true;
    const frames = Array.isArray(message) ? message : [message];
    return frames.length > 0 && frames.every(m => m?.method === 'notifications/cancelled' && !Object.hasOwn(m, 'id'));
  } catch { return false; }
}

// Socket keys are server-owned objects, never a client-supplied connection ID.
export class ConnectionAuthentication {
  #probeSequence = 0;
  #probeGrants = new Map();

  constructor(marker, rootKey, { now = Date.now, capacity = 4096, validityMs = 30_000 } = {}) {
    validate('marker', marker);
    if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isSafeInteger(validityMs) || validityMs < 1) throw new Error('authentication_bounds');
    this.marker = marker; this.key = rootKey; this.now = now;
    this.capacity = capacity; this.validityMs = validityMs;
    this.connections = new Map(); this.nonces = new Map(); this.controlNonces = new Map(); this.sequences = new Map();
  }
  prune() {
    const now = this.now();
    for (const [socket, proof] of this.connections) if (proof.expiresAt <= now) this.connections.delete(socket);
    for (const [key, expires] of this.nonces) if (expires <= now) this.nonces.delete(key);
    for (const [key, expires] of this.controlNonces) if (expires <= now) this.controlNonces.delete(key);
    for (const [key, expires] of this.#probeGrants) if (expires <= now) this.#probeGrants.delete(key);
  }
  forget(socket) { this.connections.delete(socket); }
  hasLiveChallenges() {
    const now = this.now();
    for (const proof of this.connections.values()) if (proof.pool !== 'probe' && proof.expiresAt > now) return true;
    return false;
  }
  // The probe slot is a single shared reservation, so only the holder of the
  // control key may ask for it. The grant is signed in its own domain, bound to
  // the client nonce it authorises, and carries one single-use grant nonce: a
  // captured grant buys at most the one reservation it already paid for.
  probeGrant(clientNonce) {
    const m = this.marker;
    const payload = { schemaVersion: 1, clientNonce, grantNonce: nonce(), service: m.service,
      namespaceId: m.namespaceId, generation: m.generation, publicationEpoch: m.publicationEpoch };
    return Buffer.from(JSON.stringify({ ...payload, mac: sign(this.key, 'probe-grant', context(m), payload) })).toString('base64url');
  }
  #admitProbeGrant(grant, clientNonce) {
    this.prune();
    let value;
    try { value = JSON.parse(Buffer.from(String(grant ?? ''), 'base64url').toString()); } catch { value = null; }
    if (!value || Object.keys(value).sort().join(',') !== probeGrantKeys || value.schemaVersion !== 1 ||
      value.clientNonce !== clientNonce || value.service !== this.marker.service || value.namespaceId !== this.marker.namespaceId ||
      value.generation !== this.marker.generation || digest(value.publicationEpoch) !== digest(this.marker.publicationEpoch) ||
      !verify(this.key, 'probe-grant', context(this.marker), unsigned(value), value.mac)) throw new Error('probe_grant_required');
    if (this.#probeGrants.has(value.grantNonce)) throw new Error('probe_grant_replayed');
    if (this.#probeGrants.size >= probeGrantReplayCapacity) throw new Error('probe_grant_capacity');
    this.#probeGrants.set(value.grantNonce, this.now() + this.validityMs);
    return value;
  }
  challenge(socket, clientNonce, pool = 'data', grant = undefined) {
    this.prune();
    if (typeof clientNonce !== 'string' || clientNonce.length < 1 || clientNonce.length > 256) throw new Error('challenge_invalid');
    if (!['data', 'control', 'probe'].includes(pool)) throw new Error('challenge_pool_invalid');
    // Authenticate the control principal BEFORE any slot is reserved: an
    // unauthenticated caller can never occupy the single probe slot, and a
    // replayed grant never reaches the reservation either.
    if (pool === 'probe') this.#admitProbeGrant(grant, clientNonce);
    const limit = pool === 'probe' ? 1 : this.capacity;
    if (this.connections.get(socket)?.pool !== pool && [...this.connections.values()].filter(p => p.pool === pool).length >= limit) throw new Error('challenge_capacity');
    const m = this.marker;
    const payload = { schemaVersion: 1, clientNonce, serverNonce: nonce(), connectionNonce: nonce(),
      service: m.service, namespaceId: m.namespaceId, generation: m.generation,
      publicationEpoch: m.publicationEpoch, processIdentity: m.processIdentity,
      endpoint: m.endpoint, endpointMode: m.endpointMode, root: m.root, uid: m.uid, state: m.state,
      packageVersion: m.packageVersion, buildId: m.buildId, manifestDigest: m.manifestDigest,
      mcpProtocolVersions: m.mcpProtocolVersions, descriptorDigest: m.descriptorDigest,
      contractDigest: m.contractDigest, capabilities: m.handoverCapabilities, challengeValidityMs: this.validityMs };
    const proof = validate('readiness', { ...payload, mac: sign(this.key, 'readiness', context(m), payload) });
    this.connections.set(socket, { proof, pool, expiresAt: this.now() + this.validityMs });
    return proof;
  }
  verifyChallenge(proof, clientNonce) {
    try {
      validate('readiness', proof);
      const m = this.marker;
      if (proof.clientNonce !== clientNonce) return false;
      for (const field of ['service', 'namespaceId', 'generation', 'publicationEpoch', 'processIdentity', 'endpoint',
        'endpointMode', 'root', 'uid', 'state', 'packageVersion', 'buildId', 'manifestDigest',
        'mcpProtocolVersions', 'descriptorDigest', 'contractDigest']) if (digest(proof[field]) !== digest(m[field])) return false;
      if (digest(proof.capabilities) !== digest(m.handoverCapabilities)) return false;
      return verify(this.key, 'readiness', context(m), unsigned(proof), proof.mac);
    } catch { return false; }
  }
  request(proof, path, wireBody, { requestUid = randomUUID(), requestNonce = nonce(), attachmentId = null, transportEpoch = null } = {}) {
    const m = this.marker;
    const payload = { schemaVersion: 1, generation: m.generation, publicationEpoch: m.publicationEpoch,
      method: 'POST', authority: new URL(m.endpoint).host, path, bodyDigest: digest(wireBody),
      requestUid, requestNonce, serverNonce: proof.serverNonce, connectionNonce: proof.connectionNonce,
      attachmentId, transportEpoch };
    return validate('request', { ...payload, mac: sign(this.key, 'requests', context(m), payload) });
  }
  admit(socket, request, path, wireBody) {
    // Expired entries must fail as expired before pruning, then cannot revive.
    const session = this.connections.get(socket);
    if (!session) throw new Error('challenge_required');
    if (session.expiresAt <= this.now()) { this.connections.delete(socket); throw new Error('challenge_expired'); }
    try { validate('request', request); } catch (cause) { throw new Error('authentication_invalid', { cause }); }
    const m = this.marker, p = session.proof;
    if (request.generation !== m.generation || digest(request.publicationEpoch) !== digest(m.publicationEpoch) ||
      request.method !== 'POST' || request.authority !== new URL(m.endpoint).host || request.path !== path ||
      request.bodyDigest !== digest(wireBody) || request.serverNonce !== p.serverNonce ||
      request.connectionNonce !== p.connectionNonce || !verify(this.key, 'requests', context(m), unsigned(request), request.mac)) {
      throw new Error('authentication_invalid');
    }
    if (session.pool === 'probe') {
      // A probe challenge is single use. Its socket-bound proof cannot be
      // replayed through another pool, and it needs no nonce table entry.
      this.forget(socket);
      if (path !== CENTRAL_PROBE_PATH || wireBody.method !== 'POST' || !probeIdentity(request.attachmentId, request.transportEpoch)) {
        throw new Error('probe_control_required');
      }
      return request;
    }
    if (path === CENTRAL_PROBE_PATH) throw new Error('probe_control_required');
    this.prune();
    const id = request.requestNonce;
    const control = isControlRequest(path, wireBody);
    if (session.pool === 'control' && !control) throw new Error('control_class_mismatch');
    if (this.nonces.has(id) || this.controlNonces.has(id)) throw new Error('nonce_replayed');
    const nonces = control ? this.controlNonces : this.nonces;
    if (nonces.size >= this.capacity) throw new Error('nonce_capacity');
    // Consume before dispatch. A failed application still consumes its nonce.
    nonces.set(id, session.expiresAt);
    return request;
  }
  frame(payload, { attachmentId, transportEpoch, channel, requestUid = null }) {
    if (!['responses', 'notifications', 'admission', 'probe'].includes(channel)) throw new Error('frame_channel_unknown');
    if (channel === 'probe' && !probeIdentity(attachmentId, transportEpoch)) throw new Error('probe_control_required');
    const id = `${attachmentId}/${transportEpoch}/${channel}`;
    let sequence;
    if (channel === 'probe') sequence = ++this.#probeSequence;
    else {
      if (!this.sequences.has(id) && this.sequences.size >= this.capacity) throw new Error('sequence_capacity');
      sequence = (this.sequences.get(id) ?? 0) + 1;
      this.sequences.set(id, sequence);
    }
    const header = { schemaVersion: 1, generation: this.marker.generation, attachmentId,
      transportEpoch, channel, sequence, payloadDigest: digest(payload), requestUid };
    return { header: validate('frame', { ...header, mac: sign(this.key, channel, context(this.marker), header) }), payload };
  }
}

export class FrameVerifier {
  constructor(marker, rootKey, capacity = 4096) { this.marker = marker; this.key = rootKey; this.capacity = capacity; this.sequences = new Map(); this.rejectedFrames = 0; }
  accept(frame, expected) {
    try { return this.acceptFrame(frame, expected); } catch (error) { this.rejectedFrames++; throw error; }
  }
  acceptFrame(frame, expected) {
    if (!frame || Object.keys(frame).sort().join(',') !== 'header,payload') throw new Error('frame_invalid');
    const h = validate('frame', frame.header);
    if (!['responses', 'notifications', 'admission', 'probe'].includes(h.channel) || h.generation !== this.marker.generation ||
      h.payloadDigest !== digest(frame.payload) || !verify(this.key, h.channel, context(this.marker), unsigned(h), h.mac)) throw new Error('frame_invalid');
    if (h.attachmentId !== expected.attachmentId || h.transportEpoch !== expected.transportEpoch ||
      h.requestUid !== expected.requestUid || (h.channel === 'probe') !== (expected.channel === 'probe')) throw new Error('frame_owner_mismatch');
    const id = `${h.attachmentId}/${h.transportEpoch}/${h.channel}`;
    if (h.sequence <= (this.sequences.get(id) ?? 0)) throw new Error('sequence_replayed');
    if (!this.sequences.has(id) && this.sequences.size >= this.capacity) throw new Error('sequence_capacity');
    this.sequences.set(id, h.sequence);
    return frame.payload;
  }
}
