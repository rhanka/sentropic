// RM-E2 R23: approval, denial and revocation accept only the owner's
// authenticated site session plus a fresh single-use proof the trusted
// site-login adapter minted from a verified ID token. A bearer or password
// credential cannot mint an acceptable assurance, a claimed admin role grants
// nothing, and a stale, cross-target or replayed proof refuses.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  SESSION, SITE_CLIENT_ID, USER_ID, enrolNode, makeAssurance, makeAuthority, makeKey, makeProof,
  mintProof, openCeremony,
} from './enrolment-testkit.js';
import {
  ENROL_APPROVE_PURPOSE,
  OWNER_STEP_UP_ACR,
  createEnrolmentRouter,
  enrolApproveTargetId,
  enrolRevokeInstanceTargetId,
  enrolRevokeTargetId,
  mintOwnerStepUpProof,
} from '../../src/node-enrolment/index.js';

const ORIGIN = 'https://remote.sent-tech.ca';

let adapterCounter = 0;

const httpApp = (fixture: Awaited<ReturnType<typeof makeAuthority>>) => {
  const app = new Hono();
  app.route('/', createEnrolmentRouter({
    authority: fixture.authority,
    publicOrigin: ORIGIN,
    resolveSiteSession: (request) => {
      const cookie = request.headers.get('cookie') ?? '';
      if (cookie.includes('session=owner')) {
        return { ...SESSION, via: 'site-login', acr: SESSION.assurance.acr, amr: SESSION.assurance.amr };
      }
      if (cookie.includes('session=legacy')) return { ...SESSION, via: 'legacy' } as never;
      return null;
    },
  }));
  return app;
};

const postJson = (app: Hono, path: string, body: unknown, headers: Record<string, string>) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

