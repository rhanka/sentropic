import type {
  ConsumedStepUpJtiRecord,
  SiteLoginHandle,
  SiteLoginPolicy,
  SiteLoginSession,
  StepUpJtiStore,
} from '../../../src/site-login/index.js';
import { createSiteLogin } from '../../../src/site-login/index.js';

import { ACR, PUBLIC_ORIGIN, USER_ID, createFakeIdp, readSetCookie, type FakeIdp } from './fake-idp.js';
import { createTestClock, createTestPolicy, type TestClock } from './policy.js';

export const SESSION_COOKIE = '__Host-remote_session';
export const PREAUTH_COOKIE = '__Host-remote_session_preauth';
export const STEP_UP_COOKIE = '__Host-remote_session_stepup';
export const RETURN_PATH = '/auth/step-up/done';

export interface MemoryJtiStore extends StepUpJtiStore {
  readonly consumed: Set<string>;
  readonly records: ConsumedStepUpJtiRecord[];
}

export const memoryJtiStore = (): MemoryJtiStore => {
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

export interface SiteLoginFixture {
  readonly clock: TestClock;
  readonly idp: FakeIdp;
  readonly jtiStore: MemoryJtiStore;
  readonly login: SiteLoginHandle;
  readonly session: SiteLoginSession;
  readonly cookie: string;
}

/** Logs a user in through the fake IdP; returns handle, session and cookie. */
export const bootSiteLogin = async (
  overrides: Partial<SiteLoginPolicy> = {},
  loginClaims: Record<string, unknown> = {},
): Promise<SiteLoginFixture> => {
  const idp = await createFakeIdp();
  const clock = createTestClock();
  const jtiStore = memoryJtiStore();
  const login = createSiteLogin(
    createTestPolicy(idp, clock, { allowedStepUpReturnPaths: [RETURN_PATH], stepUpJtiStore: jtiStore, ...overrides }),
  );
  const start = await login.router.request('/auth/login?return_to=/sessions');
  const pending = await login.readPendingAuthorization(start);
  const preauth = readSetCookie(start, PREAUTH_COOKIE) ?? '';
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
    { headers: { cookie: `${PREAUTH_COOKIE}=${preauth}` } },
  );
  const cookie = readSetCookie(callback, SESSION_COOKIE) ?? '';
  const session = await login.readSession(
    new Request(`${PUBLIC_ORIGIN}/auth/session`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }),
  );
  if (!session) throw new Error('login failed');
  return { clock, cookie, idp, jtiStore, login, session };
};

/** POST /auth/step-up with the session cookie and exact Origin. */
export const startStepUp = async (
  fixture: SiteLoginFixture,
  body: Record<string, unknown> = { purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId: 'target-1' },
  headers: Record<string, string | undefined> = {},
): Promise<Response> => {
  const merged: Record<string, string> = {
    'content-type': 'application/json',
    cookie: `${SESSION_COOKIE}=${fixture.cookie}`,
    origin: PUBLIC_ORIGIN,
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) delete merged[name];
    else merged[name] = value;
  }
  return fixture.login.router.request('/auth/step-up', { body: JSON.stringify(body), headers: merged, method: 'POST' });
};

/** Completes a step-up ceremony at the callback; returns the raw response. */
export const completeStepUp = async (
  fixture: SiteLoginFixture,
  options: { readonly jti?: string; readonly targetId?: string; readonly claims?: Record<string, unknown> } = {},
): Promise<Response> => {
  const jti = options.jti ?? 'stepup-jti-1';
  const targetId = options.targetId ?? 'target-1';
  const start = await startStepUp(fixture, { purpose: 'operate-acquire', returnTo: RETURN_PATH, targetId });
  const pendingCookie = readSetCookie(start, STEP_UP_COOKIE) ?? '';
  const pending = await fixture.login.readStepUpPendingAuthorization(start);
  fixture.idp.nextClaims = {
    acr: ACR,
    amr: ['hwk', 'user', 'mfa'],
    auth_time: Math.floor(fixture.clock.now() / 1000),
    jti,
    nonce: pending?.nonce,
    sub: USER_ID,
    tid: 'sentropic',
    ...options.claims,
  };
  return fixture.login.router.request(
    `/auth/callback?${new URLSearchParams({ code: `code-${jti}`, state: stepUpState(start) }).toString()}`,
    { headers: { cookie: `${STEP_UP_COOKIE}=${pendingCookie}; ${SESSION_COOKIE}=${fixture.cookie}` } },
  );
};

const stepUpState = (start: Response): string =>
  new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';

export const connection = (value: string) => ({ kind: 'connection', value }) as const;

export const consumeProof = (
  fixture: SiteLoginFixture,
  overrides: Partial<Parameters<SiteLoginHandle['consumeStepUpProof']>[0]> = {},
) =>
  fixture.login.consumeStepUpProof({
    binding: connection('conn-A'),
    purpose: 'operate-acquire',
    siteSessionId: fixture.session.siteSessionId,
    targetId: 'target-1',
    userId: fixture.session.userId,
    ...overrides,
  });

export const sessionRequest = (fixture: SiteLoginFixture, cookieHeader: string, extra: Record<string, string> = {}) =>
  new Request(`${PUBLIC_ORIGIN}/auth/session`, { headers: { cookie: cookieHeader, ...extra } });
