// RM-C enrolment lifecycle wire (SPEC_EVOL_REMOTE_FASTLANE.md §7.2, §7.7
// Suite 7; WET-2.2 clauses 17, 24 and 25): the channel-0 enrol.lifecycle
// record (zero reenrol-required kind), ping/pong probeId? at exactly 22
// base64url characters (21/23-char and padded forms refused), the
// deterministic clientFamily extraction of the auth clientMeta tuple, the
// non-browser header guard of the enrolment routes, the refused-step-up-
// required terminal control state, the revoked wire shape with unknown
// reasons refused and the pre-ready enrolment-refresh-expired refusal, the
// bounded ready lifecycle scalars with serverTime (zero refreshGeneration),
// the canonical JCS-framed refreshNonce HMAC, and byte-identical Ed25519
// JCS signing/verification parity for the HTTPS refresh (diagnostic-only
// clientTime: ±1 h skew passes, freshness is the single-use nonce, zero
// auth-clock-skew code).
import { Buffer } from 'node:buffer';
import { createHmac, generateKeyPairSync, verify as edVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { jcsCanonicalize } from '../../src/sessions/relay-wire.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import { trunkRecordJcsBytes } from '../../src/trunk/wire.js';
import { buildTrunkReady } from '../../src/trunk/handshake.js';
import {
  TRUNK_REFRESH_NONCE_TTL_MS,
  TRUNK_REFRESH_NONCE_VERSION,
  buildTrunkEnrolLifecycle,
  buildTrunkPing,
  buildTrunkPong,
  createTrunkRefreshVerifier,
  signTrunkEnrolRefresh,
  trunkClientFamily,
  trunkNonBrowserHeaderViolation,
} from '../../src/trunk/lifecycle.js';

const T0 = '2025-06-01T12:00:00.000Z';
const HARD_EXPIRES = '2025-08-30T12:00:00.000Z';
const PROBE = 'abcdefghijklmnopqrstuv'; // 22 base64url characters

const okOnWire = (record: Record<string, unknown>): void => {
  const check = validateTrunkRecord(record);
  if (!check.ok) throw new Error(`expected record to validate: ${JSON.stringify(check)}`);
  expect(trunkRecordJcsBytes(record).length).toBeLessThanOrEqual(8192);
};

describe('RM-C enrolment lifecycle wire records (Suite 7)', () => {
  it('builds the four legal enrol.lifecycle kinds and refuses the removed reenrol-required kind', () => {
    const warning = buildTrunkEnrolLifecycle(
      'expiry-warning',
      { hardExpiresAt: HARD_EXPIRES, daysRemaining: 7 },
      3,
    );
    if (!warning.ok) throw new Error('expected expiry-warning to build');
    okOnWire(warning.record);
    const stepUp = buildTrunkEnrolLifecycle(
      'step-up-required',
      { hardExpiresAt: HARD_EXPIRES, reason: 'client.meta_change' },
      4,
    );
    if (!stepUp.ok) throw new Error('expected step-up-required to build');
    okOnWire(stepUp.record);
    const cleared = buildTrunkEnrolLifecycle('step-up-cleared', { hardExpiresAt: HARD_EXPIRES }, 5);
    if (!cleared.ok) throw new Error('expected step-up-cleared to build');
    okOnWire(cleared.record);
    const hardExpired = buildTrunkEnrolLifecycle('hard-expired', { hardExpiresAt: HARD_EXPIRES }, 6);
    if (!hardExpired.ok) throw new Error('expected hard-expired to build');
    okOnWire(hardExpired.record);

    // Zero reenrol-required kind exists in this contract: the builder and
    // the closed schema both refuse it.
    expect(
      buildTrunkEnrolLifecycle('reenrol-required' as never, { hardExpiresAt: HARD_EXPIRES }, 7).ok,
    ).toBe(false);
    expect(
      validateTrunkRecord({
        v: 1,
        t: 'enrol.lifecycle',
        ch: 0,
        s: 7,
        kind: 'reenrol-required',
        hardExpiresAt: HARD_EXPIRES,
      }).ok,
    ).toBe(false);
  });

  it('builds ping/pong with an optional 22-char probeId and refuses 21/23-char and padded forms', () => {
    const routine = buildTrunkPing(1);
    if (!routine.ok) throw new Error('expected routine ping to build');
    expect(routine.record).toEqual({ v: 1, t: 'ping', ch: 0, s: 1 });
    okOnWire(routine.record);
    okOnWire(buildTrunkPong(2).ok ? buildTrunkPong(2).record : (() => { throw new Error('pong'); })());

    const probe = buildTrunkPing(3, PROBE);
    if (!probe.ok) throw new Error('expected probe ping to build');
    okOnWire(probe.record);
    expect(probe.record.probeId).toBe(PROBE);
    // The pong echoes the probeId verbatim.
    const pong = buildTrunkPong(4, PROBE);
    if (!pong.ok) throw new Error('expected pong to build');
    okOnWire(pong.record);
    expect(pong.record.probeId).toBe(PROBE);

    const badProbeIds = [PROBE.slice(0, 21), `${PROBE}x`, `${PROBE.slice(0, 21)}=`, `${PROBE}=`];
    for (const bad of badProbeIds) {
      expect(buildTrunkPing(5, bad).ok).toBe(false);
      expect(buildTrunkPong(5, bad).ok).toBe(false);
      expect(
        validateTrunkRecord({ v: 1, t: 'ping', ch: 0, s: 5, probeId: bad }).ok,
      ).toBe(false);
      expect(
        validateTrunkRecord({ v: 1, t: 'pong', ch: 0, s: 5, probeId: bad }).ok,
      ).toBe(false);
    }
  });

  it('carries refused-step-up-required on the terminal control state inside the wire guard', () => {
    okOnWire({
      v: 1,
      t: 'term.ctl.state',
      ch: 2,
      s: 9,
      sid: 'sess-0001',
      state: 'refused-step-up-required',
    });
    // granted carries its lease triple; a bare granted is refused.
    expect(
      validateTrunkRecord({ v: 1, t: 'term.ctl.state', ch: 2, s: 9, sid: 'sess-0001', state: 'granted' }).ok,
    ).toBe(false);
  });

  it('shapes revoked with only the two legal reasons and the pre-ready refresh-window refusal', () => {
    okOnWire({ v: 1, t: 'revoked', ch: 0, s: 2, reason: 'proven-custody' });
    okOnWire({ v: 1, t: 'revoked', ch: 0, s: 3, reason: 'revoked' });
    expect(
      validateTrunkRecord({ v: 1, t: 'revoked', ch: 0, s: 4, reason: 'anomaly' }).ok,
    ).toBe(false);
    okOnWire({ v: 1, t: 'err', ch: 0, s: 5, code: 'enrolment-refresh-expired', retryable: false });
  });

  it('extracts clientFamily deterministically before the first dot', () => {
    expect(trunkClientFamily('h2a/0.27.0')).toBe('h2a/0');
    expect(trunkClientFamily('h2a')).toBe('h2a');
    expect(trunkClientFamily('1.2.3-beta.4')).toBe('1');
    expect(trunkClientFamily('')).toBe('');
  });

  it('bounds the ready lifecycle scalars with serverTime and zero refreshGeneration', () => {
    const built = buildTrunkReady({
      linkGeneration: 4,
      serverTime: T0,
      bindNonce: PROBE,
      syncGeneration: 1,
      linkAuthExpiresAt: '2025-06-02T12:00:00.000Z',
      refreshExpiresAt: '2025-06-15T12:00:00.000Z',
      hardExpiresAt: HARD_EXPIRES,
      stepUpRequired: false,
      expiryWarningDays: 14,
    }, 0);
    if (!built.ok) throw new Error('expected ready to build');
    okOnWire(built.record);
    expect(built.record).not.toHaveProperty('refreshGeneration');
    expect(built.record.serverTime).toBe(T0);
  });

  it('rejects Cookie or Origin headers on the non-browser enrolment routes', () => {
    expect(trunkNonBrowserHeaderViolation({})).toBeNull();
    expect(trunkNonBrowserHeaderViolation({ 'user-agent': 'h2a/0.27.0' })).toBeNull();
    expect(trunkNonBrowserHeaderViolation({ cookie: 'session=abc' })).toBe(
      'non-browser-header-forbidden',
    );
    expect(trunkNonBrowserHeaderViolation({ Cookie: '' })).toBe(
      'non-browser-header-forbidden',
    );
    expect(trunkNonBrowserHeaderViolation({ origin: 'https://remote.sent-tech.ca' })).toBe(
      'non-browser-header-forbidden',
    );
    expect(trunkNonBrowserHeaderViolation({ ORIGIN: 'null' })).toBe(
      'non-browser-header-forbidden',
    );
  });
});

describe('RM-C HTTPS refresh proof-of-possession parity (clause 25, Suite 7)', () => {
  const keypair = () => generateKeyPairSync('ed25519');
  const KEY = Buffer.from('remote-test-refresh-nonce-key', 'utf8');
  const TUPLE = {
    meshId: 'mesh-01',
    endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
    tenantId: 'tenant-01',
    enrolmentRef: 'enrol-0001',
    nodeId: 'node-0001',
  };
  const CLIENT_META = { clientVersion: 'h2a/0.27.0', platform: 'linux', arch: 'x64' };

  const clock = (start: string) => {
    const state = { now: new Date(start) };
    return {
      now: () => state.now,
      advance: (ms: number) => {
        state.now = new Date(state.now.getTime() + ms);
      },
    };
  };

  const signedRequest = (
    verifier: ReturnType<typeof createTrunkRefreshVerifier>,
    privateKey: ReturnType<typeof keypair>['privateKey'],
    tuple: Record<string, unknown>,
    challenge: { refreshNonce: string },
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => {
    const request = {
      ...tuple,
      refreshNonce: challenge.refreshNonce,
      clientMeta: CLIENT_META,
      clientTime: T0,
      ...overrides,
    };
    const core = { action: 'enrol.refresh', ...request };
    return { ...request, sig: signTrunkEnrolRefresh(privateKey, core) };
  };

  it('seals the refreshNonce HMAC over the canonical JCS array framing', () => {
    const tick = clock(T0);
    const verifier = createTrunkRefreshVerifier({ refreshNonceKey: KEY, now: tick.now });
    const challenge = verifier.issueChallenge(TUPLE);
    expect(challenge.serverTime).toBe(T0);
    expect(challenge.expiresAt).toBe(
      new Date(new Date(T0).getTime() + TRUNK_REFRESH_NONCE_TTL_MS).toISOString(),
    );
    const [id, issuedAt, tag] = challenge.refreshNonce.split('.');
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(issuedAt).toMatch(/^\d+$/);
    // Independent recomputation of the clause-25 HMAC: SHA-256 over the
    // UTF-8 bytes of the JCS array, base64url, no padding.
    const expectedTag = createHmac('sha256', KEY)
      .update(
        Buffer.from(
          jcsCanonicalize([
            TRUNK_REFRESH_NONCE_VERSION,
            TUPLE.meshId,
            TUPLE.endpoint,
            TUPLE.tenantId,
            TUPLE.enrolmentRef,
            TUPLE.nodeId,
            id,
            Number(issuedAt),
          ]),
          'utf8',
        ),
      )
      .digest('base64url');
    expect(tag).toBe(expectedTag);
  });

  it('signs and verifies byte-identically, with ±1 h clientTime skew passing and serverTime returned', () => {
    const node = keypair();
    const tick = clock(T0);
    const verifier = createTrunkRefreshVerifier({ refreshNonceKey: KEY, now: tick.now });
    for (const skew of ['2025-06-01T11:00:00.000Z', '2025-06-01T13:00:00.000Z']) {
      const challenge = verifier.issueChallenge(TUPLE);
      const core = {
        action: 'enrol.refresh',
        ...TUPLE,
        refreshNonce: challenge.refreshNonce,
        clientMeta: CLIENT_META,
        clientTime: skew,
      };
      const request = {
        ...TUPLE,
        refreshNonce: challenge.refreshNonce,
        clientMeta: CLIENT_META,
        clientTime: skew,
        sig: signTrunkEnrolRefresh(node.privateKey, core),
      };
      expect(verifier.verify(request, node.publicKey)).toEqual({ ok: true, serverTime: T0 });
      // Parity: the verifier's canonical framing is the client's signed
      // JCS form, checked with an independent verification call.
      expect(
        edVerify(
          null,
          Buffer.from(jcsCanonicalize(core), 'utf8'),
          node.publicKey,
          Buffer.from(request.sig as string, 'base64'),
        ),
      ).toBe(true);
    }
  });

  it('refuses tampered, expired, replayed and cross-tuple refreshNonce values with refresh-nonce-invalid', () => {
    const node = keypair();
    const tick = clock(T0);
    const verifier = createTrunkRefreshVerifier({ refreshNonceKey: KEY, now: tick.now });

    // Tampered tag: flipping the final HMAC character breaks the seal.
    const challenge = verifier.issueChallenge(TUPLE);
    const parts = challenge.refreshNonce.split('.');
    const flipped = `${parts[0]}.${parts[1]}.${(parts[2] as string).slice(0, -1)}${(parts[2] as string).endsWith('A') ? 'B' : 'A'}`;
    const tampered = signedRequest(verifier, node.privateKey, TUPLE, {
      refreshNonce: flipped,
    });
    expect(verifier.verify(tampered, node.publicKey)).toEqual({
      ok: false,
      code: 'refresh-nonce-invalid',
    });

    // Expired: a fresh challenge dies at TTL + 1 ms while its proof is valid.
    const late = verifier.issueChallenge(TUPLE);
    tick.advance(TRUNK_REFRESH_NONCE_TTL_MS + 1);
    const lateRequest = signedRequest(verifier, node.privateKey, TUPLE, late);
    expect(verifier.verify(lateRequest, node.publicKey)).toEqual({
      ok: false,
      code: 'refresh-nonce-invalid',
    });

    // Replay and cross-tenant/endpoint replay: a committed nonce never
    // verifies again, and a nonce sealed for tenant-01 never verifies
    // under tenant-02's tuple (fresh proof, valid signature).
    tick.advance(-(TRUNK_REFRESH_NONCE_TTL_MS + 1));
    const once = verifier.issueChallenge(TUPLE);
    const first = signedRequest(verifier, node.privateKey, TUPLE, once);
    expect(verifier.verify(first, node.publicKey)).toEqual({ ok: true, serverTime: T0 });
    expect(verifier.verify(first, node.publicKey)).toEqual({
      ok: false,
      code: 'refresh-nonce-invalid',
    });
    const tenant01 = verifier.issueChallenge(TUPLE);
    const replayedUnderOther = signedRequest(
      verifier,
      node.privateKey,
      { ...TUPLE, tenantId: 'tenant-02' },
      tenant01,
    );
    expect(verifier.verify(replayedUnderOther, node.publicKey)).toEqual({
      ok: false,
      code: 'refresh-nonce-invalid',
    });
  });

  it('refuses a bad signature with refresh-bad-signature and never locks out a later valid proof', () => {
    const node = keypair();
    const intruder = keypair();
    const tick = clock(T0);
    const verifier = createTrunkRefreshVerifier({ refreshNonceKey: KEY, now: tick.now });
    const challenge = verifier.issueChallenge(TUPLE);
    const badSig = signedRequest(verifier, intruder.privateKey, TUPLE, challenge);
    expect(verifier.verify(badSig, node.publicKey)).toEqual({
      ok: false,
      code: 'refresh-bad-signature',
    });

    // A later valid proof with a fresh challenge is never locked out.
    const fresh = verifier.issueChallenge(TUPLE);
    const good = signedRequest(verifier, node.privateKey, TUPLE, fresh);
    expect(verifier.verify(good, node.publicKey).ok).toBe(true);

    // An out-of-bounds clientMeta tuple or a non-instant clientTime is not
    // a well-formed proof and is refused with the proof-invalid class.
    const wide = verifier.issueChallenge(TUPLE);
    const wideRequest = signedRequest(verifier, node.privateKey, TUPLE, wide, {
      clientMeta: { clientVersion: 'a'.repeat(33), platform: 'linux', arch: 'x64' },
    });
    expect(verifier.verify(wideRequest, node.publicKey)).toEqual({
      ok: false,
      code: 'refresh-bad-signature',
    });
    const badTime = verifier.issueChallenge(TUPLE);
    const badTimeRequest = signedRequest(verifier, node.privateKey, TUPLE, badTime, {
      clientTime: 'not-an-instant',
    });
    expect(verifier.verify(badTimeRequest, node.publicKey)).toEqual({
      ok: false,
      code: 'refresh-bad-signature',
    });
  });
});
