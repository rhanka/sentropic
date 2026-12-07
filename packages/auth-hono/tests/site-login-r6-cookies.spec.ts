import { describe, expect, it } from 'vitest';

import { sealCookie } from '../src/site-login/index.js';

import { PUBLIC_ORIGIN, readSetCookie } from './__fixtures__/site-login/fake-idp.js';
import { TEST_SESSION_KEY } from './__fixtures__/site-login/policy.js';
import {
  PREAUTH_COOKIE,
  SESSION_COOKIE,
  STEP_UP_COOKIE,
  bootSiteLogin,
  sessionRequest,
  startStepUp,
} from './__fixtures__/site-login/boot.js';

// RV-1148 B1/B4: every sealed cookie is type-bound (AAD) and `readSession` /
// `authorizeWebSocket` resolve null — never reject — on duplicate cookies.

describe('r6 B1 — sealed cookies are type-bound: no cross-type substitution', () => {
  it('a preauth cookie is not accepted as a session cookie (readSession, authorizeWebSocket, GET /auth/session)', async () => {
    const fixture = await bootSiteLogin();
    const anon = await fixture.login.router.request('/auth/login');
    const preauth = readSetCookie(anon, PREAUTH_COOKIE) ?? '';

    await expect(
      fixture.login.readSession(sessionRequest(fixture, `${SESSION_COOKIE}=${preauth}`)),
    ).resolves.toBeNull();
    await expect(
      fixture.login.authorizeWebSocket(
        new Request(`${PUBLIC_ORIGIN}/ws/v1`, {
          headers: { cookie: `${SESSION_COOKIE}=${preauth}`, origin: PUBLIC_ORIGIN },
        }),
      ),
    ).resolves.toBeNull();
    const http = await fixture.login.router.request('/auth/session', {
      headers: { cookie: `${SESSION_COOKIE}=${preauth}` },
    });
    expect(http.status).toBe(401);
  });

  it('a step-up pending cookie is not accepted as a session cookie, even after the real session expired', async () => {
    const fixture = await bootSiteLogin();
    const start = await startStepUp(fixture);
    const stepUpPending = readSetCookie(start, STEP_UP_COOKIE) ?? '';

    fixture.clock.advance(9 * 60 * 60 * 1000);

    await expect(
      fixture.login.readSession(sessionRequest(fixture, `${SESSION_COOKIE}=${stepUpPending}`)),
    ).resolves.toBeNull();
  });

  it('a session cookie is not accepted as a preauth or step-up pending cookie at the callback', async () => {
    const fixture = await bootSiteLogin();
    for (const name of [PREAUTH_COOKIE, STEP_UP_COOKIE]) {
      const response = await fixture.login.router.request(
        `/auth/callback?${new URLSearchParams({ code: 'c', state: 'any-state' }).toString()}`,
        { headers: { cookie: `${name}=${fixture.cookie}` } },
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ code: 'state_mismatch' });
    }
  });

  it('a session-shaped cookie without expiresAt fails closed on read', async () => {
    const fixture = await bootSiteLogin();
    const forged = await sealCookie(
      { siteSessionId: fixture.session.siteSessionId, userId: fixture.session.userId },
      TEST_SESSION_KEY,
      'session',
    );

    await expect(
      fixture.login.readSession(sessionRequest(fixture, `${SESSION_COOKIE}=${forged}`)),
    ).resolves.toBeNull();
  });
});

describe('r6 B4 — duplicate cookies resolve null on readSession / authorizeWebSocket (never reject)', () => {
  it('duplicate session cookies fail closed without an unhandled rejection', async () => {
    const fixture = await bootSiteLogin();
    const duplicated = `${SESSION_COOKIE}=${fixture.cookie}; ${SESSION_COOKIE}=${fixture.cookie}`;

    await expect(fixture.login.readSession(sessionRequest(fixture, duplicated))).resolves.toBeNull();
    await expect(
      fixture.login.authorizeWebSocket(
        new Request(`${PUBLIC_ORIGIN}/ws/v1`, { headers: { cookie: duplicated, origin: PUBLIC_ORIGIN } }),
      ),
    ).resolves.toBeNull();
    await expect(
      fixture.login.verifyStepUpProof(sessionRequest(fixture, duplicated), {
        purpose: 'operate-acquire',
        targetId: 'target-1',
      }),
    ).resolves.toEqual({ code: 'step-up-required', ok: false });
  });
});
