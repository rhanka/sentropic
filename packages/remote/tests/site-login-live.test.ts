import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { sealCookie } from '@sentropic/auth-hono/site-login';
import { Hono } from 'hono';
import { test } from 'node:test';
import {
  buildSiteLoginPolicy,
  createLibraryProofSource,
  createLiveAuth,
  createSessionClaimsRegistry,
} from '../src/auth/site-login-live.ts';
import type { LiveAuthPolicyInput } from '../src/auth/site-login-live.ts';
import { decodeSessionKeyFile } from '../src/main.ts';
import { createStepUpGate } from '../src/server/step-up.ts';
import { passkeyFreshAcr } from '../src/ports/remote.ts';

const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
const sessionKey = randomBytes(32);
const cookieName = '__Host-remote_session';

function policyInput(overrides: Partial<LiveAuthPolicyInput> = {}): LiveAuthPolicyInput {
  return {
    publicOrigin: 'https://preprod.remote.sent-tech.ca',
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    issuer: 'https://identity.example.org/remote',
    clientId: 'remote-preprod',
    clientSecret: 'test-client-secret',
    redirectUri: 'https://preprod.remote.sent-tech.ca/auth/callback',
    cookieName,
    sessionKey,
    allowedUserIds: ['owner-sub'],
    allowedStepUpReturnPaths: ['/auth/step-up/done'],
    stepUpJtiStore: undefined,
    maxStepUpProofAgeSeconds: 300,
    now: () => nowMs,
    ...overrides,
  };
}

function sessionRequest(cookieValue: string | null): Request {
  const headers: Record<string, string> = { origin: 'https://preprod.remote.sent-tech.ca' };
  if (cookieValue !== null) headers.cookie = `${cookieName}=${cookieValue}`;
  return new Request('https://preprod.remote.sent-tech.ca/ws/v1', { headers });
}

async function sealedSessionCookie(): Promise<{ cookie: string; loginJti: string }> {
  const loginJti = randomUUID();
  const session = {
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(nowMs / 1000),
    email: 'owner@example.org',
    emailVerified: true,
    expiresAt: nowMs + 8 * 60 * 60_000,
    issuedAt: nowMs,
    loginJti,
    meshId: 'remote-preprod',
    site: 'remote',
    siteSessionId: 'sess-live-1',
    tenantId: 'sentropic',
    userId: 'owner-sub',
  };
  return { cookie: await sealCookie(session, sessionKey, 'session'), loginJti };
}

test('BLOCKER-5: the live auth stack builds on the real library, redacts secrets, and disables POST /auth/step-up', async () => {
  const live = createLiveAuth(buildSiteLoginPolicy(policyInput()));
  assert.equal(await live.backend.isAvailable(), true);
  assert.equal(await live.proofSource.isAvailable(), true);
  assert.equal(live.ceremony.initiation, 'programmatic');
  const exposed = JSON.stringify(live.handle.policy);
  assert.ok(!exposed.includes('test-client-secret'), 'client secret must not leak through the handle');
  // The 32-byte key cannot appear as UTF-8, but the handle must not carry it at all.
  assert.equal('sessionKey' in live.handle.policy, false);
  assert.equal('previousSessionKey' in live.handle.policy, false);

  const app = new Hono();
  live.backend.mount(app, { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } });
  const disabled = await app.request('/auth/step-up', { method: 'POST' });
  assert.equal(disabled.status, 404);
  assert.match(await disabled.text(), /step_up_route_disabled/u);
  const anonymous = await app.request('/auth/session');
  assert.equal(anonymous.status, 401);
});

test('a sealed session without the passkey acr/amr is not marked verified', async () => {
  const live = createLiveAuth(buildSiteLoginPolicy(policyInput()));
  const loginJti = randomUUID();
  const cookie = await sealCookie({
    acr: 'password', amr: ['user'], authTime: Math.floor(nowMs / 1000),
    expiresAt: nowMs + 8 * 60 * 60_000, issuedAt: nowMs, loginJti,
    meshId: 'remote-preprod', site: 'remote', siteSessionId: 'sess-live-weak',
    tenantId: 'sentropic', userId: 'owner-sub',
  }, sessionKey, 'session');
  const session = await live.backend.authorizeWebSocket(sessionRequest(cookie));
  assert.equal(session?.passkeyVerified, false, 'no passkey acr/amr, no routine-control provenance');
});

test('BLOCKER-5: a real sealed session authorizes the socket and pending proofs stay non-consuming', async () => {
  const live = createLiveAuth(buildSiteLoginPolicy(policyInput()));
  const { cookie, loginJti } = await sealedSessionCookie();
  const session = await live.backend.authorizeWebSocket(sessionRequest(cookie));
  assert.ok(session);
  assert.equal(session?.siteSessionId, 'sess-live-1');
  assert.equal(session?.userId, 'owner-sub');
  assert.equal(session?.meshId, 'remote-preprod');
  assert.equal(session?.tenantId, 'sentropic');
  assert.equal(session?.loginJti, loginJti);
  assert.equal(session?.passkeyVerified, true, 'a passkey-fresh hwk/user/mfa session is marked server-side');

  // No proof minted yet: pending, and polling burns nothing.
  const request = {
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    purpose: 'operate-acquire' as const,
    targetId: 'remote-preprod:conn-1:chal-1',
    binding: { kind: 'connection' as const, value: 'conn-1' },
    meshId: 'remote-preprod' as const,
    tenantId: 'sentropic' as const,
    loginJti,
  };
  assert.equal(await live.proofSource.readProof(request), null);
  assert.equal(await live.proofSource.readProof(request), null);
});

