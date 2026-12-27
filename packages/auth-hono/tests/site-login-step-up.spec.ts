import { describe, expect, it, vi } from 'vitest';

import type {
  ConsumedStepUpJtiRecord,
  SiteLoginHandle,
  SiteLoginSession,
  StepUpJtiStore,
} from '../src/site-login/index.js';
import { PASSKEY_FRESH_ACR, createSiteLogin } from '../src/site-login/index.js';

import { ACR, PUBLIC_ORIGIN, createFakeIdp, readSetCookie } from './__fixtures__/site-login/fake-idp.js';
import { createTestClock, createTestPolicy } from './__fixtures__/site-login/policy.js';

const RETURN_PATH = '/auth/step-up/done';
const STEP_UP_COOKIE = '__Host-remote_session_stepup';
const TARGET = 'remote-preprod:conn-A:challenge-1';

const memoryJtiStore = (): StepUpJtiStore & {
  consumed: Set<string>;
  records: ConsumedStepUpJtiRecord[];
} => {
  const consumed = new Set<string>();
  const records: ConsumedStepUpJtiRecord[] = [];
  return {
    consumed,
    records,
    async markConsumed(jti, record) {
      if (consumed.has(jti)) return false;
      consumed.add(jti);
      if (record) records.push(record);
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
}

const boot = async (
  overrides: Parameters<typeof createTestPolicy>[2] = {},
  loginClaims: Record<string, unknown> = {},
): Promise<Fixture> => {
  const idp = await createFakeIdp();
  const clock = createTestClock();
  const jtiStore = memoryJtiStore();
  const login = createSiteLogin(
    createTestPolicy(idp, clock, {
      allowedStepUpReturnPaths: [RETURN_PATH],
      stepUpJtiStore: jtiStore,
      ...overrides,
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
    ...loginClaims,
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

  return { clock, cookie, idp, jtiStore, login, session };
};

const stepUp = async (
  fixture: Fixture,
  body: Record<string, unknown> = { purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: TARGET },
  headers: Record<string, string> = {},
): Promise<Response> => {
  // An explicit `undefined` value in `headers` removes that header, so tests can
  // assert that a genuinely absent `Origin` is refused.
  const merged: Record<string, string> = {
    'content-type': 'application/json',
    cookie: `__Host-remote_session=${fixture.cookie}`,
    origin: PUBLIC_ORIGIN,
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) delete merged[name];
    else merged[name] = value;
  }
  return fixture.login.router.request('/auth/step-up', {
    body: JSON.stringify(body),
    headers: merged,
    method: 'POST',
  });
};

/** Runs the popup ceremony and returns the raw callback response. */
const completeStepUp = async (
  fixture: Fixture,
  jti = 'stepup-jti-1',
  claims: Record<string, unknown> = {},
): Promise<Response> => {
  fixture.idp.signIdToken = ((base) => async (claimsIn: Record<string, unknown>) => base({ jti, ...claimsIn }))(
    fixture.idp.signIdToken,
  );
  const start = await stepUp(fixture);
  const pendingCookie = readSetCookie(start, STEP_UP_COOKIE) ?? '';
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
  const pending = await fixture.login.readStepUpPendingAuthorization(start);
  fixture.idp.nextClaims = {
    acr: ACR,
    amr: ['hwk', 'user', 'mfa'],
    auth_time: Math.floor(fixture.clock.now() / 1000),
    nonce: pending?.nonce,
    tid: 'sentropic',
    ...claims,
  };
  return fixture.login.router.request(
    `/auth/callback?${new URLSearchParams({ code: 'stepup-code', state }).toString()}`,
    { headers: { cookie: `${STEP_UP_COOKIE}=${pendingCookie}; __Host-remote_session=${fixture.cookie}` } },
  );
};

describe('createSiteLogin — POST /auth/step-up', () => {
  it('303-redirects to the IdP with prompt=login, tenant and a sealed step-up cookie', async () => {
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
        targetId: TARGET,
        userId: fixture.session.userId,
      }),
    );
  });

  it('accepts application/x-www-form-urlencoded bodies from the popup form', async () => {
    const fixture = await boot();

    const response = await fixture.login.router.request('/auth/step-up', {
      body: new URLSearchParams({
        purpose: 'operate-acquire',
        returnTo: RETURN_PATH,
        targetId: TARGET,
      }).toString(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-remote_session=${fixture.cookie}`,
        origin: PUBLIC_ORIGIN,
      },
      method: 'POST',
    });
    const pending = await fixture.login.readStepUpPendingAuthorization(response);

    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/api/v1/auth/oauth/authorize');
    expect(readSetCookie(response, STEP_UP_COOKIE)).toMatch(/^v1\./);
    expect(pending).toEqual(expect.objectContaining({ targetId: TARGET, purpose: 'operate-acquire' }));
  });

  it.each([
    ['missing Origin', { origin: undefined }],
    ['Origin: null', { origin: 'null' }],
    ['parent origin', { origin: 'https://sent-tech.ca' }],
    ['sibling site', { origin: 'https://pages.sent-tech.ca' }],
    ['Sec-Fetch-Site only', { 'sec-fetch-site': 'same-origin', origin: undefined }],
  ])('refuses %s even with a valid cookie', async (_label, headers) => {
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

  it.each(['enrol-approve', 'enrol-deny'])('binds %s to the requested ceremony', async (purpose) => {
    const fixture = await boot();
    const response = await stepUp(fixture, { purpose, returnTo: RETURN_PATH, targetId: TARGET });
    expect(response.status).toBe(303);
    expect(await fixture.login.readStepUpPendingAuthorization(response)).toMatchObject({ purpose, targetId: TARGET });
  });

  it.each(['site-login', 'unknown'])('refuses purpose=%s', async (purpose) => {
    const fixture = await boot();
    const body = { purpose, returnTo: RETURN_PATH, targetId: TARGET };

    const response = await stepUp(fixture, body);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ code: 'invalid_purpose' });
  });

  it.each(['/unlisted-path', 'https://evil.tld', '//evil.tld', '/sessions/%2e%2e/admin', `\\${RETURN_PATH}`])(
    'refuses non-allowlisted returnTo %s',
    async (returnTo) => {
      const fixture = await boot();

      const response = await stepUp(fixture, { purpose: 'operate-acquire', returnTo, targetId: TARGET });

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

const connection = (value: string) => ({ kind: 'connection', value }) as const;
const popJkt = (value: string) => ({ kind: 'pop-jkt', value }) as const;

const consume = (
  fixture: Fixture,
  overrides: Partial<Parameters<SiteLoginHandle['consumeStepUpProof']>[0]> = {},
) =>
  fixture.login.consumeStepUpProof({
    binding: connection('conn-A'),
    purpose: 'operate-acquire',
    siteSessionId: fixture.session.siteSessionId,
    targetId: TARGET,
    userId: fixture.session.userId,
    ...overrides,
  });

describe('site session revocation and step-up', () => {
  const headers = (fixture: Fixture) => ({
    cookie: `__Host-remote_session=${fixture.cookie}`,
    origin: PUBLIC_ORIGIN,
  });
  const logout = (fixture: Fixture, peer = fixture.login) =>
    peer.router.request('/auth/logout', { headers: headers(fixture), method: 'POST' });
  const isAuthorized = (fixture: Fixture): boolean =>
    fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-A'));
  const checkAuthorized = (fixture: Fixture): Promise<boolean> =>
    fixture.login.checkStepUpAuthorized(fixture.session.siteSessionId, connection('conn-A'));

  it('returns a boolean for local grants and denies both checks after local logout', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);
    expect((await consume(fixture)).ok).toBe(true);
    expect(isAuthorized(fixture)).toBe(true);
    await expect(checkAuthorized(fixture)).resolves.toBe(true);

    expect((await logout(fixture)).status).toBe(303);
    expect(isAuthorized(fixture)).toBe(false);
    await expect(checkAuthorized(fixture)).resolves.toBe(false);
  });

  it('denies an existing grant after logout on another instance', async () => {
    const revoked = new Set<string>();
    const store = {
      isRevoked: vi.fn(async (sid: string) => revoked.has(sid)),
      revoke: async (sid: string) => { revoked.add(sid); },
    };
    const fixture = await boot({ sessionRevocationStore: store });
    const peer = createSiteLogin(createTestPolicy(fixture.idp, fixture.clock, { sessionRevocationStore: store }));
    await completeStepUp(fixture);
    expect((await consume(fixture)).ok).toBe(true);
    store.isRevoked.mockClear();
    expect(isAuthorized(fixture)).toBe(false);
    expect(store.isRevoked).not.toHaveBeenCalled();
    await expect(
      fixture.login.checkStepUpAuthorized(fixture.session.siteSessionId, connection('conn-B')),
    ).resolves.toBe(false);
    await expect(checkAuthorized(fixture)).resolves.toBe(true);
    expect(store.isRevoked).toHaveBeenCalledExactlyOnceWith(fixture.session.siteSessionId);

    expect((await logout(fixture, peer)).status).toBe(303);
    await expect(checkAuthorized(fixture)).resolves.toBe(false);
  });

  it('denies a live grant when the revocation read fails or times out', async () => {
    const store = {
      isRevoked: vi.fn(async () => false),
      revoke: async () => {},
    };
    const fixture = await boot({ sessionRevocationStore: store });
    await completeStepUp(fixture);
    expect((await consume(fixture)).ok).toBe(true);

    store.isRevoked.mockRejectedValueOnce(new Error('store unavailable'));
    await expect(checkAuthorized(fixture)).resolves.toBe(false);

    const pending = Promise.withResolvers<boolean>();
    store.isRevoked.mockReturnValueOnce(pending.promise);
    vi.useFakeTimers();
    try {
      const result = vi.fn();
      void checkAuthorized(fixture).then(result);
      await vi.advanceTimersByTimeAsync(2_001);
      expect(result).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      pending.resolve(false);
      vi.useRealTimers();
    }
  });

  it('refuses a grant when logout completes during durable proof consumption', async () => {
    const started = Promise.withResolvers<void>();
    const consumed = Promise.withResolvers<boolean>();
    const fixture = await boot({
      stepUpJtiStore: { markConsumed: () => { started.resolve(); return consumed.promise; } },
    });
    await completeStepUp(fixture);
    const result = consume(fixture);
    await started.promise;
    try {
      expect((await logout(fixture)).status).toBe(303);
    } finally {
      consumed.resolve(true);
    }

    await expect(result).resolves.toEqual({ code: 'step-up-required', ok: false });
    expect(isAuthorized(fixture)).toBe(false);
  });

  it('records consumption before the revocation recheck even when that read fails', async () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<boolean>();
    const store = { isRevoked: vi.fn(async () => false), revoke: async () => {} };
    const fixture = await boot({ sessionRevocationStore: store });
    await completeStepUp(fixture);
    store.isRevoked.mockResolvedValueOnce(false).mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const result = consume(fixture);
    await started.promise;
    try {
      expect.soft(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toBeNull();
    } finally {
      pending.reject(new Error('store unavailable'));
    }
    await expect(result).resolves.toEqual({ code: 'step-up-store-unavailable', ok: false });
    await expect(fixture.login.verifyStepUpProof(new Request(`${PUBLIC_ORIGIN}/`, { headers: headers(fixture) }), {
      purpose: 'operate-acquire', targetId: TARGET,
    })).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
    await expect(checkAuthorized(fixture)).resolves.toBe(false);
  });

  it('waits for a slow single-use write when no revocation store is configured', async () => {
    const pending = Promise.withResolvers<boolean>();
    const markConsumed = vi.fn(() => pending.promise);
    const fixture = await boot({ stepUpJtiStore: { markConsumed } });
    await completeStepUp(fixture);
    vi.useFakeTimers();
    try {
      const settled = vi.fn();
      const result = consume(fixture).then(settled);
      await vi.advanceTimersByTimeAsync(2_001);
      expect(markConsumed).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();
      pending.resolve(true);
      await result;
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true }));
      expect(isAuthorized(fixture)).toBe(true);
    } finally {
      pending.resolve(true);
      vi.useRealTimers();
    }
  });

  it('preserves the winning binding when concurrent requests consume the same proof', async () => {
    const winnerWrite = Promise.withResolvers<boolean>();
    const loserWrite = Promise.withResolvers<boolean>();
    const bothStarted = Promise.withResolvers<void>();
    const markConsumed = vi.fn(() => {
      bothStarted.resolve();
      return loserWrite.promise;
    }).mockImplementationOnce(() => winnerWrite.promise);
    const fixture = await boot({ stepUpJtiStore: { markConsumed } });
    await completeStepUp(fixture);

    const winnerBinding = connection('conn-A');
    const loserBinding = connection('conn-B');
    const winner = consume(fixture, { binding: winnerBinding });
    const loser = consume(fixture, { binding: loserBinding });
    await bothStarted.promise;
    winnerWrite.resolve(true);
    const winnerResult = await winner;
    loserWrite.resolve(false);

    expect(winnerResult).toMatchObject({ ok: true });
    await expect(loser).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
    await expect(consume(fixture, { binding: loserBinding })).resolves.toEqual({ code: 'step-up-required', ok: false });
    await expect(consume(fixture, { binding: winnerBinding })).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
    await expect(fixture.login.checkStepUpAuthorized(fixture.session.siteSessionId, winnerBinding)).resolves.toBe(true);
    await expect(fixture.login.checkStepUpAuthorized(fixture.session.siteSessionId, loserBinding)).resolves.toBe(false);
  });

  it('times out durable proof consumption and records it when a retry confirms it', async () => {
    const pending = Promise.withResolvers<boolean>();
    const markConsumed = vi.fn(async () => false).mockImplementationOnce(() => pending.promise);
    const fixture = await boot({
      sessionRevocationStore: { isRevoked: async () => false, revoke: async () => {} },
      stepUpJtiStore: { markConsumed },
    });
    await completeStepUp(fixture);
    vi.useFakeTimers();
    try {
      const result = vi.fn();
      void consume(fixture).then(result);
      await vi.advanceTimersByTimeAsync(2_001);
      expect(result).toHaveBeenCalledExactlyOnceWith({ code: 'step-up-store-unavailable', ok: false });
      pending.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      await expect(checkAuthorized(fixture)).resolves.toBe(false);
      expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).not.toBeNull();

      await expect(consume(fixture)).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
      expect(markConsumed).toHaveBeenCalledTimes(2);
      expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toBeNull();
      await expect(fixture.login.verifyStepUpProof(new Request(`${PUBLIC_ORIGIN}/`, { headers: headers(fixture) }), {
        purpose: 'operate-acquire', targetId: TARGET,
      })).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
      await expect(checkAuthorized(fixture)).resolves.toBe(false);
    } finally {
      pending.resolve(true);
      vi.useRealTimers();
    }
  });

  it.each([true, false])('clears local grants when a logout write fails (committed: %s)', async (committed) => {
    let revoked = false;
    const store = {
      isRevoked: async () => revoked,
      revoke: vi.fn(async () => { revoked = true; }),
    };
    const onLogout = vi.fn();
    const fixture = await boot({ onLogout, sessionRevocationStore: store });
    await completeStepUp(fixture);
    expect((await consume(fixture)).ok).toBe(true);
    store.revoke.mockImplementationOnce(async () => {
      revoked = committed;
      throw new Error('write failed');
    });

    const failed = await logout(fixture);
    expect(failed.status).toBe(503);
    expect(failed.headers.get('set-cookie')).toBeNull();
    await expect.soft(checkAuthorized(fixture)).resolves.toBe(false);
    expect.soft(onLogout).toHaveBeenCalledExactlyOnceWith(fixture.session.siteSessionId, fixture.session);
    expect.soft((await fixture.login.router.request('/auth/session', { headers: headers(fixture) })).status).toBe(401);

    const retried = await logout(fixture);
    expect(retried.status).toBe(303);
    expect(retried.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(store.revoke).toHaveBeenCalledTimes(committed ? 1 : 2);
  });

  it('returns a retryable 503 and confirms persistence on retry while the logout hook is stalled', async () => {
    const reading = Promise.withResolvers<void>();
    const revocationRead = Promise.withResolvers<boolean>();
    const notification = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const store = {
      isRevoked: vi.fn(async () => false),
      revoke: vi.fn(async () => { writing.resolve(); }),
    };
    const onLogout = vi.fn(() => notification.promise);
    const fixture = await boot({ onLogout, sessionRevocationStore: store });
    store.isRevoked.mockImplementationOnce(() => {
      reading.resolve();
      return revocationRead.promise;
    });
    vi.useFakeTimers();
    try {
      const responses = vi.fn<(response: Response) => void>();
      void logout(fixture).then(responses);
      await reading.promise;
      await vi.advanceTimersByTimeAsync(2_001);
      expect(responses).toHaveBeenCalledTimes(1);
      const failed = responses.mock.calls[0]![0];
      expect(failed.status).toBe(503);
      expect(failed.headers.get('set-cookie')).toBeNull();
      await expect(failed.json()).resolves.toEqual({ code: 'session_revocation_unavailable' });

      void logout(fixture).then(responses);
      await writing.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(responses).toHaveBeenCalledTimes(2);
      const retried = responses.mock.calls[1]![0];
      expect(retried.status).toBe(500);
      expect(retried.headers.get('set-cookie')).toContain('Max-Age=0');
      await expect(retried.json()).resolves.toEqual({ code: 'logout_hook_failed' });
      expect(store.revoke).toHaveBeenCalledExactlyOnceWith(fixture.session.siteSessionId, fixture.session.expiresAt);
      expect(onLogout).toHaveBeenCalledExactlyOnceWith(fixture.session.siteSessionId, fixture.session);
    } finally {
      revocationRead.resolve(false);
      notification.resolve();
      vi.useRealTimers();
    }
  });
});

describe('createSiteLogin — GET /auth/callback completes a step-up', () => {
  it('completes without an Origin header, reading __Host-remote_session_stepup and keeping the session', async () => {
    const fixture = await boot();

    await completeStepUp(fixture);

    expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toEqual(
      expect.objectContaining({ jti: 'stepup-jti-1', targetId: TARGET, purpose: 'operate-acquire' }),
    );
    const again = await fixture.login.readSession(
      new Request(`${PUBLIC_ORIGIN}/auth/session`, {
        headers: { cookie: `__Host-remote_session=${fixture.cookie}` },
      }),
    );
    expect(again?.siteSessionId).toBe(fixture.session.siteSessionId);
    expect(again?.expiresAt).toBe(fixture.session.expiresAt);
  });

  it('clears the step-up cookie and never extends the 8 h session expiry', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);

    fixture.clock.advance(60 * 60 * 1000);
    const session = await fixture.login.readSession(
      new Request(`${PUBLIC_ORIGIN}/auth/session`, {
        headers: { cookie: `__Host-remote_session=${fixture.cookie}` },
      }),
    );

    expect(session?.expiresAt).toBe(fixture.session.expiresAt);
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-A'))).toBe(false);
  });
});

describe('createSiteLogin — consumeStepUpProof binding isolation', () => {
  it('authorizes only the connection the proof was consumed for, never a session-wide flag', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);

    await expect(consume(fixture)).resolves.toMatchObject({
      authorization: { binding: connection('conn-A'), jti: 'stepup-jti-1' },
      ok: true,
    });

    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-A'))).toBe(true);
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-B'))).toBe(false);
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, popJkt('thumb-A'))).toBe(false);

    // A stolen cookie on another connection learns nothing: the proof exists
    // but was not consumed for this binding, so the refusal is generic.
    const stolenCookie = await consume(fixture, {
      binding: connection('conn-B'),
      targetId: TARGET,
    } as never);
    expect(stolenCookie).toEqual({ code: 'step-up-required', ok: false });
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-B'))).toBe(false);

    // Replaying the very proof on the binding that consumed it is reported
    // explicitly as an already-consumed single-use proof.
    await expect(consume(fixture)).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
  });

  it('isolates pop-jkt bindings the same way as connection bindings', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);

    await expect(consume(fixture, { binding: popJkt('thumb-A') })).resolves.toMatchObject({
      authorization: { binding: popJkt('thumb-A') },
      ok: true,
    });

    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, popJkt('thumb-A'))).toBe(true);
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, popJkt('thumb-B'))).toBe(false);
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-A'))).toBe(false);
  });

  it('hands the store the exact consumed record', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);
    await consume(fixture);

    expect(fixture.jtiStore.records).toEqual([
      expect.objectContaining({
        binding: connection('conn-A'),
        purpose: 'operate-acquire',
        siteSessionId: fixture.session.siteSessionId,
        targetId: TARGET,
        userId: fixture.session.userId,
      }),
    ]);
  });

  it('refuses a mismatched target as step-up-target-mismatch without consuming', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);

    await expect(consume(fixture, { targetId: 'remote-preprod:conn-A:other' })).resolves.toEqual({
      code: 'step-up-target-mismatch',
      ok: false,
    });
    expect(fixture.jtiStore.consumed.size).toBe(0);
  });

  it('refuses an expired proof and a blank binding', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);

    await expect(consume(fixture, { binding: connection('  ') })).resolves.toEqual({
      code: 'step-up-required',
      ok: false,
    });

    fixture.clock.advance(5 * 60 * 1000 + 1);
    await expect(consume(fixture)).resolves.toEqual({ code: 'step-up-expired', ok: false });
  });

  it('fails closed with step-up-store-unavailable when the store throws', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);

    const throwing: StepUpJtiStore = {
      markConsumed: async () => {
        throw new Error('postgres down');
      },
    };
    const fixtureWithBrokenStore = await boot({ stepUpJtiStore: throwing });
    await completeStepUp(fixtureWithBrokenStore);

    await expect(consume(fixtureWithBrokenStore)).resolves.toEqual({
      code: 'step-up-store-unavailable',
      ok: false,
    });
    expect(
      fixtureWithBrokenStore.login.isStepUpAuthorized(
        fixtureWithBrokenStore.session.siteSessionId,
        connection('conn-A'),
      ),
    ).toBe(false);
  });

  it('fails closed with step-up-store-unavailable when no store is configured', async () => {
    const fixture = await boot({ stepUpJtiStore: undefined });
    await completeStepUp(fixture);

    await expect(consume(fixture)).resolves.toEqual({ code: 'step-up-store-unavailable', ok: false });
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-A'))).toBe(false);
  });
});

describe('createSiteLogin — ADDENDUM-r3 Δ5: programmatic step-up initiation', () => {
  const beginInput = { purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: TARGET } as const;

  const beginRequest = (fixture: Fixture, headers: Record<string, string | undefined> = {}): Request => {
    const merged: Record<string, string> = {
      cookie: `__Host-remote_session=${fixture.cookie}`,
      origin: PUBLIC_ORIGIN,
    };
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) delete merged[name];
      else merged[name] = value;
    }
    return new Request(`${PUBLIC_ORIGIN}/auth/step-up`, { headers: merged, method: 'POST' });
  };

  it('defaults stepUpInitiation to route and keeps the HTTP route enabled', async () => {
    const fixture = await boot();

    expect(fixture.login.policy.stepUpInitiation).toBe('route');
    const response = await stepUp(fixture);
    expect(response.status).toBe(303);
  });

  it('with programmatic, POST /auth/step-up answers 404 step_up_route_disabled for every caller and content type, setting no cookie', async () => {
    const fixture = await boot({ stepUpInitiation: 'programmatic' });

    const json = await stepUp(fixture);
    expect(json.status).toBe(404);
    await expect(json.json()).resolves.toEqual({ code: 'step_up_route_disabled' });
    expect(json.headers.getSetCookie()).toHaveLength(0);

    const form = await fixture.login.router.request('/auth/step-up', {
      body: new URLSearchParams({ purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: TARGET }).toString(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-remote_session=${fixture.cookie}`,
        origin: PUBLIC_ORIGIN,
      },
      method: 'POST',
    });
    expect(form.status).toBe(404);
    await expect(form.json()).resolves.toEqual({ code: 'step_up_route_disabled' });
    expect(form.headers.getSetCookie()).toHaveLength(0);

    const anonymous = await fixture.login.router.request('/auth/step-up', {
      body: JSON.stringify({ purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: TARGET }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(anonymous.status).toBe(404);
    await expect(anonymous.json()).resolves.toEqual({ code: 'step_up_route_disabled' });
  });

  it('beginStepUp runs the same ceremony as the route: 303 to the IdP with prompt=login plus the step-up cookie', async () => {
    const fixture = await boot({ stepUpInitiation: 'programmatic' });

    const response = await fixture.login.beginStepUp(beginRequest(fixture), beginInput);

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/api/v1/auth/oauth/authorize');
    expect(location.searchParams.get('prompt')).toBe('login');
    expect(location.searchParams.get('tenant')).toBe('sentropic');
    expect(readSetCookie(response, STEP_UP_COOKIE)).toMatch(/^v1\./);
    const pending = await fixture.login.readStepUpPendingAuthorization(response);
    expect(pending).toEqual(
      expect.objectContaining({
        purpose: 'operate-acquire',
        returnTo: RETURN_PATH,
        siteSessionId: fixture.session.siteSessionId,
        targetId: TARGET,
        userId: fixture.session.userId,
      }),
    );
  });

  it('beginStepUp shares the route implementation under the default route policy too', async () => {
    const fixture = await boot();

    const response = await fixture.login.beginStepUp(beginRequest(fixture), beginInput);

    expect(response.status).toBe(303);
    expect(readSetCookie(response, STEP_UP_COOKIE)).toMatch(/^v1\./);
  });

  it.each([
    ['a wrong Origin', { origin: 'https://evil.tld' }, 403, 'origin_mismatch'],
    ['no Origin', { origin: undefined }, 403, 'origin_mismatch'],
    ['no site cookie', { cookie: undefined }, 401, 'unauthenticated'],
  ])('beginStepUp refuses %s', async (_label, headers, status, code) => {
    const fixture = await boot({ stepUpInitiation: 'programmatic' });

    const response = await fixture.login.beginStepUp(
      beginRequest(fixture, headers as Record<string, string | undefined>),
      beginInput,
    );

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ code });
  });

  it.each([
    ['a returnTo outside the allowlist', { ...beginInput, returnTo: '/unlisted-path' }, 'invalid_return_to'],
    ['a blank targetId', { ...beginInput, targetId: '   ' }, 'invalid_target'],
    ['a targetId over 512 chars', { ...beginInput, targetId: 'x'.repeat(513) }, 'invalid_target'],
  ])('beginStepUp refuses %s', async (_label, input, code) => {
    const fixture = await boot({ stepUpInitiation: 'programmatic' });

    const response = await fixture.login.beginStepUp(beginRequest(fixture), input);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ code });
  });

  it('the route shares the same targetId length bound', async () => {
    const fixture = await boot();

    const response = await stepUp(fixture, { purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: 'x'.repeat(513) });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ code: 'invalid_target' });
  });
});

