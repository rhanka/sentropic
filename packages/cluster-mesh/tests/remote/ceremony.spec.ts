// RM-E increment 2 — ceremony (Suite 8 ceremony cases): valid enrolment
// with request-bound per-workstation 2FA, stale/wrong/blacklisted keys,
// initial-login reuse, cross-target and replayed jti across usages, the
// 5 s inter-pod auth_time leeway, sub-assurance refusals, the usage-to-
// client binding, capped pending queue, signed poll rotation, and clean
// re-enrolment superseding the prior record on the same tuple.
import { describe, expect, it } from 'vitest';
import {
  CLIENT_META,
  SESSION,
  enrolNode,
  makeAssurance,
  makeAuthority,
  makeKey,
  makeProof,
  mintProof,
  openCeremony,
  pollCeremony,
} from './enrolment-testkit.js';
import { signEnrolmentPayload } from '../../src/node-enrolment/index.js';

describe('RM-E ceremony (Suite 8)', () => {
  it('approves a valid ceremony, seeds the client habit and answers poll enrolled', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const opened = await openCeremony(fixture, { key });
      const view = await fixture.authority.ceremonyApprovalView({
        ceremonyRef: opened.ceremonyRef,
        code: opened.code,
        session: SESSION,
      });
      expect(view.ok).toBe(true);
      if (view.ok) {
        expect(view.value.fingerprint).toBe(opened.fingerprint);
        expect(view.value.clientFamily).toBe('h2a/0');
        expect(view.value.usages).toEqual(['sessions.observe', 'sessions.operate']);
        expect(view.value.workspaceScope).toBe('personal');
        expect(view.value.maxEnrolmentAgeDays).toBe(90);
        expect(view.value.meshId).toBe('remote-prod');
        expect(view.value.tenantId).toBe('sentropic');
      }
      const { approved, polled } = await enrolNodeInner(fixture, key, opened);
      expect(approved.enrolment.status).toBe('live');
      expect(approved.enrolment.approval.client).toBe('remote');
      expect(approved.enrolment.hardExpiresAt).toBe('2027-03-09T10:00:00.000Z');
      expect(polled.status).toBe('enrolled');
      expect(polled.enrolmentRef).toBe(approved.enrolment.enrolmentRef);
      const profile = await fixture.authority.store.readHabitProfile({
        meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: approved.enrolment.enrolmentRef,
      });
      expect(profile.knownFingerprints).toEqual([
        { clientFamily: 'h2a/0', platform: 'linux', arch: 'x64', firstSeenAt: '2026-12-09T10:00:00.000Z', lastSeenAt: '2026-12-09T10:00:00.000Z' },
      ]);
      expect(profile.knownNetworks).toEqual([]);
      expect(fixture.audit.events.some((event) => event.kind === 'enrolment.approved')).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('refuses a ceremony signed by another key and answers a bad poll as unknown', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const attacker = makeKey();
      await expect(openCeremony(fixture, { key, signWith: attacker })).rejects.toThrow(/ceremony-bad-signature/);
      const opened = await openCeremony(fixture, { key });
      const badSig = await fixture.authority.pollCeremony({
        ceremonyRef: opened.ceremonyRef,
        pollNonce: opened.pollNonce,
        sig: signEnrolmentPayload(attacker.privateKey, {
          action: 'enrol.ceremony-poll', ceremonyRef: opened.ceremonyRef, pollNonce: opened.pollNonce,
        }),
      });
      expect(badSig).toEqual({ status: 'unknown' });
      const staleNonce = await pollCeremony(fixture, key, opened.ceremonyRef, 'stale-nonce-value-0000');
      expect(staleNonce).toEqual({ status: 'unknown' });
      const good = await pollCeremony(fixture, key, opened.ceremonyRef, opened.pollNonce);
      expect(good.status).toBe('pending');
      // Rotated nonce: the pre-rotation nonce is now stale.
      const replay = await pollCeremony(fixture, key, opened.ceremonyRef, opened.pollNonce);
      expect(replay).toEqual({ status: 'unknown' });
    } finally {
      fixture.close();
    }
  });

  it('refuses a blacklisted public key at ceremony open', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const { approved } = await enrolNode(fixture, { key });
      await fixture.authority.store.blacklistPublicKey({
        publicKey: key.publicKey, fingerprint: approved.enrolment.fingerprint,
        revokedAt: fixture.clock.nowIso(), reason: 'revoked',
      });
      await expect(openCeremony(fixture, { key, nodeId: 'node-2' })).rejects.toThrow(/public-key-revoked/);
    } finally {
      fixture.close();
    }
  });

  it('refuses stale codes, locks after five wrong entries and refuses the wrong user', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const opened = await openCeremony(fixture, { key });
      const wrongView = await fixture.authority.ceremonyApprovalView({
        ceremonyRef: opened.ceremonyRef, code: 'XXXXXXXXXX', session: SESSION,
      });
      expect(wrongView).toEqual({ ok: false, code: 'ceremony-code-invalid' });
      const otherUserSession = {
        userId: 'user-2', siteSessionId: 'site-other', assurance: SESSION.assurance,
      };
      const otherUser = await fixture.authority.ceremonyApprovalView({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: otherUserSession,
      });
      expect(otherUser).toEqual({ ok: false, code: 'ceremony-user-mismatch' });
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const attemptResult = await fixture.authority.ceremonyApprovalView({
          ceremonyRef: opened.ceremonyRef, code: 'XXXXXXXXXX', session: SESSION,
        });
        expect(attemptResult.ok).toBe(false);
      }
      const lockedView = await fixture.authority.ceremonyApprovalView({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
      });
      expect(lockedView.ok).toBe(false);
      expect(await pollCeremony(fixture, key, opened.ceremonyRef, opened.pollNonce)).toEqual({ status: 'unknown' });

      const stale = await openCeremony(fixture, { key, nodeId: 'node-stale' });
      fixture.clock.advanceMs(600_001);
      const staleView = await fixture.authority.ceremonyApprovalView({
        ceremonyRef: stale.ceremonyRef, code: stale.code, session: SESSION,
      });
      expect(staleView).toEqual({ ok: false, code: 'ceremony-expired' });
      const staleApprove = await fixture.authority.approveCeremony({
        ceremonyRef: stale.ceremonyRef,
        code: stale.code,
        session: SESSION,
        proof: makeProof(fixture, { targetId: stale.ceremonyRef }),
      });
      // The approval view already swept the expired row, so the second
      // lookup answers not-found; either way no approval happens.
      expect(staleApprove.ok).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('refuses unminted proof, cross-target jti, replayed jti and sub-assurance', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const opened = await openCeremony(fixture, { key });
      const approveWith = (proof: ReturnType<typeof makeProof>) => fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      });
      expect(await approveWith(null as never)).toEqual({ ok: false, code: 'step-up-required' });
      expect(await approveWith(makeProof(fixture, {
        purpose: 'site-login', targetId: opened.ceremonyRef,
      }))).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      expect(await approveWith(makeProof(fixture, {
        targetId: 'cerem_other',
      }))).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      // Well-shaped and correctly bound, but the browser never minted it: the
      // authority only trusts a server-side mint for the exact record.
      expect(await approveWith(makeProof(fixture, {
        targetId: opened.ceremonyRef,
      }))).toEqual({ ok: false, code: 'step-up-proof-unregistered' });
      // Assurance is verified from the ID token at mint time, never from the
      // proof record: a bearer ACR or a password-only AMR is refused there.
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: makeProof(fixture, { targetId: opened.ceremonyRef }),
        assurance: makeAssurance({ acr: 'urn:sentropic:loa:bearer' }),
        issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: makeProof(fixture, { targetId: opened.ceremonyRef }),
        assurance: makeAssurance({ amr: ['hwk', 'user', 'pwd'] }),
        issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      const good = await mintProof(fixture, { targetId: opened.ceremonyRef });
      const approved = await approveWith(good);
      expect(approved.ok).toBe(true);
      // The same jti cannot approve a second ceremony.
      const second = await openCeremony(fixture, { key, nodeId: 'node-2' });
      const replay = await fixture.authority.approveCeremony({
        ceremonyRef: second.ceremonyRef,
        code: second.code,
        session: SESSION,
        proof: makeProof(fixture, { targetId: second.ceremonyRef, jti: good.jti }),
      });
      expect(replay).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      // Replaying against the original target reports already-consumed even
      // though the ceremony is done: consume a fresh proof on a third
      // ceremony twice by racing the same target through the store contract.
      const consumed = await fixture.authority.store.consumeStepUpJti({
        jti: good.jti, purpose: 'enrol-approve', targetId: opened.ceremonyRef,
        siteSessionId: SESSION.siteSessionId, userId: SESSION.userId,
        consumedAt: fixture.clock.nowIso(), expiresAt: fixture.clock.nowIso(),
      });
      expect(consumed).toEqual({ ok: false, code: 'step-up-already-consumed' });
    } finally {
      fixture.close();
    }
  });

  it('applies the 5 s auth_time skew leeway and rejects future or aged proofs', async () => {
    const fixture = await makeAuthority();
    try {
      const attempt = async (nodeId: string, options: {
        authTimeOffsetSec?: number;
        expiresInMs?: number;
        advanceAfterMintMs?: number;
      }) => {
        const key = makeKey();
        const opened = await openCeremony(fixture, { key, nodeId });
        const proof = await mintProof(fixture, {
          targetId: opened.ceremonyRef,
          authTime: fixture.clock.nowSec() + (options.authTimeOffsetSec ?? 0),
          ...(options.expiresInMs === undefined
            ? {}
            : { expiresAt: Date.parse(fixture.clock.nowIso()) + options.expiresInMs }),
        });
        if (options.advanceAfterMintMs) {
          fixture.clock.advanceMs(options.advanceAfterMintMs);
        }
        return fixture.authority.approveCeremony({
          ceremonyRef: opened.ceremonyRef,
          code: opened.code,
          session: SESSION,
          proof,
        });
      };
      // auth_time 5 s in the future: inside the inter-pod skew leeway.
      expect((await attempt('node-future-ok', { authTimeOffsetSec: 5 })).ok).toBe(true);
      // auth_time 6 s in the future: outside, refused at mint.
      await expect(attempt('node-future', { authTimeOffsetSec: 6 }))
        .rejects.toThrow(/step-up-auth-time-invalid/);
      // Minted fresh, used 2 s later with a 1 s expiry: refused as expired.
      expect(await attempt('node-expiry', { expiresInMs: 1_000, advanceAfterMintMs: 2_000 }))
        .toEqual({ ok: false, code: 'step-up-proof-expired' });
      // Minted fresh with a long expiry, used 301 s later: outside the window.
      expect(await attempt('node-aged', { expiresInMs: 3_600_000, advanceAfterMintMs: 301_000 }))
        .toEqual({ ok: false, code: 'step-up-proof-expired' });
      // Authentication older than the issuance that vouches for it: the
      // retained 5 s bound refuses it, not the 300 s proof age.
      const staleAuth = async (nodeId: string, offsetSec: number) => {
        const opened = await openCeremony(fixture, { key: makeKey(), nodeId });
        return fixture.authority.registerMintedStepUpProof({
          proof: makeProof(fixture, {
            targetId: opened.ceremonyRef,
            authTime: fixture.clock.nowSec() - offsetSec,
          }),
          assurance: makeAssurance(),
          issuedAt: fixture.clock.nowIso(),
        });
      };
      expect(await staleAuth('node-auth-before', 30))
        .toEqual({ ok: false, code: 'step-up-auth-time-invalid' });
      expect(await staleAuth('node-auth-skew', 6))
        .toEqual({ ok: false, code: 'step-up-auth-time-invalid' });
      expect(await staleAuth('node-auth-on-bound', 5))
        .toEqual({ ok: true, value: { registered: true } });
    } finally {
      fixture.close();
    }
  });

  it('binds usages to their owning client on both sites', async () => {
    const remoteFixture = await makeAuthority({ siteClient: 'remote' });
    try {
      const key = makeKey();
      const opened = await openCeremony(remoteFixture, { key, usages: ['artifacts.publish'] });
      const refused = await remoteFixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
        proof: await mintProof(remoteFixture, { targetId: opened.ceremonyRef }),
      });
      expect(refused).toEqual({ ok: false, code: 'usage-client-mismatch' });
    } finally {
      remoteFixture.close();
    }
    const pagesFixture = await makeAuthority({ siteClient: 'pages' });
    try {
      const key = makeKey();
      const opened = await openCeremony(pagesFixture, { key, usages: ['sessions.operate'] });
      const refused = await pagesFixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
        proof: await mintProof(pagesFixture, { targetId: opened.ceremonyRef }),
      });
      expect(refused).toEqual({ ok: false, code: 'usage-client-mismatch' });
      const pagesKey = makeKey();
      const { approved } = await enrolNode(pagesFixture, { key: pagesKey, usages: ['artifacts.publish'] });
      expect(approved.enrolment.approval.client).toBe('pages');
    } finally {
      pagesFixture.close();
    }
  });

  it('caps the pending queue per key and per account and frees slots on expiry', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      for (let index = 0; index < 3; index += 1) {
        await openCeremony(fixture, { key, nodeId: `node-cap-${index}` });
      }
      await expect(openCeremony(fixture, { key, nodeId: 'node-cap-3' })).rejects.toThrow(/ceremony_busy/);
      // Per-account cap: distinct keys for the same account hit it at 10.
      for (let index = 0; index < 7; index += 1) {
        await openCeremony(fixture, { key: makeKey(), nodeId: `node-acct-${index}` });
      }
      await expect(openCeremony(fixture, { key: makeKey(), nodeId: 'node-acct-x' })).rejects.toThrow(/ceremony_busy/);
      fixture.clock.advanceMs(600_001);
      const reopened = await openCeremony(fixture, { key, nodeId: 'node-cap-after' });
      expect(reopened.ceremonyRef).toBeTruthy();
    } finally {
      fixture.close();
    }
  });

  it('denies a ceremony and answers poll denied', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const opened = await openCeremony(fixture, { key });
      const denied = await fixture.authority.denyCeremony({
        ceremonyRef: opened.ceremonyRef,
        code: opened.code,
        session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-deny', targetId: opened.ceremonyRef,
        }),
      });
      expect(denied).toEqual({ ok: true, value: { denied: true } });
      const polled = await pollCeremony(fixture, key, opened.ceremonyRef, opened.pollNonce);
      expect(polled.status).toBe('denied');
    } finally {
      fixture.close();
    }
  });

  it('supersedes the prior record on clean re-enrolment of the same tuple', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const first = await enrolNode(fixture, { key, nodeId: 'node-1' });
      const second = await enrolNode(fixture, { key, nodeId: 'node-1' });
      expect(second.approved.reEnrolled).toBe(true);
      expect(second.approved.enrolment.previousEnrolmentRef).toBe(first.approved.enrolment.enrolmentRef);
      expect(second.approved.enrolment.enrolmentRef).not.toBe(first.approved.enrolment.enrolmentRef);
      const prior = await fixture.authority.store.findEnrolment(first.approved.enrolment.enrolmentRef);
      expect(prior?.status).toBe('revoked');
      // Re-enrolment never blacklists the still-live key.
      expect(await fixture.authority.store.isPublicKeyBlacklisted(key.publicKey)).toBe(false);
      const byTuple = await fixture.authority.store.findEnrolmentByTuple({
        meshId: 'remote-prod', tenantId: 'sentropic', userId: SESSION.userId, nodeId: 'node-1',
      });
      expect(byTuple?.enrolmentRef).toBe(second.approved.enrolment.enrolmentRef);
    } finally {
      fixture.close();
    }
  });

  it('binds ceremony instances only on their own instance signature', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const instanceKey = makeKey();
      const { approved } = await enrolNode(fixture, {
        key,
        instances: [{ instanceId: 'inst-1', key: instanceKey }],
      });
      expect(approved.enrolment.instances).toHaveLength(1);
      expect(approved.enrolment.instances[0].status).toBe('live');
      // A node-key signature alone never binds an instance.
      await expect(fixture.authority.openCeremony({
        meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
        userId: SESSION.userId, nodeId: 'node-9', publicKey: key.publicKey, deviceName: 'x',
        clientMeta: CLIENT_META, usages: ['sessions.observe'], workspaceScope: 'personal',
        instances: [{
          instanceId: 'inst-bad', instancePublicKey: instanceKey.publicKey,
          sig: signEnrolmentPayload(key.privateKey, fixture.authority.instanceBindPayload({
            meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
            nodeId: 'node-9', instanceId: 'inst-bad', instancePublicKey: instanceKey.publicKey,
          })),
        }],
        sig: signEnrolmentPayload(key.privateKey, fixture.authority.ceremonyOpenPayload({
          meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
          userId: SESSION.userId, nodeId: 'node-9', publicKey: key.publicKey, deviceName: 'x',
          clientMeta: CLIENT_META, usages: ['sessions.observe'], workspaceScope: 'personal',
          instances: [{
            instanceId: 'inst-bad', instancePublicKey: instanceKey.publicKey,
            sig: signEnrolmentPayload(key.privateKey, fixture.authority.instanceBindPayload({
              meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
              nodeId: 'node-9', instanceId: 'inst-bad', instancePublicKey: instanceKey.publicKey,
            })),
          }],
        })),
      })).resolves.toMatchObject({ ok: false, code: 'instance-bind-bad-signature' });
    } finally {
      fixture.close();
    }
  });
});

const enrolNodeInner = async (
  fixture: Awaited<ReturnType<typeof makeAuthority>>,
  key: ReturnType<typeof makeKey>,
  opened: { ceremonyRef: string; code: string; pollNonce: string },
) => {
  const approved = await fixture.authority.approveCeremony({
    ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
    proof: await mintProof(fixture, { targetId: opened.ceremonyRef }),
  });
  if (!approved.ok) {
    throw new Error(`approve refused: ${approved.code}`);
  }
  const polled = await pollCeremony(fixture, key, opened.ceremonyRef, opened.pollNonce);
  return { approved: approved.value, polled };
};
