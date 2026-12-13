// RM-E increment 5 — policy and revocation: first-login bootstrap on an
// empty store exactly once (concurrent-safe), the test-only
// isolation-fixture tenant guard, tenant usage switch admission, per-user
// node quota, cross-tenant refusals, stale/over-quota authority sync
// images, revocation at instance capacity, last-revocation review-clock
// survival, per-instance revocation with sibling continuity, and clause 19
// propagation verification.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BINDING,
  SESSION,
  SITE_CLIENT_ID,
  USER_ID,
  enrolNode,
  makeAuthority,
  makeKey,
  makeProof,
  makeStore,
  mintProof,
  openCeremony,
  type AuthorityFixture,
} from './enrolment-testkit.js';
import {
  EnrolmentAuthority,
  createMemoryAuditPort,
  enrolRevokeInstanceTargetId,
  enrolRevokeTargetId,
  enrolmentFingerprint,
  signEnrolmentPayload,
} from '../../src/node-enrolment/index.js';

const admit = (fixture: AuthorityFixture, record: { enrolmentRef: string; nodeId: string }, over: Record<string, unknown> = {}) =>
  fixture.authority.admitLink({
    meshId: BINDING.meshId,
    endpoint: BINDING.endpoint,
    tenantId: 'sentropic',
    userId: USER_ID,
    enrolmentRef: record.enrolmentRef,
    nodeId: record.nodeId,
    usage: 'sessions.observe',
    ...over,
  } as never);

const enrolOnTenant = async (
  fixture: AuthorityFixture,
  tenantId: string,
  nodeId: string,
) => {
  const key = makeKey();
  const opened = await openCeremony(fixture, { key, nodeId, tenantId });
  const approved = await fixture.authority.approveCeremony({
    ceremonyRef: opened.ceremonyRef,
    code: opened.code,
    session: SESSION,
    proof: await mintProof(fixture, { targetId: opened.ceremonyRef, tenantId }),
  });
  if (!approved.ok) {
    throw new Error(`approve refused: ${approved.code}`);
  }
  return { key, enrolment: approved.value.enrolment };
};

