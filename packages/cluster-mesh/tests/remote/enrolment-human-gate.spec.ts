// RM-E2 review N5: every owner read and act requires a site session whose ID
// token the trusted adapter verified with the passkey-fresh ACR and AMR. A
// session that carries no verified assurance (service principal, client
// credentials), a bearer ACR or a password AMR is refused at the boundary it
// reaches — it is never inherited as the owner, and a fresh proof minted from a
// real ID token does not launder it.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  OWNER_ASSURANCE,
  SESSION,
  USER_ID,
  enrolNode,
  makeAuthority,
  makeKey,
  mintProof,
  openCeremony,
  type AuthorityFixture,
} from './enrolment-testkit.js';
import {
  ENROL_APPROVE_PURPOSE, ENROL_DENY_PURPOSE,
  createEnrolmentRouter,
  type SiteSessionContext,
} from '../../src/node-enrolment/index.js';

const ORIGIN = 'https://remote.sent-tech.ca';

/** The owner's own session id, but with no verified assurance attached. */
const UNVERIFIED: SiteSessionContext = { userId: USER_ID, siteSessionId: SESSION.siteSessionId };

const withAssurance = (assurance: { acr: string; amr: readonly string[] }): SiteSessionContext => ({
  userId: USER_ID,
  siteSessionId: SESSION.siteSessionId,
  assurance,
});

const mountApp = (fixture: AuthorityFixture) => {
  const app = new Hono();
  app.route('/', createEnrolmentRouter({
    authority: fixture.authority,
    publicOrigin: ORIGIN,
    resolveSiteSession: (request) => {
      const cookie = request.headers.get('cookie') ?? '';
      const base = { userId: USER_ID, siteSessionId: SESSION.siteSessionId, via: 'site-login' };
      if (cookie.includes('session=unverified')) return base;
      if (cookie.includes('session=bearer')) {
        return { ...base, acr: 'urn:sentropic:loa:bearer', amr: ['hwk', 'user', 'pwd'] };
      }
      if (cookie.includes('session=password')) {
        return { ...base, acr: OWNER_ASSURANCE.acr, amr: ['user', 'pwd'] };
      }
      return { ...base, acr: OWNER_ASSURANCE.acr, amr: OWNER_ASSURANCE.amr };
    },
  }));
  return app;
};

const postJson = (app: Hono, path: string, body: unknown, cookie: string) => app.request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: `__Host-remote_session=${cookie}` },
  body: JSON.stringify(body),
});

