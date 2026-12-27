import { describe, expect, it, vi } from 'vitest';

import type { SiteLoginHandle, SiteLoginPolicy, SiteLoginSession, SiteSessionRevocationStore } from '../src/site-login/index.js';
import { createSiteLogin } from '../src/site-login/index.js';

import { ACR, PUBLIC_ORIGIN, createFakeIdp, readSetCookie } from './__fixtures__/site-login/fake-idp.js';
import { createTestClock, createTestPolicy } from './__fixtures__/site-login/policy.js';

interface LoggedIn {
  readonly cookie: string;
  readonly login: SiteLoginHandle;
  readonly logoutEvents: Array<{ site: string; siteSessionId: string; session: SiteLoginSession }>;
  readonly session: SiteLoginSession;
  readonly setup: Awaited<ReturnType<typeof boot>>;
}

const boot = async (sessionRevocationStore?: SiteSessionRevocationStore) => {
  const idp = await createFakeIdp();
  const clock = createTestClock();
  const logoutEvents: LoggedIn['logoutEvents'] = [];
  const login = createSiteLogin(
    createTestPolicy(idp, clock, {
      onLogout(this: SiteLoginPolicy, siteSessionId, session) {
        logoutEvents.push({ session, site: this.site, siteSessionId });
      },
      sessionRevocationStore,
    }),
  );
  return { clock, idp, login, logoutEvents };
};

const login = async (store?: SiteSessionRevocationStore): Promise<LoggedIn> => {
  const setup = await boot(store);
  const start = await setup.login.router.request('/auth/login');
  const pending = await setup.login.readPendingAuthorization(start);
  const preauth = readSetCookie(start, '__Host-remote_session_preauth') ?? '';
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
  setup.idp.nextClaims = {
    acr: ACR,
    amr: ['hwk', 'user', 'mfa'],
    auth_time: Math.floor(setup.clock.now() / 1000),
    nonce: pending?.nonce,
    tid: 'sentropic',
  };
  const response = await setup.login.router.request(
    `/auth/callback?${new URLSearchParams({ code: 'c', state }).toString()}`,
    { headers: { cookie: `__Host-remote_session_preauth=${preauth}` } },
  );
  const cookie = readSetCookie(response, '__Host-remote_session') ?? '';
  const session = await setup.login.readSession(
    new Request(`${PUBLIC_ORIGIN}/auth/session`, { headers: { cookie: `__Host-remote_session=${cookie}` } }),
  );
  if (!session) throw new Error('login failed');

  return { cookie, login: setup.login, logoutEvents: setup.logoutEvents, session, setup };
};

const hostileOrigins: Array<[string, Record<string, string>]> = [
  ['missing Origin', {}],
  ['Origin: null', { origin: 'null' }],
  ['parent origin', { origin: 'https://sent-tech.ca' }],
  ['sibling site', { origin: 'https://pages.sent-tech.ca' }],
  ['Sec-Fetch-Site only', { 'sec-fetch-site': 'same-origin' }],
];

