// RM-E2 review N7: single-use is established by the durable consumption row in
// the same transaction as the act it authorizes — never by a terminal ceremony
// or record state that happens to refuse a second attempt.
import { describe, expect, it } from 'vitest';
import {
  SESSION, USER_ID, doRefresh, enrolNode, makeAuthority, makeKey, makeStore,
  mintProof, openCeremony, pollCeremony,
} from './enrolment-testkit.js';
import {
  ANOMALY_STEP_UP_PURPOSE, ENROL_APPROVE_PURPOSE, ENROL_DENY_PURPOSE, ENROL_REVOKE_PURPOSE,
  EnrolmentAuditError, anomalyStepUpTargetId, enrolRevokeInstanceTargetId,
  enrolRevokeTargetId,
  type EnrolmentAuditPort,
} from '../../src/node-enrolment/index.js';

const consumedRows = (shared: Awaited<ReturnType<typeof makeStore>>, jti: string) => shared.database
  .prepare('SELECT jti, purpose, target_id, site_session_id, user_id, expires_at FROM cme_consumed_step_up_jtis WHERE jti = ?')
  .all(jti);

describe('RM-E2 step-up jti consumption (N7)', () => {
  it('consumes the jti durably, in the same transaction as the approval', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      const authority = fixture.authority;
      const opened = await openCeremony(fixture, { key: makeKey() });
      const proof = await mintProof(fixture, { targetId: opened.ceremonyRef });
      const approved = await authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      });
      expect(approved.ok).toBe(true);
      // The durable row exists and carries the exact binding of the act.
      const rows = consumedRows(shared, proof.jti);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        jti: proof.jti,
        purpose: ENROL_APPROVE_PURPOSE,
        target_id: proof.targetId,
        site_session_id: proof.siteSessionId,
        user_id: proof.userId,
      });
      // It expires with the proof, so the sweep and the window agree.
      expect(Date.parse(String(rows[0].expires_at)))
        .toBe(proof.expiresAt);
    } finally {
      fixture.close();
    }
  });

  it('consumes the jti durably, in the same transaction as the denial (N10)', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      const authority = fixture.authority;
      const opened = await openCeremony(fixture, { key: makeKey() });
      const proof = await mintProof(fixture, {
        purpose: ENROL_DENY_PURPOSE, targetId: opened.ceremonyRef,
      });
      expect(await authority.denyCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      })).toEqual({ ok: true, value: { denied: true } });
      const rows = consumedRows(shared, proof.jti);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        jti: proof.jti,
        purpose: ENROL_DENY_PURPOSE,
        target_id: proof.targetId,
        site_session_id: proof.siteSessionId,
        user_id: proof.userId,
      });
      expect(Date.parse(String(rows[0].expires_at))).toBe(proof.expiresAt);
      expect((await authority.store.findCeremony(opened.ceremonyRef))?.status).toBe('denied');
    } finally {
      fixture.close();
    }
  });

  it('rolls the denial consumption back with a failed audit, leaving the proof spendable', async () => {
    let failDenied = true;
    const audit: EnrolmentAuditPort = {
      async append(event) {
        if (failDenied && event.kind === 'enrolment.denied') {
          throw new EnrolmentAuditError('audit-down');
        }
      },
    };
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared, audit });
    try {
      const authority = fixture.authority;
      const opened = await openCeremony(fixture, { key: makeKey() });
      const proof = await mintProof(fixture, {
        purpose: ENROL_DENY_PURPOSE, targetId: opened.ceremonyRef,
      });
      expect(await authority.denyCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      })).toEqual({ ok: false, code: 'audit-unavailable' });
      expect(consumedRows(shared, proof.jti)).toHaveLength(0);
      expect((await authority.store.findCeremony(opened.ceremonyRef))?.status).toBe('pending');
      failDenied = false;
      expect(await authority.denyCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      })).toEqual({ ok: true, value: { denied: true } });
      expect(consumedRows(shared, proof.jti)).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it('refuses a pre-consumed jti while the ceremony is still pending', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      const authority = fixture.authority;
      const key = makeKey();
      const opened = await openCeremony(fixture, { key });
      const proof = await mintProof(fixture, { targetId: opened.ceremonyRef });
      // Consume the exact binding the approval would use, without approving.
      expect(await authority.store.consumeStepUpJti({
        jti: proof.jti,
        purpose: proof.purpose,
        targetId: proof.targetId,
        siteSessionId: proof.siteSessionId,
        userId: proof.userId,
        consumedAt: fixture.clock.nowIso(),
        expiresAt: new Date(proof.expiresAt).toISOString(),
      })).toEqual({ ok: true });
      // The ceremony is neither approved, denied nor expired: only the spent
      // jti can refuse this approval.
      expect(await pollCeremony(fixture, key, opened.ceremonyRef, opened.pollNonce))
        .toMatchObject({ status: 'pending' });
      expect(await authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      })).toEqual({ ok: false, code: 'step-up-already-consumed' });
      // The refusal consumed nothing further and left the ceremony pending.
      expect(consumedRows(shared, proof.jti)).toHaveLength(1);
      const pending = await authority.store.findCeremony(opened.ceremonyRef);
      expect(pending?.status).toBe('pending');
    } finally {
      fixture.close();
    }
  });

  it('rolls the consumption back with the failed act, leaving the proof spendable', async () => {
    let failApproved = true;
    const audit: EnrolmentAuditPort = {
      async append(event) {
        if (failApproved && event.kind === 'enrolment.approved') {
          throw new EnrolmentAuditError('audit-down');
        }
      },
    };
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared, audit });
    try {
      const authority = fixture.authority;
      const opened = await openCeremony(fixture, { key: makeKey() });
      const proof = await mintProof(fixture, { targetId: opened.ceremonyRef });
      expect(await authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      })).toEqual({ ok: false, code: 'audit-unavailable' });
      // The act and its consumption roll back together.
      expect(consumedRows(shared, proof.jti)).toHaveLength(0);
      expect((await authority.store.findCeremony(opened.ceremonyRef))?.status).toBe('pending');
      failApproved = false;
      const retried = await authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      });
      expect(retried.ok).toBe(true);
      expect(consumedRows(shared, proof.jti)).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  it('admits exactly one of two concurrent uses of the same jti', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      const authority = fixture.authority;
      const key = makeKey();
      const opened = await openCeremony(fixture, { key });
      const proof = await mintProof(fixture, { targetId: opened.ceremonyRef });
      const binding = {
        jti: proof.jti,
        purpose: proof.purpose,
        targetId: proof.targetId,
        siteSessionId: proof.siteSessionId,
        userId: proof.userId,
        consumedAt: fixture.clock.nowIso(),
        expiresAt: new Date(proof.expiresAt).toISOString(),
      };
      // The store enforces single use under concurrency: one insert wins.
      const raced = await Promise.all([
        authority.store.consumeStepUpJti(binding),
        authority.store.consumeStepUpJti(binding),
      ]);
      expect(raced.filter((entry) => entry.ok)).toHaveLength(1);
      expect(raced.filter((entry) => !entry.ok))
        .toEqual([{ ok: false, code: 'step-up-already-consumed' }]);
      expect(consumedRows(shared, proof.jti)).toHaveLength(1);
      // Two concurrent approvals present the same jti: at most one succeeds and
      // the durable row is still exactly one.
      const key2 = makeKey();
      const second = await openCeremony(fixture, { key: key2, nodeId: 'node-race' });
      const proof2 = await mintProof(fixture, { targetId: second.ceremonyRef });
      const approvals = await Promise.all([
        authority.approveCeremony({
          ceremonyRef: second.ceremonyRef, code: second.code, session: SESSION, proof: proof2,
        }),
        authority.approveCeremony({
          ceremonyRef: second.ceremonyRef, code: second.code, session: SESSION, proof: proof2,
        }),
      ]);
      expect(approvals.filter((entry) => entry.ok)).toHaveLength(1);
      expect(consumedRows(shared, proof2.jti)).toHaveLength(1);
      expect((await enrolNode(fixture, { nodeId: 'node-after-race' })).approved.enrolment.status)
        .toBe('live');
    } finally {
      fixture.close();
    }
  });

  it('rolls record-revocation consumption back on audit failure, then consumes durably (N10)', async () => {
    let failRevoked = true;
    const audit: EnrolmentAuditPort = {
      async append(event) {
        if (failRevoked && event.kind === 'enrolment.revoked') {
          throw new EnrolmentAuditError('audit-down');
        }
      },
    };
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared, audit });
    try {
      const authority = fixture.authority;
      const { approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const proof = await mintProof(fixture, {
        purpose: ENROL_REVOKE_PURPOSE, targetId: enrolRevokeTargetId(record.enrolmentRef),
      });
      const revoke = () => authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID, session: SESSION, proof,
      });
      expect(await revoke()).toEqual({ ok: false, code: 'audit-unavailable' });
      expect(consumedRows(shared, proof.jti)).toHaveLength(0);
      expect((await authority.store.findEnrolment(record.enrolmentRef))?.status).toBe('live');
      failRevoked = false;
      expect((await revoke()).ok).toBe(true);
      const rows = consumedRows(shared, proof.jti);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        jti: proof.jti,
        purpose: ENROL_REVOKE_PURPOSE,
        target_id: proof.targetId,
        site_session_id: proof.siteSessionId,
        user_id: proof.userId,
      });
      expect(Date.parse(String(rows[0].expires_at))).toBe(proof.expiresAt);
      expect((await authority.store.findEnrolment(record.enrolmentRef))?.status).toBe('revoked');
    } finally {
      fixture.close();
    }
  });

  it('rolls instance-revocation consumption back on audit failure, then consumes durably (N10)', async () => {
    let failRevoked = true;
    const audit: EnrolmentAuditPort = {
      async append(event) {
        if (failRevoked && event.kind === 'enrolment.instance_revoked') {
          throw new EnrolmentAuditError('audit-down');
        }
      },
    };
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared, audit });
    try {
      const authority = fixture.authority;
      const { approved } = await enrolNode(fixture, {
        instances: [{ instanceId: 'inst-jti-1', key: makeKey() }],
      });
      const record = approved.enrolment;
      const proof = await mintProof(fixture, {
        purpose: ENROL_REVOKE_PURPOSE,
        targetId: enrolRevokeInstanceTargetId(record.enrolmentRef, 'inst-jti-1'),
      });
      const revoke = () => authority.revokeInstance({
        enrolmentRef: record.enrolmentRef, instanceId: 'inst-jti-1',
        actorUserId: USER_ID, session: SESSION, proof,
      });
      // A successful revocation keeps the instance row and only stamps the
      // revoked marker, so presence and length cannot tell the two states
      // apart: the pre-failure instance state is captured for equality.
      const instancesBefore = (await authority.store.findEnrolment(record.enrolmentRef))?.instances;
      expect(instancesBefore).toHaveLength(1);
      expect(instancesBefore?.[0]).toMatchObject({ instanceId: 'inst-jti-1', status: 'live' });
      expect(instancesBefore?.[0].revokedAt).toBeUndefined();
      expect(await revoke()).toEqual({ ok: false, code: 'audit-unavailable' });
      expect(consumedRows(shared, proof.jti)).toHaveLength(0);
      const afterFailure = await authority.store.findEnrolment(record.enrolmentRef);
      // The persisted instance state after the failed transaction is exactly
      // the captured pre-failure state: the revocation itself was rolled back,
      // revokedAt included.
      expect(afterFailure?.instances).toEqual(instancesBefore);
      expect(afterFailure?.instances[0].status).toBe('live');
      expect(afterFailure?.instances[0].revokedAt).toBeUndefined();
      failRevoked = false;
      expect(await revoke()).toEqual({ ok: true, value: { revoked: true } });
      const rows = consumedRows(shared, proof.jti);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        jti: proof.jti,
        purpose: ENROL_REVOKE_PURPOSE,
        target_id: proof.targetId,
      });
      expect(Date.parse(String(rows[0].expires_at))).toBe(proof.expiresAt);
      const after = await authority.store.findEnrolment(record.enrolmentRef);
      expect(after?.instances).toHaveLength(1);
      expect(after?.instances[0]).toMatchObject({ instanceId: 'inst-jti-1', status: 'revoked' });
      expect(typeof after?.instances[0].revokedAt).toBe('string');
    } finally {
      fixture.close();
    }
  });

  it('rolls anomaly-confirmation consumption back on audit failure, then consumes durably (N10)', async () => {
    let failCleared = true;
    const audit: EnrolmentAuditPort = {
      async append(event) {
        if (failCleared && event.kind === 'enrolment.anomaly.step_up_cleared') {
          throw new EnrolmentAuditError('audit-down');
        }
      },
    };
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared, audit });
    try {
      const authority = fixture.authority;
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'other/1.0.0', platform: 'linux', arch: 'x64' },
      })).ok).toBe(true);
      const pending = await authority.store.findEnrolment(record.enrolmentRef);
      expect(pending?.stepUpRequired).toBe(true);
      fixture.clock.advanceMs(1000);
      const proof = await mintProof(fixture, {
        purpose: ANOMALY_STEP_UP_PURPOSE,
        targetId: anomalyStepUpTargetId(record.enrolmentRef, pending?.stepUpChallengeId ?? ''),
      });
      const confirm = () => authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef, session: SESSION, proof,
      });
      expect(await confirm()).toEqual({ ok: false, code: 'audit-unavailable' });
      expect(consumedRows(shared, proof.jti)).toHaveLength(0);
      expect((await authority.store.findEnrolment(record.enrolmentRef))?.stepUpRequired)
        .toBe(true);
      failCleared = false;
      expect((await confirm()).ok).toBe(true);
      const rows = consumedRows(shared, proof.jti);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        jti: proof.jti,
        purpose: ANOMALY_STEP_UP_PURPOSE,
        target_id: proof.targetId,
      });
      expect(Date.parse(String(rows[0].expires_at))).toBe(proof.expiresAt);
      expect((await authority.store.findEnrolment(record.enrolmentRef))?.stepUpRequired)
        .toBe(false);
    } finally {
      fixture.close();
    }
  });
});
