// RM-E increment 6 — public mount, bootstrap and audit: the single
// enabled `/apps` module mounted at `/` carrying ceremony open/poll,
// browser approval, `/refresh/*`, `/step-up/confirm`, `/habit/reset`,
// revoke and first-login bootstrap; non-browser header refusal, exact
// origin + site-login session gates, no token/cookie issuance, failing
// audit writer fencing the approval transaction, and no renewal route.
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  CLIENT_META,
  SESSION,
  USER_ID,
  doRefresh,
  enrolNode,
  makeAuthority,
  makeKey,
  makeStore,
  mintProof,
  type AuthorityFixture,
  type TestKey,
} from './enrolment-testkit.js';
import {
  createClusterMeshPlugin,
  createClusterMeshRuntime,
} from '../../src/index.js';
import {
  createEnrolmentNamespaceModule,
  anomalyStepUpTargetId,
  enrolRevokeInstanceTargetId,
  enrolRevokeTargetId,
  signEnrolmentPayload,
  type EnrolmentAuthority,
} from '../../src/node-enrolment/index.js';

const ORIGIN = 'https://remote.sent-tech.ca';

const resolveSession = (request: Request) => {
  const cookie = request.headers.get('cookie') ?? '';
  if (cookie.includes('__Host-remote_session=other')) {
    return {
      userId: 'user-2', siteSessionId: 'site-other', via: 'site-login',
      acr: SESSION.assurance.acr, amr: SESSION.assurance.amr,
    };
  }
  if (cookie.includes('__Host-remote_session=ok')) {
    return { ...SESSION, via: 'site-login', acr: SESSION.assurance.acr, amr: SESSION.assurance.amr };
  }
  if (cookie.includes('session=legacy')) {
    return { userId: USER_ID, siteSessionId: SESSION.siteSessionId, via: 'legacy-session' };
  }
  return null;
};

const mountApp = (authority: EnrolmentAuthority) => {
  const runtime = createClusterMeshRuntime({
    generationId: 'rme-http-gen',
    config: { capacity: { poolSize: 1 } },
    context: { async verify() { throw new Error('not invoked'); } },
    registration: { async authorize() { return { ok: false, reason: 'missing_registration' } as const; } },
    receipts: { append: vi.fn(async () => undefined) },
  });
  const module = createEnrolmentNamespaceModule({
    authority,
    publicOrigin: ORIGIN,
    resolveSiteSession: resolveSession,
  });
  expect(module.namespace).toBe('/apps');
  expect(module.enabled).toBe(true);
  const plugin = createClusterMeshPlugin({ runtime, namespaces: [module], mounts: { '/apps': '/' } });
  const app = new Hono();
  app.route('/', plugin);
  return app;
};

