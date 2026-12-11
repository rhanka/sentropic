// RM-E2 R21: the enrolment wire contract is exported from the stable
// ./node-enrolment/wire subpath (types, JCS, signing helpers, payload
// builders and a runtime codec per type) and both sides replay the shared
// versioned conformance corpus.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  SESSION, makeAssurance, makeAuthority, makeKey, makeProof, openCeremony,
} from './enrolment-testkit.js';
import {
  ENROL_APPROVE_PURPOSE, OWNER_STEP_UP_ACR, anomalyStepUpTargetId, ceremonyOpenPayload,
  ceremonyPollPayload,
  enrolApproveTargetId, enrolmentFingerprint, enrolmentStatusPayload, jcsCanonicalize,
  parseCeremonyOpenOutcome, parseCeremonyOpenRequest, parseCeremonyPollOutcome,
  parseCeremonyPollRequest, parseEnrolmentStatusOutcome, parseEnrolmentStatusRequest,
  parseRefreshChallengeOutcome, parseRefreshChallengeRequest, parseRefreshOutcome,
  parseRefreshRequest, parseStepUpProof, rawPublicKeyBase64, refreshPayload,
  signCeremonyOpenRequest, signCeremonyPollRequest, signEnrolmentPayload,
  signEnrolmentStatusRequest, signRefreshRequest, verifyEnrolmentPayload,
} from '../../src/node-enrolment/wire.js';

interface SigningCase {
  readonly name: string;
  readonly core: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
  readonly jcs: string;
  readonly sig: string;
}

interface CodecCase {
  readonly name: string;
  readonly decoder: string;
  readonly accepted: boolean;
  readonly value: unknown;
}

interface ApproveBinding {
  readonly purpose: string;
  readonly ceremonyRef: string;
  readonly targetId: string;
  readonly publicKey: string;
  readonly pollNonce: string;
  readonly fingerprint: string;
  readonly proof: Record<string, unknown>;
}

const doc = JSON.parse(readFileSync(new URL('./conformance/vectors.json', import.meta.url), 'utf8')) as {
  schema: string;
  publicKey: string;
  privateKeyPkcs8Base64: string;
  cases: SigningCase[];
  'approve-binding': ApproveBinding;
  codecs: CodecCase[];
};
const privateKey: KeyObject = createPrivateKey({
  key: Buffer.from(doc.privateKeyPkcs8Base64, 'base64'), format: 'der', type: 'pkcs8',
});
const signingCases = doc.cases.filter((entry): entry is SigningCase => 'sig' in entry);
const caseByName = (name: string): SigningCase => {
  const found = signingCases.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing vector ${name}`);
  return found;
};
const codecByName = (name: string): CodecCase => {
  const found = doc.codecs.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing codec vector ${name}`);
  return found;
};

const builders: Record<string, (core: never) => Record<string, unknown>> = {
  'ceremony-open': (core) => ceremonyOpenPayload(core),
  'ceremony-poll': (core) => ceremonyPollPayload(core),
  refresh: (core) => refreshPayload(core),
  'enrolment-status': (core) => enrolmentStatusPayload(core),
};
const signers: Record<string, (core: never, key: KeyObject) => Record<string, unknown>> = {
  'ceremony-open': (core, key) => signCeremonyOpenRequest(core, key),
  'ceremony-poll': (core, key) => signCeremonyPollRequest(core, key),
  refresh: (core, key) => signRefreshRequest(core, key),
  'enrolment-status': (core, key) => signEnrolmentStatusRequest(core, key),
};
const decoders: Record<string, (value: unknown) => unknown> = {
  stepUpProof: parseStepUpProof,
  ceremonyOpenRequest: parseCeremonyOpenRequest,
  ceremonyOpenOutcome: parseCeremonyOpenOutcome,
  ceremonyPollRequest: parseCeremonyPollRequest,
  ceremonyPollOutcome: parseCeremonyPollOutcome,
  refreshChallengeRequest: parseRefreshChallengeRequest,
  refreshChallengeOutcome: parseRefreshChallengeOutcome,
  refreshRequest: parseRefreshRequest,
  refreshOutcome: parseRefreshOutcome,
  enrolmentStatusRequest: parseEnrolmentStatusRequest,
  enrolmentStatusOutcome: parseEnrolmentStatusOutcome,
};

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  exports?: Record<string, unknown>;
};