test('BLOCKER-5: the live proof source composes session claims onto the library proof', async () => {
  const claims = createSessionClaimsRegistry();
  const stepUpAuthTime = Math.floor(nowMs / 1000);
  const libraryProof = {
    jti: randomUUID(),
    purpose: 'operate-acquire' as const,
    targetId: 'remote-preprod:conn-1:chal-1',
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    client: 'remote-preprod',
    tenantId: 'sentropic',
    authTime: stepUpAuthTime,
    expiresAt: nowMs + 300_000,
  };
  const stubHandle = { peekStepUpProof: () => libraryProof };
  const source = createLibraryProofSource(stubHandle, claims, { now: () => nowMs });
  claims.note({
    siteSessionId: 'sess-live-1',
    site: 'remote',
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    userId: 'owner-sub',
    email: '',
    emailVerified: true,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: stepUpAuthTime - 600,
    loginJti: 'login-jti-1',
    issuedAt: nowMs - 600_000,
    expiresAt: nowMs + 8 * 60 * 60_000,
  });
  const proof = await source.readProof({
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    purpose: 'operate-acquire',
    targetId: 'remote-preprod:conn-1:chal-1',
    binding: { kind: 'connection', value: 'conn-1' },
  });
  assert.ok(proof);
  assert.equal(proof?.acr, passkeyFreshAcr);
  assert.deepEqual(proof?.amr, ['hwk', 'user', 'mfa']);
  // NEW-BLOCKER-1: the step-up's own auth_time, not the login one.
  assert.equal(proof?.authTime, stepUpAuthTime);
  assert.notEqual(proof?.authTime, stepUpAuthTime - 600);
  // No login-issued bound and no copied binding: the gate grants exactly the
  // server-derived request binding.
  assert.equal(proof?.issuedAtMs, undefined);
  assert.equal(proof?.binding, undefined);
  assert.equal(proof?.loginJti, 'login-jti-1');
  assert.equal(proof?.meshId, 'remote-preprod');
  assert.equal(proof?.tenantId, 'sentropic');
});

test('NEW-MAJOR-1: a seen-but-vanished proof surfaces so the gate distinguishes replay via the checked path', async () => {
  const claims = createSessionClaimsRegistry();
  claims.note({
    siteSessionId: 'sess-live-1',
    site: 'remote',
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    userId: 'owner-sub',
    email: '',
    emailVerified: true,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(nowMs / 1000),
    loginJti: 'login-jti-1',
    issuedAt: nowMs,
    expiresAt: nowMs + 8 * 60 * 60_000,
  });
  const minted = {
    jti: randomUUID(),
    purpose: 'operate-acquire' as const,
    targetId: 't-1',
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    client: 'remote-preprod',
    tenantId: 'sentropic',
    authTime: Math.floor(nowMs / 1000),
    expiresAt: nowMs + 60_000,
  };
  let live: typeof minted | null = minted;
  let wallClock = nowMs;
  const source = createLibraryProofSource(
    { peekStepUpProof: () => live },
    claims,
    { now: () => wallClock },
  );
  const request = {
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    purpose: 'operate-acquire' as const,
    targetId: 't-1',
    binding: { kind: 'connection' as const, value: 'conn-1' },
  };
  const seen = await source.readProof(request);
  assert.ok(seen, 'minted proof is visible');
  live = null;
  // NEW-MAJOR-1: a vanished previously-seen proof surfaces immediately so
  // the gate distinguishes a replay or expiry through its checked path
  // (where every mandatory check runs before any library consumption),
  // instead of polling pending forever. Never-minted stays pending.
  const surfacedImmediate = await source.readProof(request);
  assert.ok(surfacedImmediate, 'vanished unexpired proof surfaces for the checked path');
  assert.equal(surfacedImmediate?.jti, minted.jti);
  wallClock = nowMs + 120_000;
  const surfaced = await source.readProof(request);
  assert.ok(surfaced, 'expired proof still surfaces so the gate reports expiry, not pending');
  assert.equal(surfaced?.jti, minted.jti);
});

