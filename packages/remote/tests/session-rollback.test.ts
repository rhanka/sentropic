import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { sealCookie } from '@sentropic/auth-hono/site-login';
import { Hono } from 'hono';
import { buildSiteLoginPolicy, createLiveAuth } from '../src/auth/site-login-live.ts';
import { passkeyFreshAcr } from '../src/ports/remote.ts';

// The key-retirement checks for `deploy/ROLLBACK-r4.md`, "Session invalidation".
// Each `restart` builds live auth without a revocation store to model the
// session behavior of an older rollback image. The PostgreSQL restart and
// peer cases are covered by session-revocation-pg.test.ts.

const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';

function restart(sessionKey: Uint8Array, previousSessionKey?: Uint8Array) {
  return createLiveAuth(buildSiteLoginPolicy({
    publicOrigin: origin,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    issuer: 'https://identity.example.org/remote',
    clientId: 'remote',
    clientSecret: 'test-client-secret',
    redirectUri: origin + '/auth/callback',
    cookieName,
    sessionKey,
    ...(previousSessionKey ? { previousSessionKey } : {}),
    allowedUserIds: ['owner-sub'],
    allowedStepUpReturnPaths: ['/auth/step-up/done'],
    stepUpJtiStore: undefined,
    maxStepUpProofAgeSeconds: 300,
    now: () => nowMs,
  }));
}

async function cookieSealedWith(key: Uint8Array): Promise<string> {
  return `${cookieName}=${await sealCookie({
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(nowMs / 1000),
    email: 'owner@example.org',
    emailVerified: true,
    expiresAt: nowMs + 8 * 60 * 60_000,
    issuedAt: nowMs,
    loginJti: 'login-jti-rollback',
    meshId: 'remote-preprod',
    site: 'remote',
    siteSessionId: 'sess-rollback',
    tenantId: 'sentropic',
    userId: 'owner-sub',
  }, key, 'session')}`;
}

async function opens(live: ReturnType<typeof restart>, cookie: string): Promise<{ socket: boolean; http: number }> {
  const app = new Hono();
  live.backend.mount(app, { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } });
  const session = await live.backend.authorizeWebSocket(new Request(origin + '/ws/v1', { headers: { origin, cookie } }));
  return { socket: session !== null, http: (await app.request(origin + '/auth/session', { headers: { cookie } })).status };
}

test('replacing the session key invalidates every cookie issued before the rollback', async () => {
  const retired = randomBytes(32);
  const replacement = randomBytes(32);
  const oldCookie = await cookieSealedWith(retired);
  assert.deepEqual(await opens(restart(retired), oldCookie), { socket: true, http: 200 });

  // old-cookie-must-fail, on both the socket and the HTTP session route.
  assert.deepEqual(await opens(restart(replacement), oldCookie), { socket: false, http: 401 });
  // Reapplication under the replacement key serves new sessions and does not
  // revive the old ones.
  assert.deepEqual(await opens(restart(replacement), await cookieSealedWith(replacement)), { socket: true, http: 200 });
  assert.deepEqual(await opens(restart(replacement), oldCookie), { socket: false, http: 401 });
});

test('without a revocation store, a restart or a staged previous key accepts the old cookie', async () => {
  const retired = randomBytes(32);
  const oldCookie = await cookieSealedWith(retired);
  // This store-free fixture loses its local logout marker on restart. The
  // same key then opens the old cookie again.
  const running = restart(retired);
  const app = new Hono();
  running.backend.mount(app, { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } });
  const logout = await app.request(origin + '/auth/logout', { method: 'POST', headers: { origin, cookie: oldCookie } });
  assert.ok(logout.status < 400, 'the logout is accepted: ' + logout.status);
  assert.deepEqual(await opens(running, oldCookie), { socket: false, http: 401 });
  assert.deepEqual(await opens(restart(retired), oldCookie), { socket: true, http: 200 });
  // The previous-key slot keeps old cookies readable, which is its purpose in
  // a planned rotation and the reason a rollback never fills it.
  assert.deepEqual(await opens(restart(randomBytes(32), retired), oldCookie), { socket: true, http: 200 });
});