describe('createSiteLogin — ADDENDUM-r3 Δ6: one exact ACR wire value', () => {
  it('exports PASSKEY_FRESH_ACR as the exact wire value and the default requiredAcr', async () => {
    const fixture = await boot();

    expect(PASSKEY_FRESH_ACR).toBe('urn:sentropic:loa:passkey-fresh');
    expect(PASSKEY_FRESH_ACR).toBe(ACR);
    expect(fixture.login.policy.requiredAcr).toBe(PASSKEY_FRESH_ACR);
  });

  it('refuses an ID token carrying the prose nickname acr "passkey-fresh" at login', async () => {
    const idp = await createFakeIdp();
    const clock = createTestClock();
    const login = createSiteLogin(
      createTestPolicy(idp, clock, { allowedStepUpReturnPaths: [RETURN_PATH] }),
    );
    const start = await login.router.request('/auth/login?return_to=/sessions');
    const pending = await login.readPendingAuthorization(start);
    const preauth = readSetCookie(start, '__Host-remote_session_preauth') ?? '';
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    idp.nextClaims = {
      acr: 'passkey-fresh',
      amr: ['hwk', 'user', 'mfa'],
      auth_time: Math.floor(clock.now() / 1000),
      nonce: pending?.nonce,
      tid: 'sentropic',
    };

    const callback = await login.router.request(
      `/auth/callback?${new URLSearchParams({ code: 'c', state }).toString()}`,
      { headers: { cookie: `__Host-remote_session_preauth=${preauth}` } },
    );

    expect(callback.status).toBe(401);
    await expect(callback.json()).resolves.toEqual({ code: 'acr_mismatch' });
    expect(readSetCookie(callback, '__Host-remote_session')).toBeNull();
  });

  it('refuses the same nickname acr at step-up and mints no proof', async () => {
    const fixture = await boot();

    const response = await completeStepUp(fixture, 'stepup-jti-1', { acr: 'passkey-fresh' });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ code: 'acr_mismatch' });
    expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toBeNull();
  });

  it('compares acr by strict equality against a custom requiredAcr', async () => {
    const fixture = await boot({ requiredAcr: 'urn:example:custom-acr' }, { acr: 'urn:example:custom-acr' });

    expect(fixture.login.policy.requiredAcr).toBe('urn:example:custom-acr');
    const refused = await completeStepUp(fixture, 'stepup-jti-1', { acr: PASSKEY_FRESH_ACR });

    expect(refused.status).toBe(401);
    await expect(refused.json()).resolves.toEqual({ code: 'acr_mismatch' });
    expect(fixture.login.peekStepUpProof(fixture.session.siteSessionId)).toBeNull();
  });
});