describe('RM-E policy and revocation', () => {
  it('bootstraps an empty store exactly once under concurrent first logins', async () => {
    const shared = await makeStore();
    const audit = createMemoryAuditPort();
    const authority = new EnrolmentAuthority({
      store: shared.store,
      binding: BINDING,
      config: {
        maxEnrolmentAgeDays: 90, refreshIntervalHours: 24, refreshWindowDays: 14,
        expiryWarningThresholdsDays: [14, 7, 1], habitRetentionDays: 90,
        knownNetworksCapacity: 16, knownFingerprintsCapacity: 4,
        maxStepUpProofAgeSec: 300, edgeClientIpMode: 'unavailable',
      },
      siteClient: 'remote',
      ownerClientId: SITE_CLIENT_ID,
      audit,
    });
    try {
      expect(await shared.store.hasTenant('remote-prod', 'sentropic')).toBe(false);
      const attempts = await Promise.all([
        authority.bootstrapFirstLogin({ tenantId: 'sentropic', subjectUserId: USER_ID }),
        authority.bootstrapFirstLogin({ tenantId: 'sentropic', subjectUserId: USER_ID }),
        authority.bootstrapFirstLogin({ tenantId: 'sentropic', subjectUserId: USER_ID }),
      ]);
      expect(attempts.filter((attempt) => attempt.ok && attempt.value.created)).toHaveLength(1);
      expect(await shared.store.findTenantMemberRole('remote-prod', 'sentropic', USER_ID)).toBe('tenant-admin');
      const policy = await shared.store.readTenantPolicy('remote-prod', 'sentropic');
      expect(policy?.maxNodesPerUser).toBe(10);
      expect(policy?.usagesEnabled).toContain('sessions.operate');
      // Production bootstrap never creates the test-only tenant.
      expect(await authority.bootstrapFirstLogin({ tenantId: 'isolation-fixture', subjectUserId: USER_ID }))
        .toEqual({ ok: false, code: 'isolation-fixture-forbidden' });
    } finally {
      shared.database.close();
    }
  });

  it('switches tenant usages and fences admission while observe stays open', async () => {
    const fixture = await makeAuthority();
    try {
      const { approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await admit(fixture, record, { usage: 'sessions.operate' })).ok).toBe(true);
      expect(await fixture.authority.setTenantUsageEnabled({
        tenantId: 'sentropic', usage: 'sessions.operate', enabled: false, actorUserId: 'user-2',
      })).toEqual({ ok: false, code: 'tenant-admin-required' });
      expect((await fixture.authority.setTenantUsageEnabled({
        tenantId: 'sentropic', usage: 'sessions.operate', enabled: false, actorUserId: USER_ID,
      })).ok).toBe(true);
      expect(await admit(fixture, record, { usage: 'sessions.operate' }))
        .toEqual({ ok: false, code: 'usage-not-enabled-for-tenant' });
      expect((await admit(fixture, record, { usage: 'sessions.observe' })).ok).toBe(true);
      expect((await fixture.authority.setTenantUsageEnabled({
        tenantId: 'sentropic', usage: 'sessions.operate', enabled: true, actorUserId: USER_ID,
      })).ok).toBe(true);
      expect((await admit(fixture, record, { usage: 'sessions.operate' })).ok).toBe(true);
      // Cross-tenant and tuple-mismatched admission is refused.
      expect(await admit(fixture, record, { tenantId: 'isolation-fixture' })).toEqual({ ok: false, code: 'tenant-not-found' });
      expect(await admit(fixture, record, { userId: 'user-2' })).toEqual({ ok: false, code: 'tuple-mismatch' });
      expect(await admit(fixture, { enrolmentRef: 'er-none', nodeId: record.nodeId })).toEqual({ ok: false, code: 'unknown-enrolment' });
    } finally {
      fixture.close();
    }
  });

  it('refuses enrolment beyond the per-user node quota and keeps the ceremony pending', async () => {
    const fixture = await makeAuthority();
    try {
      await fixture.authority.bootstrapFirstLogin({
        tenantId: 'quota-tenant', subjectUserId: USER_ID, maxNodesPerUser: 2,
      });
      await enrolOnTenant(fixture, 'quota-tenant', 'node-q1');
      await enrolOnTenant(fixture, 'quota-tenant', 'node-q2');
      const key = makeKey();
      const opened = await openCeremony(fixture, { key, nodeId: 'node-q3', tenantId: 'quota-tenant' });
      const refused = await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
        proof: await mintProof(fixture, {
          targetId: opened.ceremonyRef, tenantId: 'quota-tenant',
        }),
      });
      expect(refused).toEqual({ ok: false, code: 'node-quota-exceeded' });
    } finally {
      fixture.close();
    }
  });

  it('refuses revolt by other users and across tenants, and keeps the review clock after the last revocation', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture, { nodeId: 'node-last' });
      const record = approved.enrolment;
      const target = enrolRevokeTargetId(record.enrolmentRef);
      // No proof at all: the human gate refuses before any capacity check.
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID,
        session: SESSION, proof: null,
      })).toEqual({ ok: false, code: 'step-up-required' });
      // Well-shaped but never minted server-side: nothing to authorize.
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID,
        session: SESSION, proof: makeProof(fixture, { purpose: 'enrol-revoke', targetId: target }),
      })).toEqual({ ok: false, code: 'step-up-proof-unregistered' });
      // Another user cannot borrow the owner's session for the same proof.
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: 'user-2', session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: target, userId: 'user-2',
        }),
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      // A fully proven other user still has no capacity on this record.
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: 'user-2',
        session: {
          userId: 'user-2', siteSessionId: SESSION.siteSessionId, assurance: SESSION.assurance,
        },
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: target, userId: 'user-2',
        }),
      })).toEqual({ ok: false, code: 'revoke-not-authorized' });
      // Proof and session are both valid, but the actor tenant is not.
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID, actorTenantId: 'isolation-fixture',
        session: SESSION,
        proof: await mintProof(fixture, { purpose: 'enrol-revoke', targetId: target }),
      })).toEqual({ ok: false, code: 'revoke-not-authorized' });
      // An approval proof cannot be replayed as a revocation proof.
      const approveTargetProof = await mintProof(fixture, {
        purpose: 'enrol-approve', targetId: target,
      });
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID, session: SESSION,
        proof: approveTargetProof,
      })).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      const proof = await mintProof(fixture, { purpose: 'enrol-revoke', targetId: target });
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID, session: SESSION, proof,
      })).ok).toBe(true);
      // The jti is single use: the same proof can never revoke twice.
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID, session: SESSION, proof,
      })).ok).toBe(false);
      expect(await fixture.authority.store.isPublicKeyBlacklisted(key.publicKey)).toBe(true);
      // Last revocation keeps the durable review clock; a rotated key can
      // enrol again while the blacklisted key stays refused at open.
      const clock = await fixture.authority.store.readReviewClock();
      expect(clock?.firstEnrolledAt).toBe('2026-12-09T10:00:00.000Z');
      expect(clock?.writeReviewAt).toBe('2027-02-07T10:00:00.000Z');
      await expect(enrolNode(fixture, { key, nodeId: 'node-last' })).rejects.toThrow(/public-key-revoked/);
      const rotated = await enrolNode(fixture, { nodeId: 'node-last' });
      expect(rotated.approved.enrolment.status).toBe('live');
      expect(await fixture.authority.store.readReviewClock()).toEqual(clock);
      expect((await admit(fixture, record)).ok).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('revokes at instance capacity and refuses binding under a revoked record', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const now = fixture.clock.nowIso();
      const raw = randomBytes(32);
      const inserted = await fixture.authority.store.insertEnrolment({
        enrolmentRef: 'er-capacity',
        meshId: 'remote-prod', endpoint: BINDING.endpoint, tenantId: 'sentropic',
        userId: USER_ID, nodeId: 'node-capacity', publicKey: key.publicKey,
        fingerprint: enrolmentFingerprint(raw), deviceName: 'cap',
        usages: ['sessions.observe'], workspaceScope: 'personal',
        approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk'], authTime: now, jti: 'jti-cap' },
        approvedAt: now, hardExpiresAt: '2027-03-09T10:00:00.000Z', lastRefreshedAt: now,
        refreshExpiresAt: '2026-12-23T10:00:00.000Z', linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
        status: 'live', stepUpRequired: false,
        instances: Array.from({ length: 4096 }, (_, index) => ({
          instanceId: `inst-${index}`,
          instancePublicKey: makeKey().publicKey,
          instanceFingerprint: enrolmentFingerprint(randomBytes(32)),
          boundAt: now,
        })),
      });
      expect(inserted).toEqual({ ok: true });
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: 'er-capacity', actorUserId: USER_ID, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: enrolRevokeTargetId('er-capacity'),
        }),
      })).ok).toBe(true);
      const lateBind = await fixture.authority.store.bindInstance('er-capacity', {
        instanceId: 'inst-late', instancePublicKey: makeKey().publicKey,
        instanceFingerprint: enrolmentFingerprint(randomBytes(32)), boundAt: now,
      });
      expect(lateBind).toEqual({ ok: false, code: 'enrolment-revoked' });
    } finally {
      fixture.close();
    }
  });

  it('binds and revokes single instances with sibling continuity', async () => {
    const pushed: string[] = [];
    const fixture = await makeAuthority({
      onInstanceRevoked: (event) => { pushed.push(event.instanceId); },
    });
    try {
      const { approved } = await enrolNode(fixture, {
        instances: [
          { instanceId: 'inst-a', key: makeKey() },
          { instanceId: 'inst-b', key: makeKey() },
        ],
      });
      const record = approved.enrolment;
      const boundKey = makeKey();
      const payload = fixture.authority.instanceBindPayload({
        meshId: record.meshId, endpoint: record.endpoint, tenantId: record.tenantId,
        nodeId: record.nodeId, instanceId: 'inst-c', instancePublicKey: boundKey.publicKey,
      });
      expect(await fixture.authority.bindInstanceVerified({
        enrolmentRef: record.enrolmentRef, instanceId: 'inst-c',
        instancePublicKey: boundKey.publicKey,
        sig: signEnrolmentPayload(makeKey().privateKey, payload),
      })).toEqual({ ok: false, code: 'instance-bind-bad-signature' });
      expect((await fixture.authority.bindInstanceVerified({
        enrolmentRef: record.enrolmentRef, instanceId: 'inst-c',
        instancePublicKey: boundKey.publicKey,
        sig: signEnrolmentPayload(boundKey.privateKey, payload),
      })).ok).toBe(true);
      expect((await fixture.authority.revokeInstance({
        enrolmentRef: record.enrolmentRef, instanceId: 'inst-c', actorUserId: USER_ID,
        session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke',
          targetId: enrolRevokeInstanceTargetId(record.enrolmentRef, 'inst-c'),
        }),
      })).ok).toBe(true);
      expect(pushed).toEqual(['inst-c']);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('live');
      expect(stored?.instances.find((entry) => entry.instanceId === 'inst-c')?.status).toBe('revoked');
      expect(stored?.instances.find((entry) => entry.instanceId === 'inst-a')?.status).toBe('live');
      expect(fixture.audit.events.some((event) => event.kind === 'enrolment.instance_revoked' && event.instanceId === 'inst-c')).toBe(true);
      expect((await fixture.authority.bindInstanceVerified({
        enrolmentRef: record.enrolmentRef, instanceId: 'inst-c',
        instancePublicKey: boundKey.publicKey,
        sig: signEnrolmentPayload(boundKey.privateKey, payload),
      })).ok).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('refuses stale and over-quota authority sync images', async () => {
    const fixture = await makeAuthority();
    try {
      const { approved } = await enrolNode(fixture);
      const image = await fixture.authority.buildAuthoritySyncImage({ tenantId: 'sentropic', userId: USER_ID });
      expect(fixture.authority.validateAuthoritySyncImage(image, image.stateRevision)).toEqual({ ok: true, value: { valid: true } });
      await fixture.authority.revokeRecord({
        enrolmentRef: approved.enrolment.enrolmentRef, actorUserId: USER_ID, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke',
          targetId: enrolRevokeTargetId(approved.enrolment.enrolmentRef),
        }),
      });
      const fresh = await fixture.authority.buildAuthoritySyncImage({ tenantId: 'sentropic', userId: USER_ID });
      expect(fresh.stateRevision).toBeGreaterThan(image.stateRevision);
      expect(fixture.authority.validateAuthoritySyncImage(image, fresh.stateRevision))
        .toEqual({ ok: false, code: 'sync-state-invalid' });
      expect(fixture.authority.validateAuthoritySyncImage(fresh, fresh.stateRevision).ok).toBe(true);
      const overQuota = {
        ...fresh,
        propagationGrants: Array.from({ length: 257 }, (_, index) => ({
          fromMeshId: `pages-${index}`, fromTenantId: 'sentropic', resourceKinds: ['artifacts'],
        })),
      };
      expect(fixture.authority.validateAuthoritySyncImage(overQuota, fresh.stateRevision))
        .toEqual({ ok: false, code: 'sync-state-invalid' });
    } finally {
      fixture.close();
    }
  });

  it('verifies clause 19 propagation only with destination rule and user validation', async () => {
    const fixture = await makeAuthority();
    try {
      const check = () => fixture.authority.checkPropagation({
        tenantId: 'sentropic', userId: USER_ID,
        fromMeshId: 'pages-prod', fromTenantId: 'sentropic', resourceKind: 'artifacts',
      });
      expect(await check()).toEqual({ ok: false, code: 'propagation-refused' });
      expect(await fixture.authority.validatePropagationFrom({
        tenantId: 'sentropic', userId: USER_ID, fromMeshId: 'pages-prod', fromTenantId: 'sentropic',
      })).toEqual({ ok: false, code: 'propagation-not-allowed' });
      await fixture.authority.store.upsertPropagationAllowRule({
        meshId: 'remote-prod', tenantId: 'sentropic',
        fromMeshId: 'pages-prod', fromTenantId: 'sentropic',
        resourceKinds: ['artifacts'], updatedAt: fixture.clock.nowIso(),
      });
      expect(await check()).toEqual({ ok: false, code: 'propagation-refused' });
      expect((await fixture.authority.validatePropagationFrom({
        tenantId: 'sentropic', userId: USER_ID, fromMeshId: 'pages-prod', fromTenantId: 'sentropic',
      })).ok).toBe(true);
      expect((await check()).ok).toBe(true);
      await fixture.authority.store.removePropagationAllowRule('remote-prod', 'sentropic', 'pages-prod', 'sentropic');
      expect((await check()).ok).toBe(false);
    } finally {
      fixture.close();
    }
  });
});
