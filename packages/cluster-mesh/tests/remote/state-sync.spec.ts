// RM-C handshake and authority state sync (SPEC_EVOL_REMOTE_FASTLANE.md
// §5.5, §7.2, §7.7 Suites 1/6; WET-2.2 clauses 17 and 24): the clause-17
// challenge with an Ed25519 signature over the full challenge plus the
// node tuple (wrong signed bindings refused, single-use 60 s nonces,
// diagnostic-only clientTime), the clause-24 fingerprint encoding, the
// bounded `ready` lifecycle record, the transport-independent upgrade
// connection limits, the instance-bind signature rule, and the bounded
// authority image (state.begin/part/end with SHA-256 digest, canonical
// order, quota bounds, fail-closed staging and revoked-instance denial).
import { Buffer } from 'node:buffer';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { jcsCanonicalize } from '../../src/sessions/relay-wire.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import { trunkRecordJcsBytes } from '../../src/trunk/wire.js';
import {
  buildTrunkReady,
  checkTrunkUpgradeLimits,
  createTrunkLinkVerifier as createTrunkLinkVerifierRaw,
  type TrunkLinkVerifierOptions,
  negotiateTrunkProtocolVersion,
  rawEd25519PublicKey,
  signTrunkAuth,
  trunkEd25519Fingerprint,
  verifyTrunkInstanceBind,
} from '../../src/trunk/handshake.js';
import {
  TRUNK_STATE_MAX_GRANTS,
  TRUNK_STATE_MAX_PARTS,
  TRUNK_STATE_MAX_REVOCATIONS,
  buildTrunkAuthorityImage as buildTrunkAuthorityImageRaw,
  type TrunkAuthorityImageInput,
  buildTrunkStateActive,
  buildTrunkStateApplied,
  createTrunkActivationGate,
  createTrunkAuthorityStaging as createTrunkAuthorityStagingRaw,
  type TrunkAuthorityStagingOptions,
  type TrunkGrantEntry,
  type TrunkRevocationEntry,
} from '../../src/trunk/state-sync.js';
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';

// Explicit first s (§7.1) for image builds and a fresh hello direction
// per verifier, unless the test supplies its own sequencer.
const buildTrunkAuthorityImage = (
  input: Omit<TrunkAuthorityImageInput, 'firstS'> & Partial<Pick<TrunkAuthorityImageInput, 'firstS'>>,
) => buildTrunkAuthorityImageRaw({ firstS: 0, ...input });
const createTrunkLinkVerifier = (
  options: Omit<TrunkLinkVerifierOptions, 'sSequencer'> & Partial<Pick<TrunkLinkVerifierOptions, 'sSequencer'>>,
) => createTrunkLinkVerifierRaw({ sSequencer: createTrunkLinkSequencer(1), ...options });

// §7.2: the activation gate is mandatory on every trunk runtime surface, so
// a staging under test carries an explicitly open one unless it supplies
// its own (the closed-gate vector arms its own gate).
const openGate = () => {
  const gate = createTrunkActivationGate({ now: () => 0 });
  gate.activate();
  return gate;
};
const createTrunkAuthorityStaging = (options: Partial<TrunkAuthorityStagingOptions> = {}) =>
  createTrunkAuthorityStagingRaw({ activationGate: openGate(), ...options });

const T0 = '2025-06-01T12:00:00.000Z';
const NONCE = 'abcdefghijklmnopqrstuv'; // 22 base64url characters
const BINDING = {
  meshId: 'mesh-01',
  endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
  tenantId: 'tenant-01',
  nodeId: 'node-0001',
  enrolmentRef: 'enrol-0001',
};

const keypair = () => generateKeyPairSync('ed25519');
const rawOf = (pair: ReturnType<typeof keypair>): Uint8Array => rawEd25519PublicKey(pair.publicKey);

const authRecord = (core: Record<string, unknown>, sig: string): Record<string, unknown> => ({
  v: 1,
  t: 'auth',
  ch: 0,
  s: 0,
  ...core,
  sig,
});

const authCore = (
  challenge: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  nonce: challenge.nonce,
  meshId: challenge.meshId,
  endpoint: challenge.endpoint,
  tenantId: challenge.tenantId,
  serverTime: challenge.serverTime,
  nodeId: BINDING.nodeId,
  enrolmentRef: BINDING.enrolmentRef,
  protocolVersions: ['trunk/1'],
  clientMeta: { clientVersion: 'h2a/0.27.0', platform: 'linux', arch: 'x64' },
  clientTime: T0,
  ...overrides,
});