describe('RM-E2 enrolment wire export (R21)', () => {
  it('declares the stable ./node-enrolment/wire subpath', () => {
    expect(manifest.exports?.['./node-enrolment/wire']).toEqual({
      types: './dist/node-enrolment/wire.d.ts',
      import: './dist/node-enrolment/wire.js',
    });
  });

  it('replays every signing vector: builder, JCS, signature and verifier agree', () => {
    expect(doc.schema).toBe('sentropic.cluster-mesh.enrolment-conformance/v2');
    expect(rawPublicKeyBase64(createPublicKey(privateKey))).toBe(doc.publicKey);
    expect(signingCases.map((entry) => entry.name)).toEqual([
      'ceremony-open', 'ceremony-poll', 'refresh', 'enrolment-status',
    ]);
    for (const entry of signingCases) {
      const builder = builders[entry.name] as (core: never) => Record<string, unknown>;
      const signer = signers[entry.name] as (core: never, key: KeyObject) => Record<string, unknown>;
      expect(builder(entry.core as never), entry.name).toEqual(entry.payload);
      expect(jcsCanonicalize(entry.payload), entry.name).toBe(entry.jcs);
      expect(signEnrolmentPayload(privateKey, entry.payload), entry.name).toBe(entry.sig);
      expect(verifyEnrolmentPayload(doc.publicKey, entry.payload, entry.sig), entry.name).toBe(true);
      expect(signer(entry.core as never, privateKey), entry.name).toEqual({ ...entry.core, sig: entry.sig });
    }
  });

  it('decodes every wire type and refuses extended or mistyped bodies', () => {
    const covered = new Set(doc.codecs.map((entry) => entry.decoder));
    expect([...covered].sort()).toEqual(Object.keys(decoders).sort());
    for (const entry of doc.codecs) {
      const decoder = decoders[entry.decoder];
      expect(decoder, entry.name).toBeDefined();
      const parsed = decoder(entry.value);
      if (entry.accepted) {
        // A decoder is a normalizer: it never invents a field the peer sent.
        expect(parsed, entry.name).toEqual(entry.value);
      } else {
        expect(parsed, entry.name).toBeNull();
      }
    }
  });

  it('keeps wire builders byte-identical to the authority payload builders', async () => {
    const fixture = await makeAuthority();
    try {
      const authority = fixture.authority;
      const open = caseByName('ceremony-open');
      expect(ceremonyOpenPayload(open.core as never))
        .toEqual(authority.ceremonyOpenPayload(open.core as never));
      const refresh = caseByName('refresh');
      expect(refreshPayload(refresh.core as never))
        .toEqual(authority.refreshCore(refresh.core as never));
      const status = caseByName('enrolment-status');
      expect(enrolmentStatusPayload(status.core as never))
        .toEqual(authority.statusPayload(status.core as never));
      // The authority accepts the codec-parsed request a peer built and
      // re-derives exactly the payload that peer signed.
      const statusRequest = codecByName('enrolment-status-request').value as {
        readonly enrolmentRef: string;
        readonly nodeId: string;
        readonly clientTime: string;
        readonly sig: string;
      };
      const parsed = parseEnrolmentStatusRequest(statusRequest);
      expect(parsed).not.toBeNull();
      if (parsed) {
        const { sig, ...core } = parsed;
        expect(authority.statusPayload(core)).toEqual(status.payload);
        expect(verifyEnrolmentPayload(doc.publicKey, status.payload, sig)).toBe(true);
      }
      // Seeded with the corpus key and clock, the shared request is accepted
      // and answers the corpus's own positive outcome — not `unknown`.
      const expectedOutcome = codecByName('enrolment-status-outcome').value as {
        readonly hardExpiresAt: string;
        readonly refreshExpiresAt: string;
      };
      expect(await authority.store.insertEnrolment({
        enrolmentRef: statusRequest.enrolmentRef,
        meshId: 'remote-prod',
        endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
        tenantId: 'sentropic',
        userId: 'user-1',
        nodeId: statusRequest.nodeId,
        publicKey: doc.publicKey,
        fingerprint: enrolmentFingerprint(Buffer.from(doc.publicKey, 'base64')),
        deviceName: 'vector-node',
        usages: ['sessions.observe', 'sessions.operate'],
        workspaceScope: 'personal',
        approval: {
          client: 'sentropic-remote',
          acr: OWNER_STEP_UP_ACR,
          amr: ['hwk', 'user', 'mfa'],
          authTime: statusRequest.clientTime,
          jti: 'jti-vector-seed',
        },
        approvedAt: statusRequest.clientTime,
        hardExpiresAt: expectedOutcome.hardExpiresAt,
        lastRefreshedAt: statusRequest.clientTime,
        refreshExpiresAt: expectedOutcome.refreshExpiresAt,
        linkAuthExpiresAt: expectedOutcome.refreshExpiresAt,
        status: 'live',
        stepUpRequired: false,
        instances: [],
      })).toEqual({ ok: true });
      // A tampered signature before any valid admission is refused on the
      // signature itself and consumes nothing (review N12).
      expect(await authority.enrolmentStatus({
        ...statusRequest, sig: 'A'.repeat(statusRequest.sig.length),
      })).toMatchObject({ status: 'unknown' });
      expect(await authority.enrolmentStatus(statusRequest)).toEqual(expectedOutcome);
      // The nonce is spent: the same signed request is a replay.
      expect(await authority.enrolmentStatus(statusRequest)).toMatchObject({ status: 'unknown' });
    } finally {
      fixture.close();
    }
  });

  it('replays the approve binding vector and rejects cross-ceremony targets', () => {    const approve = doc['approve-binding'];
    expect(ENROL_APPROVE_PURPOSE).toBe('enrol-approve');
    expect(approve.purpose).toBe(ENROL_APPROVE_PURPOSE);
    expect(enrolApproveTargetId(approve.ceremonyRef)).toBe(approve.targetId);
    expect(enrolApproveTargetId('cerem_other')).not.toBe(approve.targetId);
    expect(anomalyStepUpTargetId('er_1', 'chal-1')).toBe('er_1:chal-1');
    expect(approve.publicKey).toBe(doc.publicKey);
    expect(approve.fingerprint).toBe(enrolmentFingerprint(Buffer.from(approve.publicKey, 'base64')));
    // The canonical proof: nine fields, epoch-second authTime, epoch-ms expiry.
    expect(Object.keys(approve.proof).sort()).toEqual([
      'authTime', 'client', 'expiresAt', 'jti', 'purpose', 'siteSessionId', 'targetId',
      'tenantId', 'userId',
    ]);
    expect(Number.isInteger(approve.proof.authTime)).toBe(true);
    expect(Number.isInteger(approve.proof.expiresAt)).toBe(true);
    expect(parseStepUpProof(approve.proof)).toEqual(approve.proof);
  });

  it('refuses a required field explicitly set to undefined (N13)', () => {
    // Direct JavaScript decoder calls can carry a key whose value is
    // `undefined`: presence alone must never satisfy a required field.
    expect(parseCeremonyPollOutcome({ status: 'pending', pollNonce: undefined })).toBeNull();
    expect(parseCeremonyPollOutcome({
      status: 'enrolled', pollNonce: 'poll-nonce-1', enrolmentRef: undefined,
    })).toBeNull();
    expect(parseEnrolmentStatusOutcome({
      status: 'active',
      serverTime: '2026-12-09T10:00:00.000Z',
      enrolmentRef: 'er_vector1',
      hardExpiresAt: '2027-03-09T10:00:00.000Z',
      refreshExpiresAt: '2026-12-23T10:00:00.000Z',
      stepUpRequired: undefined,
    })).toBeNull();
    expect(parseEnrolmentStatusOutcome({
      status: 'revoked',
      serverTime: '2026-12-09T10:00:00.000Z',
      enrolmentRef: undefined,
      revokedAt: '2026-12-09T10:00:00.000Z',
      reason: 'user',
    })).toBeNull();
  });

  it('refuses an extended proof at the authority boundary, not only in the codec', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const proof = { ...makeProof(fixture, { targetId: opened.ceremonyRef }), amr: ['hwk'] };
      expect(parseStepUpProof(proof)).toBeNull();
      expect(await fixture.authority.registerMintedStepUpProof({
        proof, assurance: makeAssurance(), issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-proof-invalid' });
      expect(await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: proof as never,
      })).toEqual({ ok: false, code: 'step-up-proof-invalid' });
    } finally {
      fixture.close();
    }
  });
});
