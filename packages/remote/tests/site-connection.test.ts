import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { mountEnrollment } from '../src/server/enrollment-routes.ts';
import type { Enrollment } from '../src/server/enrollment-store.ts';
import { siteConnection, siteConnectionPath } from '../src/config/client-profile.ts';
import type { SiteConnection } from '../src/config/client-profile.ts';

const values: SiteConnection = {
  endpoint: 'wss://remote.example/trunk/v1',
  meshId: 'site-test',
  tenantId: 'tenant-test',
  enrolmentRef: 'enrol-test',
};

test('should build the typed site connection without any secret or owner id', () => {
  const built = siteConnection(values);
  assert.deepEqual(built, values);
  assert.deepEqual(Object.keys(built).sort(), ['endpoint', 'enrolmentRef', 'meshId', 'tenantId']);
});

function appWithOwner(owner: boolean) {
  const app = new Hono();
  const enrollment = {
    authority: {
      binding: { meshId: values.meshId, endpoint: values.endpoint },
      nowIso: () => '2026-01-01T00:00:00.000Z',
      start: async () => {},
      stop: () => {},
    },
    ownerUserId: 'owner-secret-id',
    enrolmentRef: values.enrolmentRef,
    serialized: (_ref: string, act: (tx: unknown) => unknown) => act({}),
    initialize: async () => {},
    lookup: async () => undefined,
  } as unknown as Enrollment;
  const siteLogin = {
    verifyOwnerSession: async () => owner ? {
      siteSessionId: 'site-session-1', meshId: values.meshId, tenantId: values.tenantId,
      userId: 'owner-secret-id', expiresAt: Date.now() + 60_000,
    } : null,
  };
  const auth = {
    claims: new Map([['site-session-1', { userId: 'owner-secret-id' }]]),
    handle: { policy: { tenantId: values.tenantId } },
  };
  mountEnrollment(app, enrollment, 'https://remote.example',
    siteLogin as never, auth as never, {} as never);
  return app;
}

test('should serve the site connection to the signed-in owner without a client profile', async () => {
  const app = appWithOwner(true);
  const res = await app.request(siteConnectionPath);
  assert.equal(res.status, 200);
  const body = await res.json() as Record<string, unknown>;
  assert.deepEqual(body, values);
  assert.equal('command' in body, false);
  assert.equal('ownerUserId' in body, false);
  assert.equal('userId' in body, false);
  assert.equal(JSON.stringify(body).includes('owner-secret-id'), false);
});

test('should refuse the site connection without an owner session', async () => {
  const app = appWithOwner(false);
  const res = await app.request(siteConnectionPath);
  assert.equal(res.status, 401);
});