describe('createSiteLogin — POST /auth/logout and authorizeWebSocket', () => {
  it.each(hostileOrigins)('refuses %s even with a valid cookie', async (_label, originHeaders) => {
    const { login: handle, cookie, session, logoutEvents } = await login();
    const headers = { ...originHeaders, cookie: `__Host-remote_session=${cookie}` };

    const logout = await handle.router.request('/auth/logout', { headers, method: 'POST' });
    expect(logout.status).toBe(403);
    await expect(logout.json()).resolves.toEqual({ code: 'origin_mismatch' });
    expect(logoutEvents).toHaveLength(0);
    await expect(
      handle.readSession(new Request(`${PUBLIC_ORIGIN}/auth/session`, { headers: { cookie: `__Host-remote_session=${cookie}` } })),
    ).resolves.toEqual(session);
    await expect(
      handle.authorizeWebSocket(new Request(`${PUBLIC_ORIGIN}/ws/v1`, { headers })),
    ).resolves.toBeNull();
  });

  it('accepts the exact Origin, clears the cookie and calls onLogout with the site session id', async () => {
    const { login: handle, cookie, session, logoutEvents } = await login();
    const headers = { cookie: `__Host-remote_session=${cookie}`, origin: PUBLIC_ORIGIN };

    await expect(handle.authorizeWebSocket(new Request(`${PUBLIC_ORIGIN}/ws/v1`, { headers }))).resolves.toEqual(session);
    await expect(handle.readSessionForRestriction(new Request(`${PUBLIC_ORIGIN}/stop`, { headers })))
      .resolves.toEqual({ status: 'verified', session });

    const logout = await handle.router.request('/auth/logout', { headers, method: 'POST' });

    expect(logout.status).toBe(303);
    expect(logout.headers.get('location')).toBe('/');
    expect(logout.headers.getSetCookie()).toEqual(
      expect.arrayContaining([expect.stringContaining('__Host-remote_session=;')]),
    );
    expect(logoutEvents).toEqual([{ session, site: 'remote', siteSessionId: session.siteSessionId }]);
    await expect(
      handle.readSession(new Request(`${PUBLIC_ORIGIN}/auth/session`, { headers: { cookie: `__Host-remote_session=${cookie}` } })),
    ).resolves.toBeNull();
    const repeated = await handle.router.request('/auth/logout', { headers, method: 'POST' });
    expect(repeated.status).toBe(401);
    expect(logoutEvents).toHaveLength(1);
  });

  it('keeps the logout GET route state-free', async () => {
    const { login: handle, cookie } = await login();

    const response = await handle.router.request('/auth/logout', {
      headers: { cookie: `__Host-remote_session=${cookie}`, origin: PUBLIC_ORIGIN },
    });

    expect(response.status).toBe(405);
  });

  it('refuses a copied cookie on another router after the logout is persisted', async () => {
    const revoked = new Set<string>();
    const store = {
      isRevoked: vi.fn(async (id: string) => revoked.has(id)),
      revoke: vi.fn(async (id: string, _expiry: number) => { revoked.add(id); }),
    };
    const { login: handle, cookie, session, setup } = await login(store);
    const headers = { cookie: `__Host-remote_session=${cookie}`, origin: PUBLIC_ORIGIN };
    const request = new Request(`${PUBLIC_ORIGIN}/ws/v1`, { headers });
    const policy = createTestPolicy(setup.idp, setup.clock, { sessionRevocationStore: store });
    const peer = createSiteLogin(policy);
    await expect(peer.authorizeWebSocket(request)).resolves.toEqual(session);
    await expect(peer.readSessionForRestriction(request)).resolves.toEqual({ status: 'verified', session });

    expect((await handle.router.request('/auth/logout', { headers, method: 'POST' })).status).toBe(303);
    expect(store.revoke).toHaveBeenCalledExactlyOnceWith(session.siteSessionId, session.expiresAt);
    await expect(peer.authorizeWebSocket(request)).resolves.toBeNull();
    const restarted = createSiteLogin(policy);
    await expect(restarted.readSession(request)).resolves.toBeNull();
    await expect(restarted.readSessionForRestriction(request)).resolves.toBeNull();
    expect((await restarted.router.request('/auth/session', { headers })).status).toBe(401);
    expect(restarted.policy).not.toHaveProperty('sessionRevocationStore');
  });

  it('refuses session checks on a read error and lets the browser retry a failed logout', async () => {
    const store = { isRevoked: vi.fn(async () => false), revoke: vi.fn(async () => {}) };
    const { login: handle, cookie, logoutEvents, session } = await login(store);
    const headers = { cookie: `__Host-remote_session=${cookie}`, origin: PUBLIC_ORIGIN };
    const request = new Request(`${PUBLIC_ORIGIN}/ws/v1`, { headers });
    const logout = () => handle.router.request('/auth/logout', { headers, method: 'POST' });
    const unavailable = new Error('database unavailable');
    store.isRevoked.mockRejectedValue(unavailable);

    await expect(handle.readSessionForRestriction(request)).resolves.toEqual({ status: 'unverified', session });
    await expect(handle.readSession(request)).resolves.toBeNull();
    await expect(handle.authorizeWebSocket(request)).resolves.toBeNull();
    expect((await handle.router.request('/auth/session', { headers })).status).toBe(503);
    expect((await handle.beginStepUp(request, {
      purpose: 'operate-acquire', targetId: 'target', returnTo: '/',
    })).status).toBe(503);
    expect((await logout()).status).toBe(503);
    store.isRevoked.mockClear();
    await expect(handle.readSessionForRestriction(request)).resolves.toBeNull();
    expect(store.isRevoked).not.toHaveBeenCalled();
    expect(store.revoke).not.toHaveBeenCalled();
    expect(logoutEvents).toHaveLength(1);

    store.isRevoked.mockResolvedValue(false);
    store.revoke.mockRejectedValueOnce(unavailable);
    const failed = await logout();
    expect(failed.status).toBe(503);
    await expect(failed.json()).resolves.toEqual({ code: 'session_revocation_unavailable' });
    expect(failed.headers.get('set-cookie')).toBeNull();
    expect(logoutEvents).toHaveLength(1);
    expect((await logout()).status).toBe(303);
    expect(logoutEvents).toHaveLength(1);
  });

  it('refuses an expired session on the WebSocket upgrade and on restriction reads', async () => {
    const { login: handle, cookie, setup } = await login();
    setup.clock.advance(8 * 60 * 60 * 1000 + 1);

    await expect(
      handle.authorizeWebSocket(
        new Request(`${PUBLIC_ORIGIN}/ws/v1`, {
          headers: { cookie: `__Host-remote_session=${cookie}`, origin: PUBLIC_ORIGIN },
        }),
      ),
    ).resolves.toBeNull();
    await expect(handle.readSessionForRestriction(new Request(`${PUBLIC_ORIGIN}/stop`, {
      headers: { cookie: `__Host-remote_session=${cookie}` },
    }))).resolves.toBeNull();
  });

  it('returns an unverified restriction session when the store read times out', async () => {
    const pending = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    const store = { isRevoked: vi.fn(async () => false), revoke: vi.fn(async () => {}) };
    const { login: handle, cookie, session } = await login(store);
    store.isRevoked.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    vi.useFakeTimers();
    try {
      const result = vi.fn();
      const request = new Request(`${PUBLIC_ORIGIN}/stop`, { headers: { cookie: `__Host-remote_session=${cookie}` } });
      void handle.readSessionForRestriction(request).then(result);
      await started.promise;
      await vi.advanceTimersByTimeAsync(1_999);
      expect(result).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toHaveBeenCalledWith({ status: 'unverified', session });
    } finally {
      pending.resolve(false);
      vi.useRealTimers();
    }
  });

  it.each(['logout', 'expiry'] as const)('refuses a restriction read when %s occurs during the store lookup', async (event) => {
    const pending = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    const store = { isRevoked: vi.fn(async () => false), revoke: vi.fn(async () => {}) };
    const { login: handle, cookie, setup, session } = await login(store);
    const headers = { cookie: `__Host-remote_session=${cookie}`, origin: PUBLIC_ORIGIN };
    store.isRevoked.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const read = handle.readSessionForRestriction(new Request(`${PUBLIC_ORIGIN}/stop`, { headers }));
    await started.promise;
    if (event === 'logout') {
      expect((await handle.router.request('/auth/logout', { headers, method: 'POST' })).status).toBe(303);
      pending.resolve(false);
    } else {
      setup.clock.advance(session.expiresAt - setup.clock.now());
      pending.reject(new Error('database unavailable'));
    }
    await expect(read).resolves.toBeNull();
  });

  it('refuses malformed and duplicate session cookies on restriction reads', async () => {
    const { login: handle, cookie } = await login();
    const request = (value: string) => new Request(`${PUBLIC_ORIGIN}/stop`, {
      headers: { cookie: `__Host-remote_session=${value}` },
    });
    await expect(handle.readSessionForRestriction(request('malformed'))).resolves.toBeNull();
    const duplicate = request(`${cookie}; __Host-remote_session=${cookie}`);
    await expect(handle.readSessionForRestriction(duplicate)).resolves.toBeNull();
    await expect(handle.readSession(duplicate)).resolves.toBeNull();
  });

  it.each(['isRevoked', 'revoke'] as const)('times out a stalled %s call and keeps the local revocation', async (method) => {
    const pending = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    const store = { isRevoked: vi.fn(async () => false), revoke: vi.fn(async () => {}) };
    const { login: handle, cookie, logoutEvents } = await login(store);
    const headers = { cookie: `__Host-remote_session=${cookie}`, origin: PUBLIC_ORIGIN };
    store[method].mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    vi.useFakeTimers();
    try {
      const request = Promise.resolve(handle.router.request('/auth/logout', { headers, method: 'POST' }));
      const response = vi.fn();
      void request.then(response);
      await started.promise;
      await vi.advanceTimersByTimeAsync(2_001);
      expect(response).toHaveBeenCalledWith(expect.objectContaining({ status: 503 }));
      expect(logoutEvents).toHaveLength(1);
      expect((await handle.router.request('/auth/session', { headers })).status).toBe(401);
    } finally {
      pending.reject(new Error('test cleanup'));
      vi.useRealTimers();
    }
  });

  it('returns the session over GET /auth/session without changing its expiry', async () => {
    const { login: handle, cookie, session, setup } = await login();

    const first = await handle.router.request('/auth/session', {
      headers: { cookie: `__Host-remote_session=${cookie}` },
    });
    setup.clock.advance(60 * 60 * 1000);
    const second = await handle.router.request('/auth/session', {
      headers: { cookie: `__Host-remote_session=${cookie}` },
    });

    expect(await first.json()).toEqual(session);
    expect(await second.json()).toEqual(session);
    expect(first.headers.get('cache-control')).toBe('no-store');
  });

  it('mounts the router under a custom prefix and exposes readSession on the handle', async () => {
    const { Hono } = await import('hono');
    const { login: handle, cookie } = await login();
    const root = new Hono();
    handle.mount(root, { path: '/auth' });

    const mounted = await root.request('/auth/session', {
      headers: { cookie: `__Host-remote_session=${cookie}` },
    });

    expect(mounted.status).toBe(200);
    expect(await handle.readSession(new Request(`${PUBLIC_ORIGIN}/x`))).toBeNull();
  });
});