describe('RM-E2 owner gate (R23)', () => {
  it('refuses a bearer or password credential at mint and needs a minted proof to approve', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const attempt = (proof: unknown) => fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: proof as never,
      });
      expect(await attempt(null)).toEqual({ ok: false, code: 'step-up-required' });
      // Well-shaped and correctly bound, but only the browser produced it.
      expect(await attempt(makeProof(fixture, { targetId: opened.ceremonyRef })))
        .toEqual({ ok: false, code: 'step-up-proof-unregistered' });
      // A service token carries no acr/amr; a password session carries `pwd`.
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: makeProof(fixture, { targetId: opened.ceremonyRef }),
        assurance: makeAssurance({ acr: 'urn:sentropic:loa:bearer' }),
        issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      // The bare prose word is not the IdP wire value: only the URN passes.
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: makeProof(fixture, { targetId: opened.ceremonyRef }),
        assurance: makeAssurance({ acr: 'passkey-fresh' }),
        issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      // A service principal (client-credentials) carries no acr and no amr.
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: makeProof(fixture, { targetId: opened.ceremonyRef }),
        assurance: makeAssurance({ acr: '', amr: [] }),
        issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: makeProof(fixture, { targetId: opened.ceremonyRef }),
        assurance: makeAssurance({ amr: ['hwk', 'user', 'pwd'] }),
        issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      const proof = await mintProof(fixture, { targetId: opened.ceremonyRef });
      expect((await attempt(proof)).ok).toBe(true);
      // Single use: the same proof can never unlock the act again.
      expect((await attempt(proof)).ok).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('binds an approval proof to the owner session and exactly one ceremony', async () => {
    const fixture = await makeAuthority();
    try {
      const first = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-a' });
      const second = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-b' });
      const approve = (opened: typeof first, proof: unknown) => fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: proof as never,
      });
      // Minted for another owner session: neither binding matches.
      expect(await approve(first, await mintProof(fixture, {
        targetId: first.ceremonyRef, userId: 'user-2', siteSessionId: 'site-other-1',
      }))).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      expect(await approve(first, await mintProof(fixture, {
        targetId: first.ceremonyRef, siteSessionId: 'site-other-1',
      }))).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      expect(await approve(second, await mintProof(fixture, { targetId: first.ceremonyRef })))
        .toEqual({ ok: false, code: 'step-up-target-mismatch' });
      const view = await fixture.authority.ceremonyApprovalView({
        ceremonyRef: second.ceremonyRef, code: second.code, session: SESSION,
      });
      expect(view.ok).toBe(true);
      expect((await approve(second, await mintProof(fixture, { targetId: second.ceremonyRef }))).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('demands an enrol-deny proof and refuses a replayed denial proof', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const deny = (proof: unknown) => fixture.authority.denyCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: proof as never,
      });
      expect(await deny(null)).toEqual({ ok: false, code: 'step-up-required' });
      expect(await deny(await mintProof(fixture, {
        purpose: 'enrol-approve', targetId: opened.ceremonyRef,
      }))).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      expect(await deny(makeProof(fixture, {
        purpose: 'enrol-deny', targetId: opened.ceremonyRef,
      }))).toEqual({ ok: false, code: 'step-up-proof-unregistered' });
      const proof = await mintProof(fixture, { purpose: 'enrol-deny', targetId: opened.ceremonyRef });
      expect(await deny(proof)).toEqual({ ok: true, value: { denied: true } });
      expect((await deny(proof)).ok).toBe(false);
      // A deny proof minted for another ceremony target never denies this one.
      const other = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-other' });
      expect(await fixture.authority.denyCeremony({
        ceremonyRef: other.ceremonyRef, code: other.code, session: SESSION,
        proof: await mintProof(fixture, { purpose: 'enrol-deny', targetId: opened.ceremonyRef }),
      })).toEqual({ ok: false, code: 'step-up-target-mismatch' });
    } finally {
      fixture.close();
    }
  });

  it('demands the owner session and an enrol-revoke proof for record and instance', async () => {
    const fixture = await makeAuthority();
    try {
      const { approved } = await enrolNode(fixture, {
        instances: [{ instanceId: 'inst-a', key: makeKey() }],
      });
      const ref = approved.enrolment.enrolmentRef;
      const revokeTarget = enrolRevokeTargetId(ref);
      // A claimed admin capacity grants nothing without the human proof.
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: ref, actorUserId: USER_ID, actorRole: 'tenant-admin',
        session: SESSION, proof: null,
      })).toEqual({ ok: false, code: 'step-up-required' });
      // Another user cannot borrow the owner's session for their own proof.
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: ref, actorUserId: 'user-2', session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: revokeTarget, userId: 'user-2',
        }),
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      // A record-target proof never authorizes an instance revocation.
      expect(await fixture.authority.revokeInstance({
        enrolmentRef: ref, instanceId: 'inst-a', actorUserId: USER_ID, session: SESSION,
        proof: await mintProof(fixture, { purpose: 'enrol-revoke', targetId: revokeTarget }),
      })).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      const instanceProof = await mintProof(fixture, {
        purpose: 'enrol-revoke', targetId: enrolRevokeInstanceTargetId(ref, 'inst-a'),
      });
      expect((await fixture.authority.revokeInstance({
        enrolmentRef: ref, instanceId: 'inst-a', actorUserId: USER_ID,
        session: SESSION, proof: instanceProof,
      })).ok).toBe(true);
      // The same proof is single use.
      expect((await fixture.authority.revokeInstance({
        enrolmentRef: ref, instanceId: 'inst-a', actorUserId: USER_ID,
        session: SESSION, proof: instanceProof,
      })).ok).toBe(false);
      const proof = await mintProof(fixture, { purpose: 'enrol-revoke', targetId: revokeTarget });
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: ref, actorUserId: USER_ID, session: SESSION, proof,
      })).ok).toBe(true);
      expect((await fixture.authority.store.findEnrolment(ref))?.status).toBe('revoked');
    } finally {
      fixture.close();
    }
  });

  it('enforces the human gate over HTTP and never reads a body proof object', async () => {
    const fixture = await makeAuthority();
    try {
      const app = httpApp(fixture);
      const opened = await openCeremony(fixture, { key: makeKey() });
      const body = { ceremonyRef: opened.ceremonyRef, code: opened.code };
      expect((await postJson(app, '/enrolment/v1/ceremony/approve-view', body, {
        origin: ORIGIN,
      })).status).toBe(401);
      expect((await postJson(app, '/enrolment/v1/ceremony/approve-view', body, {
        origin: ORIGIN, cookie: 'session=legacy',
      })).status).toBe(401);
      expect((await postJson(app, '/enrolment/v1/ceremony/approve-view', body, {
        origin: ORIGIN, cookie: 'session=owner',
      })).status).toBe(200);
      // The browser cannot smuggle a proof record: only a `jti` is read.
      const forged = await postJson(app, '/enrolment/v1/ceremony/approve', {
        ...body, proof: makeProof(fixture, { targetId: opened.ceremonyRef }),
      }, { origin: ORIGIN, cookie: 'session=owner' });
      expect(forged.status).toBe(401);
      expect((await forged.json()).code).toBe('step-up-required');
      const approvalJti = (await mintProof(fixture, { targetId: opened.ceremonyRef })).jti;
      const approved = await postJson(app, '/enrolment/v1/ceremony/approve', {
        ...body, proofJti: approvalJti,
      }, { origin: ORIGIN, cookie: 'session=owner' });
      expect(approved.status).toBe(200);
      const { approved: enrolled } = await enrolNode(fixture, { nodeId: 'node-http-owner' });
      const ref = enrolled.enrolment.enrolmentRef;
      const noProof = await postJson(app, '/enrolment/v1/revoke', { enrolmentRef: ref }, {
        origin: ORIGIN, cookie: 'session=owner',
      });
      expect(noProof.status).toBe(401);
      expect((await fixture.authority.store.findEnrolment(ref))?.status).toBe('live');
      const revokeJti = (await mintProof(fixture, {
        purpose: 'enrol-revoke', targetId: enrolRevokeTargetId(ref),
      })).jti;
      const revoked = await postJson(app, '/enrolment/v1/revoke', {
        enrolmentRef: ref, proofJti: revokeJti,
      }, { origin: ORIGIN, cookie: 'session=owner' });
      expect(revoked.status).toBe(200);
      expect((await fixture.authority.store.findEnrolment(ref))?.status).toBe('revoked');
    } finally {
      fixture.close();
    }
  });

  it('mints only from verified human claims and refuses service principals', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const claims = {
        sub: USER_ID,
        clientId: 'sentropic-remote',
        tenantId: 'sentropic',
        siteSessionId: SESSION.siteSessionId,
        acr: OWNER_STEP_UP_ACR,
        amr: ['hwk', 'user', 'mfa'],
        authTime: fixture.clock.nowSec(),
        issuedAtSec: fixture.clock.nowSec(),
      };
      const mint = (over: Partial<typeof claims> = {}) => mintOwnerStepUpProof({
        claims: { ...claims, ...over },
        purpose: ENROL_APPROVE_PURPOSE,
        targetId: enrolApproveTargetId(opened.ceremonyRef),
        jti: `jti-adapter-${adapterCounter += 1}`,
        nowMs: Date.parse(fixture.clock.nowIso()),
        expectedClientId: SITE_CLIENT_ID,
      });
      // A service principal: sub == client_id, no acr/amr/auth_time.
      expect(mint({ sub: 'sentropic-remote', acr: undefined, amr: undefined }))
        .toEqual({ ok: false, code: 'owner-human-session-required' });
      // A bearer or password session never carries the passkey-fresh proof.
      expect(mint({ acr: 'urn:sentropic:loa:bearer' }))
        .toEqual({ ok: false, code: 'step-up-assurance-refused' });
      expect(mint({ amr: ['pwd'] })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      // The authentication instant is bounded by max_age.
      expect(mint({ authTime: fixture.clock.nowSec() - 601 }))
        .toEqual({ ok: false, code: 'step-up-proof-expired' });
      expect(mint({ authTime: undefined })).toEqual({ ok: false, code: 'step-up-auth-time-invalid' });
      // The minted proof is the canonical record and unlocks the act once.
      const minted = mint();
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;
      expect(minted.proof).toEqual({
        jti: minted.proof.jti,
        purpose: ENROL_APPROVE_PURPOSE,
        targetId: enrolApproveTargetId(opened.ceremonyRef),
        siteSessionId: SESSION.siteSessionId,
        userId: USER_ID,
        client: 'sentropic-remote',
        tenantId: 'sentropic',
        authTime: fixture.clock.nowSec(),
        expiresAt: Date.parse(fixture.clock.nowIso()) + 300_000,
      });
      expect(await fixture.authority.registerMintedStepUpProof(minted))
        .toEqual({ ok: true, value: { registered: true } });
      expect((await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: minted.proof,
      })).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });
});