// Independent RFC 4648 base-32 (A-Z2-7, MSB first, no padding) over the
// first 10 SHA-256 bytes, grouped XXXX-XXXX-XXXX-XXXX.
const expectedFingerprint = (raw: Uint8Array): string => {
  const hash = createHash('sha256').update(Buffer.from(raw)).digest().subarray(0, 10);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...hash].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  let base = '';
  for (let i = 0; i < 16; i += 1) base += alphabet[Number.parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
  return `${base.slice(0, 4)}-${base.slice(4, 8)}-${base.slice(8, 12)}-${base.slice(12, 16)}`;
};

const revocation = (i: number): TrunkRevocationEntry => ({
  instanceId: `inst-${String(i).padStart(4, '0')}`,
  revokedAt: T0,
  revokedBy: 'user',
});

const grant = (i: number): TrunkGrantEntry => ({
  fromMeshId: `mesh-${String(Math.floor(i / 4)).padStart(2, '0')}`,
  fromTenantId: `tenant-${String(i % 4).padStart(2, '0')}`,
  resourceKinds: ['sessions.observe', 'sessions.operate'],
});

const sha256Hex = (parts: unknown[]): string => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(Buffer.from(jcsCanonicalize(part), 'utf8'));
  return hash.digest('hex');
};

