// RM-E2 R23: browser approval and revocation accept only the human owner in an
// interactive passkey session; service, token, legacy, stale and cross-ceremony cases refuse.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  SESSION, enrolNode, makeAuthority, makeKey, mintProof, openCeremony,
} from './enrolment-testkit.js';
import { createEnrolmentRouter } from '../../src/node-enrolment/index.js';

const serviceSession = { ...SESSION, via: 'site-login' as const, principalKind: 'service' as const, interactive: true, authMethod: 'passkey' as const };
const tokenSession = { ...SESSION, via: 'site-login' as const, principalKind: 'human' as const, interactive: false, authMethod: 'token' as const };
const passwordSession = { ...SESSION, via: 'site-login' as const, principalKind: 'human' as const, interactive: true, authMethod: 'password' as const };
const legacySession = { userId: SESSION.userId, siteSessionId: SESSION.siteSessionId };
const ORIGIN = 'https://remote.sent-tech.ca';

const httpApp = (fixture: Awaited<ReturnType<typeof makeAuthority>>) => {
  const app = new Hono();
  app.route('/', createEnrolmentRouter({
    authority: fixture.authority,
    publicOrigin: ORIGIN,
    resolveSiteSession: (request) => {
      const cookie = request.headers.get('cookie') ?? '';
      if (cookie.includes('session=service')) return serviceSession;
      if (cookie.includes('session=owner')) return { ...SESSION, via: 'site-login' };
      return null;
    },
  }));
  return app;
};

const postJson = (app: Hono, path: string, body: unknown, headers: Record<string, string>) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

describe('RM-E2 owner gate (R23)', () => {
  it('refuses service, token, password and legacy sessions on approve without consuming the proof', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const proof = await mintProof(fixture, { targetId: opened.ceremonyRef });
      const attempt = (session: unknown) => fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: session as never, proof,
      });
      expect(await attempt(serviceSession)).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await attempt(tokenSession)).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await attempt(legacySession)).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await attempt(passwordSession)).toEqual({ ok: false, code: 'owner-passkey-session-required' });
      expect((await attempt(SESSION)).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('refuses service sessions on approve-view and deny, then accepts the owner', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const view = (session: unknown) => fixture.authority.ceremonyApprovalView({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: session as never,
      });
      expect(await view(serviceSession)).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect((await view(SESSION)).ok).toBe(true);
      const deny = (session: unknown) => fixture.authority.denyCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: session as never,
      });
      expect(await deny(serviceSession)).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await deny(tokenSession)).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect(await deny(SESSION)).toEqual({ ok: true, value: { denied: true } });
    } finally {
      fixture.close();
    }
  });

  it('refuses stale, non-passkey and cross-ceremony step-up proofs', async () => {
    const fixture = await makeAuthority();
    try {
      const first = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-a' });
      const second = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-b' });
      const approve = (opened: typeof first, proof: unknown) => fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: proof as never,
      });
      const staleIso = new Date(Date.parse(fixture.clock.nowIso()) - 601_000).toISOString();
      expect(await approve(first, await mintProof(fixture, {
        targetId: first.ceremonyRef, authTime: staleIso, stepUpIssuedAt: staleIso,
      }))).toEqual({ ok: false, code: 'step-up-proof-expired' });
      expect(await approve(first, await mintProof(fixture, {
        targetId: first.ceremonyRef, acr: 'password',
      }))).toEqual({ ok: false, code: 'step-up-assurance-refused' });
      expect(await approve(second, await mintProof(fixture, {
        targetId: first.ceremonyRef,
      }))).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      expect((await approve(second, await mintProof(fixture, {
        targetId: second.ceremonyRef,
      }))).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('refuses a service actor session on revoke, then accepts the owner', async () => {
    const fixture = await makeAuthority();
    try {
      const { approved } = await enrolNode(fixture);
      const ref = approved.enrolment.enrolmentRef;
      expect(await fixture.authority.revokeRecord({
        enrolmentRef: ref, actorUserId: SESSION.userId, actorSession: serviceSession as never,
      })).toEqual({ ok: false, code: 'owner-human-session-required' });
      expect((await fixture.authority.store.findEnrolment(ref))?.status).toBe('live');
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: ref, actorUserId: SESSION.userId, actorSession: SESSION,
      })).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('enforces the owner gate over HTTP on approve-view and revoke', async () => {
    const fixture = await makeAuthority();
    try {
      const app = httpApp(fixture);
      const key = makeKey();
      const opened = await openCeremony(fixture, { key });
      const viewBody = { ceremonyRef: opened.ceremonyRef, code: opened.code };
      const serviceView = await postJson(app, '/enrolment/v1/ceremony/approve-view', viewBody, {
        origin: ORIGIN, cookie: 'session=service',
      });
      expect(serviceView.status).toBe(403);
      expect((await serviceView.json()).code).toBe('owner-human-session-required');
      const ownerView = await postJson(app, '/enrolment/v1/ceremony/approve-view', viewBody, {
        origin: ORIGIN, cookie: 'session=owner',
      });
      expect(ownerView.status).toBe(200);
      const { approved } = await enrolNode(fixture, { nodeId: 'node-http-owner' });
      const ref = approved.enrolment.enrolmentRef;
      const serviceRevoke = await postJson(app, '/enrolment/v1/revoke', { enrolmentRef: ref }, {
        origin: ORIGIN, cookie: 'session=service',
      });
      expect(serviceRevoke.status).toBe(403);
      expect((await serviceRevoke.json()).code).toBe('owner-human-session-required');
      expect((await fixture.authority.store.findEnrolment(ref))?.status).toBe('live');
      const ownerRevoke = await postJson(app, '/enrolment/v1/revoke', { enrolmentRef: ref }, {
        origin: ORIGIN, cookie: 'session=owner',
      });
      expect(ownerRevoke.status).toBe(200);
    } finally {
      fixture.close();
    }
  });
});
