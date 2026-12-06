import { describe, expect, it } from 'vitest';

import type { SiteLoginHandle, SiteLoginSession, StepUpJtiStore } from '../src/site-login/index.js';
import { createSiteLogin, consumeStepUpProof } from '../src/site-login/index.js';

import { ACR, PUBLIC_ORIGIN, createFakeIdp, readSetCookie } from './__fixtures__/site-login/fake-idp.js';
import { createTestClock, createTestPolicy } from './__fixtures__/site-login/policy.js';

const RETURN_PATH = '/sessions/idx-1';

const memoryJtiStore = (): StepUpJtiStore & { consumed: Set<string> } => {
  const consumed = new Set<string>();
  return {
    consumed,
    async markConsumed(jti) {
      if (consumed.has(jti)) return false;
      consumed.add(jti);
      return true;
    },
  };
};

interface Fixture {
  readonly clock: ReturnType<typeof createTestClock>;
  readonly idp: Awaited<ReturnType<typeof createFakeIdp>>;
  readonly jtiStore: ReturnType<typeof memoryJtiStore>;
  readonly login: SiteLoginHandle;
  readonly session: SiteLoginSession;
  readonly cookie: string;
  readonly preauthOf: (response: Response) => string;
}

const boot = async (): Promise<Fixture> => {
  const idp = await createFakeIdp();
  const clock = createTestClock();
  const jtiStore = memoryJtiStore();
  const login = createSiteLogin(
    createTestPolicy(idp, clock, {
      allowedStepUpReturnPaths: [RETURN_PATH],
      stepUpJtiStore: jtiStore,
    }),
  );
  const start = await login.router.request('/auth/login?return_to=/sessions');
  const pending = await login.readPendingAuthorization(start);
  const preauth = readSetCookie(start, '__Host-remote_session_preauth') ?? '';
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
  idp.nextClaims = {
    acr: ACR,
    amr: ['hwk', 'user', 'mfa'],
    auth_time: Math.floor(clock.now() / 1000),
    nonce: pending?.nonce,
    tid: 'sentropic',
  };
  const callback = await login.router.request(
    `/auth/callback?${new URLSearchParams({ code: 'c', state }).toString()}`,
    { headers: { cookie: `__Host-remote_session_preauth=${preauth}` } },
  );
  const cookie = readSetCookie(callback, '__Host-remote_session') ?? '';
  const session = await login.readSession(
    new Request(`${PUBLIC_ORIGIN}/auth/session`, { headers: { cookie: `__Host-remote_session=${cookie}` } }),
  );
  if (!session) throw new Error('login failed');

  return {
    clock,
    cookie,
    idp,
    jtiStore,
    login,
    preauthOf: (response) => readSetCookie(response, '__Host-remote_remote_stepup') ?? '',
    session,
  };
};

const stepUp = async (
  fixture: Fixture,
  body: Record<string, unknown> = { purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: 'target-1' },
  headers: Record<string, string> = {},
): Promise<Response> =>
  fixture.login.router.request('/auth/step-up', {
    body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      cookie: `__Host-remote_session=${fixture.cookie}`,
      origin: PUBLIC_ORIGIN,
      ...headers,
    },
    method: 'POST',
  });

describe('createSiteLogin — POST /auth/step-up', () => {
  it('303-redirects to the IdP with prompt=login, tenant and a sealed step-up preauth cookie', async () => {
    const fixture = await boot();

    const response = await stepUp(fixture);
    const location = new URL(response.headers.get('location') ?? '');
    const pending = await fixture.login.readStepUpPendingAuthorization(response);

    expect(response.status).toBe(303);
    expect(location.pathname).toBe('/api/v1/auth/oauth/authorize');
    expect(location.searchParams.get('prompt')).toBe('login');
    expect(location.searchParams.get('tenant')).toBe('sentropic');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(pending).toEqual(
      expect.objectContaining({
        purpose: 'operate-acquire',
        returnTo: RETURN_PATH,
        siteSessionId: fixture.session.siteSessionId,
        targetId: 'target-1',
        userId: fixture.session.userId,
      }),
    );
  });

  it.each([
    ['missing Origin', {}],
    ['Origin: null', { origin: 'null' }],
    ['parent origin', { origin: 'https://sent-tech.ca' }],
    ['sibling site', { origin: 'https://pages.sent-tech.ca' }],
  ])('refuses %s', async (_label, headers) => {
    const fixture = await boot();

    const response = await stepUp(fixture, undefined, headers as Record<string, string>);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ code: 'origin_mismatch' });
  });

  it('refuses an invalid or expired site cookie', async () => {
    const fixture = await boot();
    const anonymous = await stepUp(fixture, undefined, { cookie: '' });
    fixture.clock.advance(8 * 60 * 60 * 1000 + 1);
    const expired = await stepUp(fixture);

    expect(anonymous.status).toBe(401);
    expect(expired.status).toBe(401);
    await expect(expired.json()).resolves.toEqual({ code: 'unauthenticated' });
  });

  it('refuses purpose=site-login and unknown purposes', async () => {
    const fixture = await boot();
    const body = { purpose: 'site-login', returnTo: RETURN_PATH, targetId: 'target-1' };

    const response = await stepUp(fixture, body);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ code: 'invalid_purpose' });
  });

  it.each(['/unlisted-path', 'https://evil.tld', '//evil.tld', '/sessions/%2e%2e/admin', `\\${RETURN_PATH}`])(
    'refuses non-allowlisted returnTo %s',
    async (returnTo) => {
      const fixture = await boot();

      const response = await stepUp(fixture, { purpose: 'operate-acquire', returnTo, targetId: 'target-1' });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ code: 'invalid_return_to' });
    },
  );

  it('refuses a missing or blank targetId', async () => {
    const fixture = await boot();

    const response = await stepUp(fixture, { purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: '  ' });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ code: 'invalid_target' });
  });
});
