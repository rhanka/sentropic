import { describe, expect, it } from 'vitest';

import { PUBLIC_ORIGIN } from './__fixtures__/site-login/fake-idp.js';
import {
  SESSION_COOKIE,
  bootSiteLogin,
  completeStepUp,
  connection,
  consumeProof,
  sessionRequest,
} from './__fixtures__/site-login/boot.js';

// RV-1148 B2/B3/B5 + finding #3: the step-up `sub` is bound to the session
// user, several proofs stay consumable over the session life (single-use per
// proof, keyed by jti), logout fails closed when `onLogout` throws, and
// verify/peek report consumed proofs as not-ok.

const OTHER_USER = 'user-other-2';

describe('r6 B2 — the step-up ID-token sub is bound to the session user', () => {
  it('refuses a step-up completed by another allowlisted user and mints no proof', async () => {
    const fixture = await bootSiteLogin({ allowedUserIds: ['user-owner-1', OTHER_USER] });

    const response = await completeStepUp(fixture, {
      claims: { sub: OTHER_USER },
      jti: 'stepup-other-user',
    });

    expect(response.status).toBe(401);
    expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toBeNull();
  });

  it('accepts the step-up when sub equals the session userId', async () => {
    const fixture = await bootSiteLogin({ allowedUserIds: ['user-owner-1', OTHER_USER] });

    const response = await completeStepUp(fixture, { claims: { sub: fixture.session.userId } });

    expect(response.status).toBe(303);
    expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toEqual(
      expect.objectContaining({ userId: fixture.session.userId }),
    );
  });
});

describe('r6 B3 — more than one proof per site session is consumable (single-use per proof jti)', () => {
  it('consumes sequential proofs for different targets on the same and on other connections', async () => {
    const fixture = await bootSiteLogin();

    await completeStepUp(fixture, { jti: 'su-1', targetId: 'target-1' });
    await expect(consumeProof(fixture, { targetId: 'target-1' })).resolves.toMatchObject({ ok: true });

    await completeStepUp(fixture, { jti: 'su-2', targetId: 'target-2' });
    await expect(
      consumeProof(fixture, { binding: connection('conn-A'), targetId: 'target-2' }),
    ).resolves.toMatchObject({ ok: true });

    await completeStepUp(fixture, { jti: 'su-3', targetId: 'target-3' });
    await expect(
      consumeProof(fixture, { binding: connection('conn-B'), targetId: 'target-3' }),
    ).resolves.toMatchObject({ ok: true });

    // Each proof stays single-use: replaying the first target is refused.
    await expect(consumeProof(fixture, { targetId: 'target-1' })).resolves.toEqual({
      code: 'step-up-already-consumed',
      ok: false,
    });
  });
});

describe('r6 #3 — verify/peek are not-ok for consumed proofs and consumed proofs are pruned', () => {
  it('reports a consumed proof as already-consumed instead of ok, and peek returns null', async () => {
    const fixture = await bootSiteLogin();
    await completeStepUp(fixture);

    await expect(consumeProof(fixture)).resolves.toMatchObject({ ok: true });

    await expect(
      fixture.login.verifyStepUpProof(sessionRequest(fixture, `${SESSION_COOKIE}=${fixture.cookie}`), {
        purpose: 'operate-acquire',
        targetId: 'target-1',
      }),
    ).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
    expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toBeNull();
    await expect(consumeProof(fixture)).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
  });
});

describe('r6 B5 — logout fails closed when onLogout throws', () => {
  it('still revokes the session, clears the cookie and surfaces the error', async () => {
    const fixture = await bootSiteLogin({
      onLogout: async () => {
        throw new Error('hook down');
      },
    });

    const logout = await fixture.login.router.request('/auth/logout', {
      headers: { cookie: `${SESSION_COOKIE}=${fixture.cookie}`, origin: PUBLIC_ORIGIN },
      method: 'POST',
    });

    expect(logout.status).toBe(500);
    await expect(logout.json()).resolves.toEqual({ code: 'logout_hook_failed' });
    expect(logout.headers.getSetCookie()).toEqual(
      expect.arrayContaining([expect.stringContaining(`${SESSION_COOKIE}=;`)]),
    );
    await expect(
      fixture.login.readSession(sessionRequest(fixture, `${SESSION_COOKIE}=${fixture.cookie}`)),
    ).resolves.toBeNull();
    const http = await fixture.login.router.request('/auth/session', {
      headers: { cookie: `${SESSION_COOKIE}=${fixture.cookie}` },
    });
    expect(http.status).toBe(401);
  });
});