describe('createSiteLogin — ADDENDUM-r3 Δ7: revokeStepUpAuthorizations', () => {
  it('removes only the requested binding and leaves other sessions untouched', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);
    await consume(fixture);
    const sid = fixture.session.siteSessionId;

    fixture.login.revokeStepUpAuthorizations('another-session', connection('conn-A'));
    expect(fixture.login.isStepUpAuthorized(sid, connection('conn-A'))).toBe(true);

    fixture.login.revokeStepUpAuthorizations(sid, connection('conn-B'));
    expect(fixture.login.isStepUpAuthorized(sid, connection('conn-A'))).toBe(true);

    fixture.login.revokeStepUpAuthorizations(sid, connection('conn-A'));
    expect(fixture.login.isStepUpAuthorized(sid, connection('conn-A'))).toBe(false);
  });

  it('removes every binding of the session when binding is omitted', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);
    await consume(fixture, { binding: popJkt('thumb-A') });
    const sid = fixture.session.siteSessionId;
    expect(fixture.login.isStepUpAuthorized(sid, popJkt('thumb-A'))).toBe(true);

    fixture.login.revokeStepUpAuthorizations(sid);

    expect(fixture.login.isStepUpAuthorized(sid, popJkt('thumb-A'))).toBe(false);
    expect(fixture.login.isStepUpAuthorized(sid, connection('conn-A'))).toBe(false);
  });

  it('keeps single-use semantics: a revoked authorization cannot be re-earned by replaying the proof', async () => {
    const fixture = await boot();
    await completeStepUp(fixture);
    await consume(fixture);

    fixture.login.revokeStepUpAuthorizations(fixture.session.siteSessionId);

    await expect(consume(fixture)).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-A'))).toBe(false);
  });
});
