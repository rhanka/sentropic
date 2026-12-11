// RM-E2 R21: the enrolment wire contract is exported from the stable
// ./node-enrolment/wire subpath (types, JCS, signing helpers, payload
// builders) and both sides replay the shared conformance vectors.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { makeAuthority } from './enrolment-testkit.js';
import {
  ENROL_APPROVE_PURPOSE, anomalyStepUpTargetId, ceremonyOpenPayload, ceremonyPollPayload,
  enrolApproveTargetId, enrolmentFingerprint, enrolmentStatusPayload, jcsCanonicalize,
  parseStepUpProof, rawPublicKeyBase64, refreshPayload, signCeremonyOpenRequest,
  signCeremonyPollRequest, signEnrolmentPayload, signEnrolmentStatusRequest,
  signRefreshRequest, verifyEnrolmentPayload,
} from '../../src/node-enrolment/wire.js';

interface SigningCase {
  readonly name: string;
  readonly core: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
  readonly jcs: string;
  readonly sig: string;
}

const doc = JSON.parse(readFileSync(new URL('./conformance/vectors.json', import.meta.url), 'utf8')) as {
  schema: string;
  publicKey: string;
  privateKeyPkcs8Base64: string;
  cases: SigningCase[];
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
    expect(doc.schema).toBe('sentropic.cluster-mesh.enrolment-conformance/v1');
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
    } finally {
      fixture.close();
    }
  });

  it('replays the approve binding vector and rejects cross-ceremony targets', () => {
    const approve = doc.cases.find((entry) => entry.name === 'approve-binding') as unknown as {
      purpose: string; ceremonyRef: string; targetId: string; publicKey: string;
      pollNonce: string; fingerprint: string; proof: Record<string, unknown>;
    };
    expect(ENROL_APPROVE_PURPOSE).toBe('enrol-approve');
    expect(approve.purpose).toBe(ENROL_APPROVE_PURPOSE);
    expect(enrolApproveTargetId(approve.ceremonyRef)).toBe(approve.targetId);
    expect(enrolApproveTargetId('cerem_other')).not.toBe(approve.targetId);
    expect(anomalyStepUpTargetId('er_1', 'chal-1')).toBe('er_1:chal-1');
    expect(approve.publicKey).toBe(doc.publicKey);
    expect(approve.fingerprint).toBe(enrolmentFingerprint(Buffer.from(approve.publicKey, 'base64')));
    expect(parseStepUpProof(approve.proof)).toEqual(approve.proof);
    expect(parseStepUpProof({ ...approve.proof, extra: 'x' })).toBeNull();
  });
});