describe('RM-C handshake: clause 17 challenge, signed binding and clause 24 fingerprint', () => {
  it('verifies an Ed25519 signature over the full challenge plus the node tuple and never checks clientTime', () => {
    const node = keypair();
    const verifier = createTrunkLinkVerifier({ publicKey: node.publicKey, now: () => new Date(T0) });
    const challenge = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    expect(validateTrunkRecord(challenge).ok).toBe(true);
    expect(challenge.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);

    const skewed = authCore(challenge, { clientTime: '2025-06-01T13:00:00.000Z' });
    const result = verifier.verifyAuth(authRecord(skewed, signTrunkAuth(node.privateKey, skewed)));
    expect(result).toEqual({
      ok: true,
      bindNonce: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
      protocolVersion: 'trunk/1',
    });
  });

  it('negotiates the highest common protocol version and refuses an unsupported one', () => {
    expect(negotiateTrunkProtocolVersion(['trunk/1', 'trunk/2'], ['trunk/2', 'trunk/3'])).toBe('trunk/2');
    expect(negotiateTrunkProtocolVersion(['trunk/1'], ['trunk/9'])).toBeNull();

    const node = keypair();
    const verifier = createTrunkLinkVerifier({
      publicKey: node.publicKey,
      now: () => new Date(T0),
      protocolVersions: ['trunk/2'],
    });
    const challenge = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    expect(challenge.protocolVersions).toEqual(['trunk/2']);
    const unsupported = authCore(challenge, { protocolVersions: ['trunk/1'] });
    expect(verifier.verifyAuth(authRecord(unsupported, signTrunkAuth(node.privateKey, unsupported)))).toEqual({
      ok: false,
      code: 'auth-unsupported-protocol-version',
    });

    const challenge2 = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    const supported = authCore(challenge2, { protocolVersions: ['trunk/9', 'trunk/2'] });
    expect(verifier.verifyAuth(authRecord(supported, signTrunkAuth(node.privateKey, supported)))).toMatchObject({
      ok: true,
      protocolVersion: 'trunk/2',
    });
  });

  it('refuses a wrong-key signature without lockout and replays to a second tenant or endpoint', () => {
    const node = keypair();
    const intruder = keypair();
    const verifier = createTrunkLinkVerifier({ publicKey: node.publicKey, now: () => new Date(T0) });
    const challenge = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    const core = authCore(challenge);
    expect(verifier.verifyAuth(authRecord(core, signTrunkAuth(intruder.privateKey, core)))).toEqual({
      ok: false,
      code: 'auth-bad-signature',
    });

    // A later valid proof is never locked out by the failed one.
    const fresh = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    const goodCore = authCore(fresh);
    expect(verifier.verifyAuth(authRecord(goodCore, signTrunkAuth(node.privateKey, goodCore))).ok).toBe(true);

    // A proof replayed against another tenant never binds: a proof signed
    // over tenant-01's tuple but carrying tenant-02's fresh challenge nonce
    // has a valid signature and is still refused.
    const other = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: 'tenant-02',
    });
    const crossCore = authCore(other, { tenantId: BINDING.tenantId });
    expect(verifier.verifyAuth(authRecord(crossCore, signTrunkAuth(node.privateKey, crossCore)))).toEqual({
      ok: false,
      code: 'auth-bad-challenge',
    });

    // Clause 17 verification order: a bad signature is named even when the
    // nonce is unknown — the signature check precedes the challenge check.
    const unknown = authCore({
      nonce: 'z'.repeat(22),
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
      serverTime: T0,
    });
    expect(verifier.verifyAuth(authRecord(unknown, signTrunkAuth(intruder.privateKey, unknown)))).toEqual({
      ok: false,
      code: 'auth-bad-signature',
    });

    // A malformed auth record (21-character nonce) is refused before
    // application even when its signature itself verifies.
    const malformed = authCore(challenge, { nonce: 'z'.repeat(21) });
    expect(verifier.verifyAuth(authRecord(malformed, signTrunkAuth(node.privateKey, malformed)))).toEqual({
      ok: false,
      code: 'auth-bad-signature',
    });
  });

  it('refuses unknown, reused, expired and tuple-mismatched challenges', () => {
    const node = keypair();
    const clock = { now: new Date(T0) };
    const verifier = createTrunkLinkVerifier({
      publicKey: node.publicKey,
      now: () => clock.now,
      challengeTtlMs: 60_000,
    });
    const challenge = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    const core = authCore(challenge);
    const sig = signTrunkAuth(node.privateKey, core);
    expect(verifier.verifyAuth(authRecord(core, sig))).toEqual({
      ok: true,
      bindNonce: expect.any(String),
      protocolVersion: 'trunk/1',
    });
    // Single-use nonce: replay of the same proof is refused.
    expect(verifier.verifyAuth(authRecord(core, sig))).toEqual({ ok: false, code: 'auth-bad-challenge' });

    // Expiry: a challenge issued at T0 expires 60 s + 1 ms later.
    const early = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    clock.now = new Date('2025-06-01T12:01:00.001Z');
    const lateCore = authCore(early);
    expect(verifier.verifyAuth(authRecord(lateCore, signTrunkAuth(node.privateKey, lateCore)))).toEqual({
      ok: false,
      code: 'auth-bad-challenge',
    });

    // A challenge issued at the current clock is inside its 60 s window.
    const inTime = verifier.issueChallenge({
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
    });
    const inTimeCore = authCore(inTime);
    expect(verifier.verifyAuth(authRecord(inTimeCore, signTrunkAuth(node.privateKey, inTimeCore))).ok).toBe(true);
  });

  it('encodes the clause-24 fingerprint from the raw key with an independent base-32 vector', () => {
    const fixedRaw = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) fixedRaw[i] = (i * 8 + 3) % 256;
    const fingerprint = trunkEd25519Fingerprint(fixedRaw);
    expect(fingerprint).toBe(expectedFingerprint(fixedRaw));
    expect(fingerprint).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(fingerprint).toHaveLength(19);

    const node = keypair();
    const raw = rawOf(node);
    expect(trunkEd25519Fingerprint(raw)).toBe(expectedFingerprint(raw));
    const other = keypair();
    expect(trunkEd25519Fingerprint(rawOf(other))).not.toBe(trunkEd25519Fingerprint(raw));
  });

  it('builds a bounded ready record with lifecycle bounds and refuses bad shapes', () => {
    const built = buildTrunkReady({
      linkGeneration: 1,
      serverTime: T0,
      bindNonce: NONCE,
      syncGeneration: 1,
      linkAuthExpiresAt: '2025-06-02T12:00:00.000Z',
      refreshExpiresAt: '2025-06-01T13:00:00.000Z',
      hardExpiresAt: '2025-08-30T12:00:00.000Z',
      stepUpRequired: false,
      expiryWarningDays: 7,
    }, 0);
    if (!built.ok) throw new Error('expected ready to build');
    expect(validateTrunkRecord(built.record).ok).toBe(true);
    expect(built.record).not.toHaveProperty('refreshGeneration');
    expect(built.record.stepUpRequired).toBe(false);

    const noWarning = buildTrunkReady({
      linkGeneration: 2,
      serverTime: T0,
      bindNonce: NONCE,
      syncGeneration: 1,
      linkAuthExpiresAt: '2025-06-02T12:00:00.000Z',
      refreshExpiresAt: '2025-06-01T13:00:00.000Z',
      hardExpiresAt: '2025-08-30T12:00:00.000Z',
      stepUpRequired: true,
    }, 1);
    if (!noWarning.ok) throw new Error('expected ready to build');
    expect(noWarning.record).not.toHaveProperty('expiryWarningDays');

    expect(
      buildTrunkReady({
        linkGeneration: 1,
        serverTime: T0,
        bindNonce: NONCE.slice(0, 21),
        syncGeneration: 1,
        linkAuthExpiresAt: '2025-06-02T12:00:00.000Z',
        refreshExpiresAt: '2025-06-01T13:00:00.000Z',
        hardExpiresAt: '2025-08-30T12:00:00.000Z',
        stepUpRequired: false,
      }, 2).ok,
    ).toBe(false);
    expect(
      buildTrunkReady({
        linkGeneration: 1,
        serverTime: T0,
        bindNonce: NONCE,
        syncGeneration: 1,
        linkAuthExpiresAt: '2025-06-02T12:00:00.000Z',
        refreshExpiresAt: '2025-06-01T13:00:00.000Z',
        hardExpiresAt: '2025-08-30T12:00:00.000Z',
        stepUpRequired: false,
        // zero refreshGeneration: the field must not exist on the wire
        refreshGeneration: 1,
      } as never, 3).ok,
    ).toBe(false);
  });

  it('checks the §5.5 transport-independent upgrade connection limits', () => {
    expect(checkTrunkUpgradeLimits({ maxMessageBytes: 32_772, perMessageDeflate: false })).toEqual({ ok: true });
    expect(checkTrunkUpgradeLimits({ maxMessageBytes: 32_771, perMessageDeflate: false })).toEqual({
      ok: false,
      code: 'upgrade-limits-violation',
    });
    expect(checkTrunkUpgradeLimits({ maxMessageBytes: 32_772, perMessageDeflate: true })).toEqual({
      ok: false,
      code: 'upgrade-limits-violation',
    });
  });

  it('verifies an instance bind signature only over the full link tuple and the instance key', () => {
    const node = keypair();
    const instance = keypair();
    const context = {
      meshId: BINDING.meshId,
      endpoint: BINDING.endpoint,
      tenantId: BINDING.tenantId,
      enrolmentRef: BINDING.enrolmentRef,
      nodeId: BINDING.nodeId,
    };
    const instancePublicKey = Buffer.from(rawOf(instance)).toString('base64');
    const bindCore = {
      ...context,
      instanceId: 'inst-0001',
      instancePublicKey,
      bindNonce: NONCE,
    };
    const sig = (pair: ReturnType<typeof keypair>) =>
      sign(null, Buffer.from(jcsCanonicalize(bindCore), 'utf8'), pair.privateKey).toString('base64');
    const bindRecord = {
      v: 1,
      t: 'instance.bind',
      ch: 0,
      s: 3,
      instanceId: 'inst-0001',
      instancePublicKey,
      instanceFingerprint: trunkEd25519Fingerprint(rawOf(instance)),
      bindNonce: NONCE,
      sig: sig(instance),
    };
    expect(verifyTrunkInstanceBind(bindRecord, context, rawOf(instance))).toBe(true);
    // A signature over a second tenant never binds this record.
    expect(
      verifyTrunkInstanceBind(bindRecord, { ...context, tenantId: 'tenant-02' }, rawOf(instance)),
    ).toBe(false);
    // A signature by the node key alone never binds.
    const nodeSigned = { ...bindRecord, sig: sig(node) };
    expect(verifyTrunkInstanceBind(nodeSigned, context, rawOf(instance))).toBe(false);
    // A tampered bindNonce invalidates the signature.
    expect(
      verifyTrunkInstanceBind({ ...bindRecord, bindNonce: 'vutsrqponmlkjihgfedcba' }, context, rawOf(instance)),
    ).toBe(false);
    // An asserted key other than the enrolled instance key never binds,
    // even though the fingerprint would then match the assertion.
    expect(
      verifyTrunkInstanceBind(
        { ...bindRecord, instancePublicKey: Buffer.from(rawOf(node)).toString('base64'), instanceFingerprint: trunkEd25519Fingerprint(rawOf(node)) },
        context,
        rawOf(instance),
      ),
    ).toBe(false);
    // A stale or mismatched instanceFingerprint never binds.
    expect(
      verifyTrunkInstanceBind(
        { ...bindRecord, instanceFingerprint: trunkEd25519Fingerprint(rawOf(node)) },
        context,
        rawOf(instance),
      ),
    ).toBe(false);
  });
});