describe('RM-E2 human session gate (N5)', () => {
  it('refuses a session with no verified assurance at every owner read and act', async () => {
    const fixture = await makeAuthority();
    try {
      const authority = fixture.authority;
      const opened = await openCeremony(fixture, { key: makeKey() });
      // Purpose-correct, correctly bound, freshly minted proofs: the only
      // thing wrong with these calls is the session (review N14).
      const approveProof = await mintProof(fixture, { targetId: opened.ceremonyRef });
      const denyProof = await mintProof(fixture, {
        purpose: ENROL_DENY_PURPOSE, targetId: opened.ceremonyRef,
      });

      expect(await authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: UNVERIFIED, proof: approveProof,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await authority.denyCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: UNVERIFIED, proof: denyProof,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await authority.ceremonyApprovalView({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: UNVERIFIED,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await authority.verifyMintedStepUpProof({
        proof: approveProof,
        expectedPurpose: ENROL_APPROVE_PURPOSE,
        expectedTargetId: opened.ceremonyRef,
        expectedTenantId: 'sentropic',
        session: UNVERIFIED,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      // The gate precedes lookup: an unknown target is refused as a human
      // problem, not as a missing record.
      expect(await authority.stepUpConfirmationView({
        enrolmentRef: 'enr-does-not-exist', session: UNVERIFIED,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await authority.resetHabits({
        enrolmentRef: 'enr-does-not-exist', session: UNVERIFIED,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });

      // Nothing was consumed: the original approve proof itself, presented
      // again with the verified session, approves this ceremony.
      const reused = await authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: approveProof,
      });
      expect(reused.ok).toBe(true);
      if (reused.ok) {
        expect(reused.value.enrolment.status).toBe('live');
      }
      // The deny side proves the same reuse on its own ceremony and proof.
      const second = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-deny-reuse' });
      const secondDenyProof = await mintProof(fixture, {
        purpose: ENROL_DENY_PURPOSE, targetId: second.ceremonyRef,
      });
      expect(await authority.denyCeremony({
        ceremonyRef: second.ceremonyRef, code: second.code, session: UNVERIFIED, proof: secondDenyProof,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await authority.denyCeremony({
        ceremonyRef: second.ceremonyRef, code: second.code, session: SESSION, proof: secondDenyProof,
      })).toEqual({ ok: true, value: { denied: true } });
    } finally {
      fixture.close();
    }
  });

  it('refuses a bearer, password or unclassified session at the owner act', async () => {
    const fixture = await makeAuthority();
    try {
      const authority = fixture.authority;
      const opened = await openCeremony(fixture, { key: makeKey() });
      const attempt = async (session: SiteSessionContext) => authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef,
        code: opened.code,
        session,
        proof: await mintProof(fixture, { targetId: opened.ceremonyRef }),
      });
      // Bearer ACR: a service token, even with a fresh proof.
      expect(await attempt(withAssurance({ acr: 'urn:sentropic:loa:bearer', amr: ['hwk', 'user', 'pwd'] })))
        .toEqual({ ok: false, code: 'owner-passkey-session-required' });
      // Passkey ACR but a password session: `pwd` without the full AMR.
      expect(await attempt(withAssurance({ acr: OWNER_ASSURANCE.acr, amr: ['user', 'pwd'] })))
        .toEqual({ ok: false, code: 'owner-passkey-session-required' });
      // Client credentials: an `acr` claim that is not the required URN.
      expect(await attempt(withAssurance({ acr: '', amr: [] })))
        .toEqual({ ok: false, code: 'owner-passkey-session-required' });
      // ... and on the read side too, over an enlistment that does exist.
      const { approved } = await enrolNode(fixture);
      expect(await authority.stepUpConfirmationView({
        enrolmentRef: approved.enrolment.enrolmentRef,
        session: withAssurance({ acr: 'urn:sentropic:loa:bearer', amr: ['hwk', 'user', 'pwd'] }),
      })).toEqual({ ok: false, code: 'owner-passkey-session-required' });
      expect(await authority.resetHabits({
        enrolmentRef: approved.enrolment.enrolmentRef,
        session: withAssurance({ acr: OWNER_ASSURANCE.acr, amr: ['user', 'pwd'] }),
      })).toEqual({ ok: false, code: 'owner-passkey-session-required' });
    } finally {
      fixture.close();
    }
  });

  it('refuses the same credentials over HTTP before any handler runs', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture);
      const opened = await openCeremony(fixture, { key: makeKey() });
      const view = await postJson(app, '/enrolment/v1/ceremony/approve-view', {
        ceremonyRef: opened.ceremonyRef, code: opened.code,
      }, 'unverified');
      expect(view.status).toBe(403);
      expect((await view.json()).code).toBe('owner-human-session-required');
      const bearer = await postJson(app, '/enrolment/v1/ceremony/approve', {
        ceremonyRef: opened.ceremonyRef, code: opened.code,
      }, 'bearer');
      expect(bearer.status).toBe(403);
      expect((await bearer.json()).code).toBe('owner-passkey-session-required');
      const password = await postJson(app, '/enrolment/v1/habit/reset', {
        enrolmentRef: 'enr-does-not-exist',
      }, 'password');
      expect(password.status).toBe(403);
      expect((await password.json()).code).toBe('owner-passkey-session-required');
      // The verified session reaches the handler: refusal above was the gate.
      const verified = await postJson(app, '/enrolment/v1/ceremony/approve-view', {
        ceremonyRef: opened.ceremonyRef, code: opened.code,
      }, 'verified');
      expect(verified.status).toBe(200);
      expect((await verified.json()).ceremonyRef).toBe(opened.ceremonyRef);
    } finally {
      fixture.close();
    }
  });
});