const postJson = (app: Hono, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const signedOpenBody = (fixture: AuthorityFixture, key: TestKey, nodeId = 'node-http') => {
  const authority = fixture.authority;
  const core = {
    meshId: 'remote-prod',
    endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    userId: USER_ID,
    nodeId,
    publicKey: key.publicKey,
    deviceName: 'http-laptop',
    clientMeta: CLIENT_META,
    usages: ['sessions.observe', 'sessions.operate'],
    workspaceScope: 'personal',
    instances: [],
  };
  return {
    ...core,
    sig: signEnrolmentPayload(key.privateKey, authority.ceremonyOpenPayload(core)),
  };
};

describe('RM-E public HTTP mount (one /apps module)', () => {
  it('runs ceremony open, poll and approve over HTTP with no token issued', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const key = makeKey();
      // Non-browser routes refuse Cookie and Origin outright.
      const withCookie = await postJson(app, '/enrolment/v1/ceremony/open', signedOpenBody(fixture, key), {
        cookie: '__Host-remote_session=ok',
      });
      expect(withCookie.status).toBe(400);
      expect((await withCookie.json()).code).toBe('non-browser-header-forbidden');
      const withOrigin = await postJson(app, '/enrolment/v1/ceremony/open', signedOpenBody(fixture, key), {
        origin: ORIGIN,
      });
      expect(withOrigin.status).toBe(400);

      const opened = await postJson(app, '/enrolment/v1/ceremony/open', signedOpenBody(fixture, key));
      expect(opened.status).toBe(200);
      expect(opened.headers.get('set-cookie')).toBeNull();
      const openedBody = await opened.json() as { ceremonyRef: string; code: string; pollNonce: string };
      expect(JSON.stringify(openedBody)).not.toContain('token');
      const pollBad = await postJson(app, '/enrolment/v1/ceremony/poll', {
        ceremonyRef: openedBody.ceremonyRef, pollNonce: openedBody.pollNonce, sig: 'AAAA',
      });
      expect((await pollBad.json()).status).toBe('unknown');
      const pollBody = {
        ceremonyRef: openedBody.ceremonyRef,
        pollNonce: openedBody.pollNonce,
        sig: signEnrolmentPayload(key.privateKey, {
          action: 'enrol.ceremony-poll',
          ceremonyRef: openedBody.ceremonyRef,
          pollNonce: openedBody.pollNonce,
        }),
      };
      const polled = await postJson(app, '/enrolment/v1/ceremony/poll', pollBody);
      const polledJson = await polled.json() as { status: string; pollNonce: string };
      expect(polledJson.status).toBe('pending');

      // Browser approval gates: session, legacy cookie, exact origin.
      const view = (headers: Record<string, string>) => postJson(app, '/enrolment/v1/ceremony/approve-view', {
        ceremonyRef: openedBody.ceremonyRef, code: openedBody.code,
      }, headers);
      expect((await view({ origin: ORIGIN })).status).toBe(401);
      expect(((await (await view({ origin: ORIGIN, cookie: 'session=legacy' })).json()).code)).toBe('legacy-session-refused');
      expect(((await (await view({ origin: 'https://evil.example', cookie: '__Host-remote_session=ok' })).json()).code)).toBe('origin-refused');
      const goodView = await view({ origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(goodView.status).toBe(200);
      const viewJson = await goodView.json() as { usages: string[]; maxEnrolmentAgeDays: number };
      expect(viewJson.usages).toEqual(['sessions.observe', 'sessions.operate']);
      expect(viewJson.maxEnrolmentAgeDays).toBe(90);

      const approved = await postJson(app, '/enrolment/v1/ceremony/approve', {
        ceremonyRef: openedBody.ceremonyRef,
        code: openedBody.code,
        proofJti: (await mintProof(fixture, { targetId: openedBody.ceremonyRef })).jti,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(approved.status).toBe(200);
      expect(approved.headers.get('set-cookie')).toBeNull();
      const approvedJson = await approved.json() as { enrolmentRef: string; status: string };
      expect(approvedJson.status).toBe('live');
      const enrolledPoll = await postJson(app, '/enrolment/v1/ceremony/poll', {
        ceremonyRef: openedBody.ceremonyRef,
        pollNonce: polledJson.pollNonce,
        sig: signEnrolmentPayload(key.privateKey, {
          action: 'enrol.ceremony-poll',
          ceremonyRef: openedBody.ceremonyRef,
          pollNonce: polledJson.pollNonce,
        }),
      });
      const enrolledJson = await enrolledPoll.json() as { status: string; enrolmentRef: string };
      expect(enrolledJson.status).toBe('enrolled');
      expect(enrolledJson.enrolmentRef).toBe(approvedJson.enrolmentRef);
    } finally {
      fixture.close();
    }
  });

  it('serves stateless refresh challenge and signed refresh, refusing browser headers', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const forbidden = await postJson(app, '/enrolment/v1/refresh/challenge', {
        meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
        tenantId: 'sentropic', enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
      }, { cookie: 'anything=1' });
      expect(forbidden.status).toBe(400);
      const challengeResponse = await postJson(app, '/enrolment/v1/refresh/challenge', {
        meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
        tenantId: 'sentropic', enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
      });
      expect(challengeResponse.status).toBe(200);
      const challenge = await challengeResponse.json() as { refreshNonce: string; serverTime: string };
      const core = {
        meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
        tenantId: 'sentropic', enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
        refreshNonce: challenge.refreshNonce, clientMeta: CLIENT_META,
        clientTime: fixture.clock.nowIso(),
      };
      const refreshed = await postJson(app, '/enrolment/v1/refresh', {
        ...core,
        sig: signEnrolmentPayload(key.privateKey, fixture.authority.refreshCore(core)),
      });
      expect(refreshed.status).toBe(200);
      const refreshedJson = await refreshed.json() as { serverTime: string; hardExpiresAt: string };
      expect(refreshedJson.serverTime).toBeTruthy();
      expect(refreshedJson.hardExpiresAt).toBe('2027-03-09T10:00:00.000Z');
      // Oversize refresh bodies are refused before parsing.
      const oversize = await postJson(app, '/enrolment/v1/refresh', { blob: 'x'.repeat(5000) });
      expect(oversize.status).toBe(413);
      void doRefresh;
    } finally {
      fixture.close();
    }
  });

  it('confirms anomaly step-up and resets habits over HTTP behind session gates', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'other/1.0.0', platform: 'linux', arch: 'x64' },
      });
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(pending?.stepUpRequired).toBe(true);
      // The owner answers the fence after it was raised, with a proof minted
      // for this challenge and this session; the earlier synthetic
      // `stepUpIssuedAt` field is gone from the canonical record.
      fixture.clock.advanceMs(1000);
      const proof = await mintProof(fixture, {
        purpose: 'anomaly-step-up',
        targetId: anomalyStepUpTargetId(record.enrolmentRef, pending?.stepUpChallengeId ?? ''),
      });
      const unauthenticated = await postJson(app, '/enrolment/v1/step-up/confirm', {
        enrolmentRef: record.enrolmentRef, proofJti: proof.jti,
      }, { origin: ORIGIN });
      expect(unauthenticated.status).toBe(401);
      const confirmed = await postJson(app, '/enrolment/v1/step-up/confirm', {
        enrolmentRef: record.enrolmentRef, proofJti: proof.jti, heldAction: 'sessions.operate',
      }, { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(confirmed.status).toBe(200);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.stepUpRequired).toBe(false);
      const otherReset = await postJson(app, '/enrolment/v1/habit/reset', {
        enrolmentRef: record.enrolmentRef,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=other' });
      expect(otherReset.status).toBe(403);
      const reset = await postJson(app, '/enrolment/v1/habit/reset', {
        enrolmentRef: record.enrolmentRef,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(reset.status).toBe(200);
    } finally {
      fixture.close();
    }
  });

  it('revokes through HTTP and mounts no ceremony-free renewal route', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const { approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const renewal = await postJson(app, '/enrolment/v1/renew', { enrolmentRef: record.enrolmentRef },
        { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(renewal.status).toBe(404);
      const revoked = await postJson(app, '/enrolment/v1/revoke', {
        enrolmentRef: record.enrolmentRef,
        proofJti: (await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: enrolRevokeTargetId(record.enrolmentRef),
        })).jti,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(revoked.status).toBe(200);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('revoked');
    } finally {
      fixture.close();
    }
  });

  it('revokes as verified tenant-admin and workspace-admin over HTTP', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      const app = mountApp(fixture.authority);
      const adminHeaders = { origin: ORIGIN, cookie: '__Host-remote_session=other' };
      const first = await enrolNode(fixture, { nodeId: 'node-admin-1' });
      const firstRef = first.approved.enrolment.enrolmentRef;
      const adminProof = () => mintProof(fixture, {
        purpose: 'enrol-revoke', targetId: enrolRevokeTargetId(firstRef),
        userId: 'user-2', siteSessionId: 'site-other',
      });
      // A claimed role without the membership row still refuses.
      const claimed = await postJson(app, '/enrolment/v1/revoke', {
        enrolmentRef: firstRef, actorRole: 'tenant-admin', proofJti: (await adminProof()).jti,
      }, adminHeaders);
      expect(claimed.status).toBe(400);
      expect((await claimed.json()).code).toBe('revoke-not-authorized');
      shared.database.prepare(
        'INSERT INTO cme_tenant_members (mesh_id, tenant_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run('remote-prod', 'sentropic', 'user-2', 'tenant-admin', fixture.clock.nowIso());
      const revoked = await postJson(app, '/enrolment/v1/revoke', {
        enrolmentRef: firstRef, actorRole: 'tenant-admin', proofJti: (await adminProof()).jti,
      }, adminHeaders);
      expect(revoked.status).toBe(200);
      expect((await fixture.authority.store.findEnrolment(firstRef))?.revokedBy)
        .toBe('tenant-admin');
      const second = await enrolNode(fixture, { nodeId: 'node-admin-2' });
      const secondRef = second.approved.enrolment.enrolmentRef;
      const wsRevoked = await postJson(app, '/enrolment/v1/revoke', {
        enrolmentRef: secondRef, actorRole: 'workspace-admin', actorWorkspaceId: 'personal',
        proofJti: (await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: enrolRevokeTargetId(secondRef),
        })).jti,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(wsRevoked.status).toBe(200);
      expect((await fixture.authority.store.findEnrolment(secondRef))?.revokedBy)
        .toBe('workspace-admin');
    } finally {
      fixture.close();
    }
  });

  it('revokes one instance as verified tenant-admin over HTTP', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      shared.database.prepare(
        'INSERT INTO cme_tenant_members (mesh_id, tenant_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run('remote-prod', 'sentropic', 'user-2', 'tenant-admin', fixture.clock.nowIso());
      const app = mountApp(fixture.authority);
      const { approved } = await enrolNode(fixture, {
        instances: [{ instanceId: 'inst-http', key: makeKey() }],
      });
      const revoked = await postJson(app, '/enrolment/v1/revoke', {
        enrolmentRef: approved.enrolment.enrolmentRef,
        instanceId: 'inst-http',
        actorRole: 'tenant-admin',
        proofJti: (await mintProof(fixture, {
          purpose: 'enrol-revoke',
          targetId: enrolRevokeInstanceTargetId(approved.enrolment.enrolmentRef, 'inst-http'),
          userId: 'user-2', siteSessionId: 'site-other',
        })).jti,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=other' });
      expect(revoked.status).toBe(200);
      const stored = await fixture.authority.store.findEnrolment(approved.enrolment.enrolmentRef);
      expect(stored?.status).toBe('live');
      const instance = stored?.instances.find((entry) => entry.instanceId === 'inst-http');
      expect(instance?.status).toBe('revoked');
      expect(instance?.revokedBy).toBe('tenant-admin');
    } finally {
      fixture.close();
    }
  });

  it('runs clause 26 startup rewrite and sweeps through the mounted module', async () => {
    const shared = await makeStore();
    const first = await makeAuthority({ sharedStore: shared });
    try {
      const { approved } = await enrolNode(first);
      const enrolmentRef = approved.enrolment.enrolmentRef;
      const lifecycle: string[] = [];
      const lowered = await makeAuthority({
        sharedStore: shared,
        config: { maxEnrolmentAgeDays: 30, refreshWindowDays: 14 },
        onLifecycle: (event) => { lifecycle.push(event.kind); },
      });
      try {
        lowered.clock.advanceDays(45);
        // No manual start(): mounting wires clause 26 by itself.
        const app = mountApp(lowered.authority);
        const probe = await postJson(app, '/enrolment/v1/ceremony/poll', {
          ceremonyRef: 'cerem_unknown', pollNonce: 'nonce', sig: 'AAAA',
        });
        expect(probe.status).toBe(200);
        const stored = await lowered.authority.store.findEnrolment(enrolmentRef);
        expect(stored?.hardExpiresAt).toBe('2027-01-08T10:00:00.000Z');
        expect(stored?.status).toBe('hard-expired');
        expect(lifecycle).toContain('hard-expired');
      } finally {
        lowered.authority.stop();
        lowered.close();
      }
    } finally {
      first.close();
    }
  });

  it('refuses malformed ceremony open shapes with a typed 400', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const good = signedOpenBody(fixture, makeKey(), 'node-shape');
      const badUsages = await postJson(app, '/enrolment/v1/ceremony/open', {
        ...good, usages: 'sessions.observe',
      });
      expect(badUsages.status).toBe(400);
      expect((await badUsages.json()).code).toBe('ceremony-usages-invalid');
      const badInstances = await postJson(app, '/enrolment/v1/ceremony/open', {
        ...good, instances: { instanceId: 'inst-x' },
      });
      expect(badInstances.status).toBe(400);
      expect((await badInstances.json()).code).toBe('ceremony-instances-invalid');
      const badEntry = await postJson(app, '/enrolment/v1/ceremony/open', {
        ...good, instances: [null],
      });
      expect(badEntry.status).toBe(400);
      expect((await badEntry.json()).code).toBe('ceremony-instances-invalid');
    } finally {
      fixture.close();
    }
  });

  it('bootstraps first login on an empty store exactly once', async () => {
    const fixture = await makeAuthority();
    try {
      // Bootstrap a second tenant through the mounted module.
      const app = mountApp(fixture.authority);
      const headers = { origin: ORIGIN, cookie: '__Host-remote_session=ok' };
      const first = await postJson(app, '/enrolment/v1/bootstrap/first-login', { tenantId: 'second-tenant' }, headers);
      expect(first.status).toBe(200);
      expect((await first.json()).created).toBe(true);
      const repeat = await postJson(app, '/enrolment/v1/bootstrap/first-login', { tenantId: 'second-tenant' }, headers);
      expect((await repeat.json()).created).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('refuses oversize bodies by declared length and while streaming', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const declared = await app.request('/enrolment/v1/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '500000' },
        body: JSON.stringify({ meshId: 'remote-prod' }),
      });
      expect(declared.status).toBe(413);
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          if (pulled > 40) {
            controller.close();
            return;
          }
          controller.enqueue(new TextEncoder().encode('x'.repeat(256)));
        },
      });
      const streamed = await app.request('/enrolment/v1/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stream,
        // Required by undici for stream bodies; ignored elsewhere.
        duplex: 'half',
      } as RequestInit);
      expect(streamed.status).toBe(413);
      expect(pulled).toBeLessThan(40);
    } finally {
      fixture.close();
    }
  });

  it('returns the displayed step-up snapshot to its owner only', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'other/1.0.0', platform: 'linux', arch: 'x64' },
      });
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      const other = await postJson(app, '/enrolment/v1/step-up/view', {
        enrolmentRef: record.enrolmentRef,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=other' });
      expect(other.status).toBe(403);
      const view = await postJson(app, '/enrolment/v1/step-up/view', {
        enrolmentRef: record.enrolmentRef,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(view.status).toBe(200);
      const body = await view.json() as {
        enrolmentRef: string;
        snapshot: { source: string; signalCodes: string[]; clientMeta: { clientVersion: string } };
      };
      expect(body.enrolmentRef).toBe(record.enrolmentRef);
      expect(body.snapshot).toEqual(pending?.stepUpSnapshot);
      expect(body.snapshot.signalCodes).toEqual(['client.meta_change']);
    } finally {
      fixture.close();
    }
  });

  it('ignores proof objects in the body and accepts only a minted proofJti', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture.authority);
      const key = makeKey();
      const opened = await postJson(app, '/enrolment/v1/ceremony/open', signedOpenBody(fixture, key, 'node-jti'));
      const openedBody = await opened.json() as { ceremonyRef: string; code: string };
      const headers = { origin: ORIGIN, cookie: '__Host-remote_session=ok' };
      const minted = await mintProof(fixture, { targetId: openedBody.ceremonyRef });
      // Even a verbatim copy of the minted proof in the body is not read.
      const forged = await postJson(app, '/enrolment/v1/ceremony/approve', {
        ceremonyRef: openedBody.ceremonyRef, code: openedBody.code, proof: minted,
      }, headers);
      expect(forged.status).toBe(401);
      expect((await forged.json()).code).toBe('step-up-required');
      const approved = await postJson(app, '/enrolment/v1/ceremony/approve', {
        ceremonyRef: openedBody.ceremonyRef, code: openedBody.code, proofJti: minted.jti,
      }, headers);
      expect(approved.status).toBe(200);
    } finally {
      fixture.close();
    }
  });

  it('fences approval when the audit writer fails and persists nothing', async () => {
    const failingAudit = {
      async append(): Promise<void> {
        throw new Error('sink unavailable');
      },
    };
    const fixture = await makeAuthority({ audit: failingAudit });
    try {
      const app = mountApp(fixture.authority);
      const key = makeKey();
      const opened = await postJson(app, '/enrolment/v1/ceremony/open', signedOpenBody(fixture, key));
      expect(opened.status).toBe(200);
      const openedBody = await opened.json() as { ceremonyRef: string; code: string };
      const approved = await postJson(app, '/enrolment/v1/ceremony/approve', {
        ceremonyRef: openedBody.ceremonyRef,
        code: openedBody.code,
        proofJti: (await mintProof(fixture, { targetId: openedBody.ceremonyRef })).jti,
      }, { origin: ORIGIN, cookie: '__Host-remote_session=ok' });
      expect(approved.status).toBe(503);
      expect((await approved.json()).code).toBe('audit-unavailable');
      expect(await fixture.authority.store.findEnrolmentByTuple({
        meshId: 'remote-prod', tenantId: 'sentropic', userId: USER_ID, nodeId: 'node-http',
      })).toBeNull();
      const ceremony = await fixture.authority.store.findCeremony(openedBody.ceremonyRef);
      expect(ceremony?.status).toBe('pending');
    } finally {
      fixture.close();
    }
  });
});

it.each(['', 'example/'])('records %s0.98.12 → 1.0.0 without another verification or promoting an unconfirmed habit', async name => {
  const fixture = await makeAuthority();
  try {
    const clientMeta = { ...CLIENT_META, clientVersion: name + '0.98.12' };
    const { key, approved } = await enrolNode(fixture, { clientMeta });
    const record = approved.enrolment;
    fixture.clock.advanceMs(1000);
    const upgraded = { ...clientMeta, clientVersion: name + '1.0.0' };
    const result = await doRefresh(fixture, key, record, { clientMeta: upgraded });
    expect(result).toMatchObject({ ok: true, value: { stepUpRequired: false } });
    const profile = await fixture.authority.store.readHabitProfile(record);
    expect(profile.lastObserved?.clientMeta).toEqual(upgraded);
    expect(profile.knownFingerprints).toMatchObject([{ clientFamily: name + '0', lastSeenAt: fixture.clock.nowIso() }]);
    expect(await doRefresh(fixture, key, record, {
      clientMeta: { ...upgraded, clientVersion: 'different/1.0.0' },
    })).toMatchObject({ ok: true, value: { stepUpRequired: true } });
  } finally {
    fixture.close();
  }
});