describe('RM-C authority sync: bounded state images (Suites 1 and 6)', () => {
  it('builds and applies a multi-record image with revocations and grants, denying a revoked instance', () => {
    const built = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 7,
      revocations: [revocation(2), revocation(0)],
      grants: [grant(1), grant(0)],
    });
    if (!built.ok) throw new Error('expected image to build');
    expect(built.partCount).toBe(2);
    expect(built.records).toHaveLength(4);
    const [begin, revPart, grantPart, end] = built.records as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(begin).toMatchObject({
      t: 'state.begin',
      ch: 0,
      syncGeneration: 1,
      stateRevision: 7,
      revocationCount: 2,
      grantCount: 2,
      partCount: 2,
    });
    expect(revPart.kind).toBe('revocations');
    expect((revPart.entries as TrunkRevocationEntry[]).map((entry) => entry.instanceId)).toEqual([
      'inst-0000',
      'inst-0002',
    ]);
    expect(grantPart.part).toBe(1);
    expect(grantPart.kind).toBe('grants');
    expect(end.imageSha256).toBe(sha256Hex([begin, revPart, grantPart]));
    for (const record of built.records) expect(validateTrunkRecord(record).ok).toBe(true);

    const staging = createTrunkAuthorityStaging();
    expect(staging.instanceActAllowed('inst-0000')).toBe(false); // no image, no authority
    expect(staging.appliedRevision()).toBeNull();
    for (const record of built.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.appliedRevision()).toBe(7);
    const active = staging.activeImage();
    expect(active).toMatchObject({ syncGeneration: 1, stateRevision: 7, imageSha256: end.imageSha256 });
    expect(active?.revocations).toHaveLength(2);
    expect(active?.grants).toHaveLength(2);
    expect(staging.instanceActAllowed('inst-0000')).toBe(false); // revoked
    expect(staging.instanceActAllowed('inst-9999')).toBe(true);

    const applied = buildTrunkStateApplied(active!, 10);
    const activeRecord = buildTrunkStateActive(active!, 11);
    expect(validateTrunkRecord(applied).ok).toBe(true);
    expect(validateTrunkRecord(activeRecord).ok).toBe(true);
    expect(applied).toMatchObject({ t: 'state.applied', syncGeneration: 1, stateRevision: 7 });
    expect(activeRecord).toMatchObject({ t: 'state.active', syncGeneration: 1, stateRevision: 7 });
  });

  it('applies an empty image as begin plus end and still acknowledges it', () => {
    const built = buildTrunkAuthorityImage({ syncGeneration: 1, stateRevision: 0, revocations: [], grants: [] });
    if (!built.ok) throw new Error('expected empty image to build');
    expect(built.records).toHaveLength(2);
    expect(built.partCount).toBe(0);
    const staging = createTrunkAuthorityStaging();
    for (const record of built.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.activeImage()?.revocations).toEqual([]);
    expect(staging.activeImage()?.grants).toEqual([]);
    expect(staging.instanceActAllowed('inst-0001')).toBe(true);
  });

  it('applies the maximum 4096-revocation and 256-grant image inside the wire guard and refuses over quota', () => {
    const revocations = Array.from({ length: TRUNK_STATE_MAX_REVOCATIONS }, (_, i) => revocation(i));
    const grants = Array.from({ length: TRUNK_STATE_MAX_GRANTS }, (_, i) => grant(i));
    const built = buildTrunkAuthorityImage({ syncGeneration: 1, stateRevision: 3, revocations, grants });
    if (!built.ok) throw new Error('expected maximum image to build');
    expect(built.partCount).toBe(TRUNK_STATE_MAX_PARTS);
    expect(built.records).toHaveLength(TRUNK_STATE_MAX_PARTS + 2);
    for (const record of built.records) {
      expect(validateTrunkRecord(record).ok).toBe(true);
      expect(trunkRecordJcsBytes(record).length).toBeLessThanOrEqual(8192);
    }
    const staging = createTrunkAuthorityStaging();
    for (const record of built.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.activeImage()?.revocations).toHaveLength(TRUNK_STATE_MAX_REVOCATIONS);
    expect(staging.activeImage()?.grants).toHaveLength(TRUNK_STATE_MAX_GRANTS);

    // Quota refusal without any state change.
    expect(
      buildTrunkAuthorityImage({
        syncGeneration: 2,
        stateRevision: 4,
        revocations: [...revocations, revocation(TRUNK_STATE_MAX_REVOCATIONS)],
        grants,
      }),
    ).toEqual({ ok: false, code: 'sync-state-too-large' });
    expect(
      buildTrunkAuthorityImage({
        syncGeneration: 2,
        stateRevision: 4,
        revocations,
        grants: [...grants, grant(TRUNK_STATE_MAX_GRANTS)],
      }),
    ).toEqual({ ok: false, code: 'sync-state-too-large' });
    expect(staging.appliedRevision()).toBe(3);
  });

  it('fails closed on skipped, duplicate, reordered, tampered and over-limit pages', () => {
    const staging = createTrunkAuthorityStaging();
    const good = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 5,
      revocations: [revocation(0), revocation(1)],
      grants: [grant(0)],
    });
    if (!good.ok) throw new Error('expected build');
    const [begin, revPart, grantPart, end] = good.records as Record<string, unknown>[];

    // Skipped part: the grant part cannot arrive before part 0.
    expect(staging.stage(begin).ok).toBe(true);
    expect(staging.stage(grantPart)).toEqual({ ok: false, code: 'sync-state-invalid' });

    // Duplicate part 0.
    const fresh = createTrunkAuthorityStaging();
    expect(fresh.stage(begin).ok).toBe(true);
    expect(fresh.stage(revPart).ok).toBe(true);
    expect(fresh.stage(revPart)).toEqual({ ok: false, code: 'sync-state-invalid' });

    // Grants before the revocation pages are complete.
    const swapped = createTrunkAuthorityStaging();
    expect(swapped.stage(begin).ok).toBe(true);
    expect(swapped.stage({ ...grantPart, part: 0 })).toEqual({ ok: false, code: 'sync-state-invalid' });

    // Wrong generation inside one image.
    const mismatched = createTrunkAuthorityStaging();
    expect(mismatched.stage(begin).ok).toBe(true);
    expect(mismatched.stage({ ...revPart, syncGeneration: 2 })).toEqual({ ok: false, code: 'sync-state-invalid' });

    // Tampered digest and an over-limit begin fail closed.
    const tampered = createTrunkAuthorityStaging();
    expect(tampered.stage(begin).ok).toBe(true);
    expect(tampered.stage(revPart).ok).toBe(true);
    expect(tampered.stage(grantPart).ok).toBe(true);
    expect(tampered.stage({ ...end, imageSha256: '0'.repeat(64) })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(
      tampered.stage({ ...begin, revocationCount: TRUNK_STATE_MAX_REVOCATIONS + 1 }),
    ).toEqual({ ok: false, code: 'sync-state-invalid' });

    // A fail-closed staging still accepts a later fresh full image.
    const recovery = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 6,
      revocations: [revocation(0)],
      grants: [],
    });
    if (!recovery.ok) throw new Error('expected build');
    for (const record of recovery.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.appliedRevision()).toBe(6);
  });

  it('refuses a cross-part ordering violation inside one image', () => {
    const staging = createTrunkAuthorityStaging();
    const begin = {
      v: 1,
      t: 'state.begin',
      ch: 0,
      s: 0,
      syncGeneration: 1,
      stateRevision: 4,
      revocationCount: 32,
      grantCount: 0,
      partCount: 2,
    };
    const entry = (i: number): TrunkRevocationEntry => ({
      instanceId: `inst-${String(i).padStart(4, '0')}`,
      revokedAt: T0,
      revokedBy: 'user',
    });
    const part = (index: number, entries: TrunkRevocationEntry[]): Record<string, unknown> => ({
      v: 1,
      t: 'state.part',
      ch: 0,
      s: 1 + index,
      syncGeneration: 1,
      part: index,
      kind: 'revocations',
      entries,
    });
    expect(staging.stage(begin).ok).toBe(true);
    expect(staging.stage(part(0, Array.from({ length: 16 }, (_, i) => entry(i)))).ok).toBe(true);
    // Part 1 is ascending inside itself but starts before part 0's last
    // entry: the canonical order of the complete image is broken.
    expect(staging.stage(part(1, Array.from({ length: 16 }, (_, i) => entry(i + 5))))).toEqual({
      ok: false,
      code: 'sync-state-invalid',
    });
    expect(staging.appliedRevision()).toBeNull();
  });

  it('refuses stale revisions, discards interrupted staging and preserves sibling authority', () => {
    const staging = createTrunkAuthorityStaging();
    const first = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 9,
      revocations: [revocation(0)],
      grants: [grant(0)],
    });
    if (!first.ok) throw new Error('expected build');
    for (const record of first.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.activeGeneration()).toBe(1);

    // Stale revision during refresh: an older image is refused at its end
    // (revision monotonicity is checked against the durable floor there).
    const stale = buildTrunkAuthorityImage({
      syncGeneration: 2,
      stateRevision: 8,
      revocations: [revocation(1)],
      grants: [],
    });
    if (!stale.ok) throw new Error('expected build');
    for (const record of stale.records.slice(0, -1)) expect(staging.stage(record).ok).toBe(true);
    expect(staging.stage(stale.records[stale.records.length - 1] as Record<string, unknown>)).toEqual({
      ok: false,
      code: 'sync-state-invalid',
    });
    expect(staging.appliedRevision()).toBe(9);

    // Interrupt before end: a fresh begin discards the incomplete staging.
    const interrupted = buildTrunkAuthorityImage({
      syncGeneration: 2,
      stateRevision: 10,
      revocations: [revocation(1), revocation(2)],
      grants: [],
    });
    if (!interrupted.ok) throw new Error('expected build');
    expect(staging.stage(interrupted.records[0] as Record<string, unknown>).ok).toBe(true);
    expect(staging.stage(interrupted.records[1] as Record<string, unknown>).ok).toBe(true);
    const replacement = buildTrunkAuthorityImage({
      syncGeneration: 3,
      stateRevision: 10,
      revocations: [revocation(1)],
      grants: [grant(1)],
    });
    if (!replacement.ok) throw new Error('expected build');
    for (const record of replacement.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.appliedRevision()).toBe(10);
    expect(staging.activeGeneration()).toBe(3);
    expect(staging.instanceActAllowed('inst-0001')).toBe(false);
    expect(staging.instanceActAllowed('inst-0002')).toBe(true);

    // A corrupted sibling staging never disturbs another attachment.
    const sibling = createTrunkAuthorityStaging();
    expect(sibling.stage({ v: 1, t: 'state.part', ch: 0, s: 0 }).ok).toBe(false);
    const independent = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 1,
      revocations: [],
      grants: [grant(2)],
    });
    if (!independent.ok) throw new Error('expected build');
    for (const record of independent.records) expect(sibling.stage(record).ok).toBe(true);
    expect(sibling.appliedRevision()).toBe(1);
    expect(staging.appliedRevision()).toBe(10);
  });

  it('accepts syncGeneration 1 again after reset on a new link while keeping revision monotonicity at end', () => {
    const staging = createTrunkAuthorityStaging();
    const first = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 9,
      revocations: [revocation(0)],
      grants: [],
    });
    if (!first.ok) throw new Error('expected build');
    for (const record of first.records) expect(staging.stage(record).ok).toBe(true);

    // Reconnect: a new link starts again at syncGeneration 1 (§7.2). The
    // retired link grants no authority until the fresh image applies.
    staging.reset();
    expect(staging.activeImage()).toBeNull();
    expect(staging.instanceActAllowed('inst-9999')).toBe(false);
    const fresh = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 10,
      revocations: [revocation(1)],
      grants: [],
    });
    if (!fresh.ok) throw new Error('expected build');
    for (const record of fresh.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.appliedRevision()).toBe(10);
    expect(staging.instanceActAllowed('inst-0001')).toBe(false);

    // On the same link, a repeated generation is still refused.
    const repeated = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 11,
      revocations: [],
      grants: [],
    });
    if (!repeated.ok) throw new Error('expected build');
    expect(staging.stage(repeated.records[0] as Record<string, unknown>)).toEqual({
      ok: false,
      code: 'sync-state-invalid',
    });

    // Revision monotonicity survives the reset and is enforced at end.
    staging.reset();
    const stale = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 9,
      revocations: [revocation(0)],
      grants: [],
    });
    if (!stale.ok) throw new Error('expected build');
    for (const record of stale.records.slice(0, -1)) expect(staging.stage(record).ok).toBe(true);
    expect(staging.stage(stale.records[stale.records.length - 1] as Record<string, unknown>)).toEqual({
      ok: false,
      code: 'sync-state-invalid',
    });
    expect(staging.appliedRevision()).toBe(10);
  });

  it('keeps every gated surface closed until activation inside the 15 s deadline', () => {
    let nowMs = 0;
    const gate = createTrunkActivationGate({ now: () => nowMs });
    expect(gate.isOpen()).toBe(false);
    expect(gate.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
    gate.arm();
    nowMs = 14_999;
    expect(gate.activate()).toBe(true);
    expect(gate.isOpen()).toBe(true);
    expect(gate.assertOpen()).toEqual({ ok: true });

    const late = createTrunkActivationGate({ now: () => nowMs });
    nowMs = 0;
    late.arm();
    nowMs = 15_001;
    expect(late.expired()).toBe(true);
    expect(late.activate()).toBe(false);
    expect(late.isOpen()).toBe(false);
    expect(late.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });

  it('requires the trunk activation gate: authority staging is never opt-in', () => {
    // §7.2: an ungated default would let an instance act before
    // state.active, so construction without the gate is refused outright.
    expect(() => createTrunkAuthorityStagingRaw({} as never)).toThrow(TypeError);
  });

  it('wires the activation gate into the authority surface until state.active', () => {
    let nowMs = 0;
    const gate = createTrunkActivationGate({ now: () => nowMs });
    gate.arm();
    const staging = createTrunkAuthorityStaging({ activationGate: gate });
    const image = buildTrunkAuthorityImage({ syncGeneration: 1, stateRevision: 1, revocations: [revocation(0)], grants: [] });
    if (!image.ok) throw new Error('expected build');
    for (const record of image.records) expect(staging.stage(record).ok).toBe(true);
    // Applied is not active: no instance acts until the gate opens (§7.2).
    expect(staging.instanceActAllowed('inst-9999')).toBe(false);
    expect(gate.activate()).toBe(true);
    nowMs = 999_999;
    expect(gate.isOpen()).toBe(true);
    expect(staging.instanceActAllowed('inst-9999')).toBe(true);
    expect(staging.instanceActAllowed('inst-0000')).toBe(false);
    // §7.5/I8: discarding the staging is receiver-local. It never re-closes
    // the link-wide predicate, which the link owner alone transitions, so the
    // gate stays open while the staging itself grants no authority.
    staging.reset();
    expect(gate.isOpen()).toBe(true);
    expect(gate.assertOpen()).toEqual({ ok: true });
    expect(staging.instanceActAllowed('inst-9999')).toBe(false);
  });

  it('reports the internal pending image across begin, refusal, end and reset', () => {
    const staging = createTrunkAuthorityStaging();
    expect(staging.hasPending()).toBe(false);
    const image = buildTrunkAuthorityImage({ syncGeneration: 1, stateRevision: 1, revocations: [revocation(0)], grants: [] });
    if (!image.ok) throw new Error('expected build');
    expect(staging.stage(image.records[0]).ok).toBe(true);
    expect(staging.hasPending()).toBe(true);
    // A refused part discards the pending image without the preserve flag.
    expect(staging.stage({ ...image.records[1], part: 7 }).ok).toBe(false);
    expect(staging.hasPending()).toBe(false);
    const retry = buildTrunkAuthorityImage({ syncGeneration: 2, stateRevision: 1, revocations: [revocation(0)], grants: [] });
    if (!retry.ok) throw new Error('expected build');
    for (const record of retry.records) expect(staging.stage(record).ok).toBe(true);
    expect(staging.hasPending()).toBe(false);
    expect(staging.activeImage()).not.toBeNull();
    staging.reset();
    expect(staging.hasPending()).toBe(false);

    const preserved = createTrunkAuthorityStaging({ preservePendingOnRefusal: true });
    const held = buildTrunkAuthorityImage({ syncGeneration: 1, stateRevision: 2, revocations: [revocation(0)], grants: [] });
    if (!held.ok) throw new Error('expected build');
    expect(preserved.stage(held.records[0]).ok).toBe(true);
    expect(preserved.stage({ ...held.records[1], part: 7 }).ok).toBe(false);
    expect(preserved.hasPending()).toBe(true);
    preserved.reset();
    expect(preserved.hasPending()).toBe(false);
  });

  it('allocates s link-wide from one sequencer across ready, image and state records', () => {
    const seq = createTrunkLinkSequencer(1);
    const ready = buildTrunkReady({
      linkGeneration: 1,
      serverTime: T0,
      bindNonce: NONCE,
      syncGeneration: 1,
      linkAuthExpiresAt: '2025-06-02T12:00:00.000Z',
      refreshExpiresAt: '2025-06-01T13:00:00.000Z',
      hardExpiresAt: '2025-08-30T12:00:00.000Z',
      stepUpRequired: false,
    }, seq);
    if (!ready.ok) throw new Error('expected ready to build');
    expect(ready.record.s).toBe(0);
    const image = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 3,
      revocations: [revocation(0)],
      grants: [],
      firstS: seq,
    });
    if (!image.ok) throw new Error('expected image to build');
    expect(image.records.map((record) => record.s)).toEqual([1, 2, 3]);
    const active = { syncGeneration: 1, stateRevision: 3, imageSha256: image.imageSha256, revocations: [], grants: [] };
    expect(buildTrunkStateApplied(active, seq).s).toBe(4);
    expect(buildTrunkStateActive(active, seq).s).toBe(5);
    expect(seq.observe(5)).toBe(false); // repeated s
    expect(seq.observe(7)).toBe(false); // gapped s
    expect(seq.observe(6)).toBe(true);
  });

  it('requires an explicit s source: no builder or verifier silently defaults to 0', () => {
    // REVIEW-r5 §3: the missing-firstS guard is pinned by type and by message.
    let imageError: unknown;
    try {
      buildTrunkAuthorityImageRaw({
        syncGeneration: 1, stateRevision: 0, revocations: [], grants: [],
      } as never);
    } catch (error) {
      imageError = error;
    }
    expect(imageError).toBeInstanceOf(TypeError);
    expect((imageError as Error).message).toMatch(/explicit firstS/);
    const node = keypair();
    expect(() => createTrunkLinkVerifierRaw({ publicKey: node.publicKey } as never)).toThrow(TypeError);
  });
});