test('BLOCKER-5: the gate refuses an expired composed proof (no pending forever)', async () => {
  const gate = createStepUpGate({
    proofSource: {
      readProof: async () => ({
        jti: randomUUID(),
        siteSessionId: 's',
        userId: 'u',
        purpose: 'operate-acquire' as const,
        targetId: 't',
        expiresAtMs: nowMs - 1,
        binding: { kind: 'connection' as const, value: 'c' },
        acr: passkeyFreshAcr,
        amr: ['hwk', 'user', 'mfa'],
        authTime: Math.floor(nowMs / 1000),
      }),
    },
    jtiStore: { consumeOnce: async () => true, isReady: () => true },
    clock: { now: () => nowMs, schedule: () => () => {} },
  });
  const result = await gate.consumeStepUpProof({
    siteSessionId: 's',
    userId: 'u',
    purpose: 'operate-acquire',
    targetId: 't',
    binding: { kind: 'connection', value: 'c' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'step-up-expired');
});

test('NEW-BLOCKER-1: a step-up ten minutes after login succeeds on the step-up auth_time', async () => {
  const loginAuthTime = Math.floor(nowMs / 1000) - 600;
  const stepUpAuthTime = Math.floor(nowMs / 1000);
  const jti = randomUUID();
  const claims = createSessionClaimsRegistry();
  claims.note({
    siteSessionId: 'sess-live-1',
    site: 'remote',
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    userId: 'owner-sub',
    email: '',
    emailVerified: true,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: loginAuthTime,
    loginJti: 'login-jti-1',
    issuedAt: nowMs - 600_000,
    expiresAt: nowMs + 8 * 60 * 60_000,
  });
  const live = {
    jti,
    purpose: 'operate-acquire' as const,
    targetId: 'remote-preprod:conn-1:chal-1',
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    client: 'remote-preprod',
    tenantId: 'sentropic',
    authTime: stepUpAuthTime,
    expiresAt: nowMs + 300_000,
  };
  const source = createLibraryProofSource(
    { peekStepUpProof: () => live },
    claims,
    { now: () => nowMs },
  );
  const consumed = new Set<string>();
  const gate = createStepUpGate({
    proofSource: source,
    jtiStore: {
      consumeOnce: async (candidate: string) => {
        if (consumed.has(candidate)) return false;
        consumed.add(candidate);
        return true;
      },
      isReady: () => true,
    },
    clock: { now: () => nowMs, schedule: () => () => {} },
  });
  const request = {
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    purpose: 'operate-acquire' as const,
    targetId: 'remote-preprod:conn-1:chal-1',
    binding: { kind: 'connection' as const, value: 'conn-1' },
    meshId: 'remote-preprod' as const,
    tenantId: 'sentropic' as const,
    loginJti: 'login-jti-1',
  };
  const first = await gate.consumeStepUpProof(request);
  assert.equal(first.ok, true, 'fresh step-up ten minutes after login must succeed');
  // A replayed proof (same jti) fails single-use, even though the step-up
  // auth_time is still fresh.
  const replay = await gate.consumeStepUpProof(request);
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'step-up-already-consumed');
});

test('NEW-BLOCKER-1: a stale step-up auth_time is refused even with a fresh login', async () => {
  const staleAuthTime = Math.floor(nowMs / 1000) - 600;
  const claims = createSessionClaimsRegistry();
  claims.note({
    siteSessionId: 'sess-live-1',
    site: 'remote',
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    userId: 'owner-sub',
    email: '',
    emailVerified: true,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(nowMs / 1000),
    loginJti: 'login-jti-1',
    issuedAt: nowMs,
    expiresAt: nowMs + 8 * 60 * 60_000,
  });
  const live = {
    jti: randomUUID(),
    purpose: 'operate-acquire' as const,
    targetId: 'remote-preprod:conn-1:chal-1',
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    client: 'remote-preprod',
    tenantId: 'sentropic',
    authTime: staleAuthTime,
    expiresAt: nowMs + 300_000,
  };
  const source = createLibraryProofSource(
    { peekStepUpProof: () => live },
    claims,
    { now: () => nowMs },
  );
  const gate = createStepUpGate({
    proofSource: source,
    jtiStore: { consumeOnce: async () => true, isReady: () => true },
    clock: { now: () => nowMs, schedule: () => () => {} },
  });
  const result = await gate.consumeStepUpProof({
    siteSessionId: 'sess-live-1',
    userId: 'owner-sub',
    purpose: 'operate-acquire',
    targetId: 'remote-preprod:conn-1:chal-1',
    binding: { kind: 'connection', value: 'conn-1' },
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    loginJti: 'login-jti-1',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'step-up-expired');
});

test('BLOCKER-5: session-key files hold base64 of exactly 32 bytes', () => {
  const good = Buffer.from(randomBytes(32)).toString('base64');
  assert.equal(decodeSessionKeyFile(good, 'REMOTE_SESSION_KEY_REF').length, 32);
  assert.throws(() => decodeSessionKeyFile('aGk=', 'REMOTE_SESSION_KEY_REF'), /base64/);
  assert.throws(
    () => decodeSessionKeyFile(Buffer.from(randomBytes(33)).toString('base64'), 'REMOTE_SESSION_KEY_REF'),
    /base64/,
  );
  assert.throws(() => decodeSessionKeyFile('not-base64!!', 'REMOTE_SESSION_KEY_REF'), /base64/);
  assert.throws(() => decodeSessionKeyFile('aGk', 'REMOTE_SESSION_KEY_REF'), /base64/);
});
