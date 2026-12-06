import type { SiteLoginPolicy } from '../../../src/site-login/index.js';

import {
  CLIENT_ID,
  CLIENT_SECRET,
  ISSUER,
  PUBLIC_ORIGIN,
  REDIRECT_URI,
  USER_ID,
  type FakeIdp,
} from './fake-idp.js';

export const FIXED_NOW = Date.parse('2026-12-07T10:00:00.000Z');

export const TEST_SESSION_KEY = new Uint8Array(32).fill(7);

export interface TestClock {
  now: () => number;
  set: (epochMs: number) => void;
  advance: (ms: number) => void;
}

export const createTestClock = (startMs = FIXED_NOW): TestClock => {
  let current = startMs;
  return {
    advance: (ms) => {
      current += ms;
    },
    now: () => current,
    set: (epochMs) => {
      current = epochMs;
    },
  };
};

export const createTestPolicy = (
  idp: FakeIdp,
  clock: TestClock,
  overrides: Partial<SiteLoginPolicy> = {},
): SiteLoginPolicy => ({
  allowedUserIds: [USER_ID],
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  cookieName: '__Host-remote_session',
  fetchImpl: idp.fetchImpl,
  issuer: ISSUER,
  meshId: 'remote-preprod',
  now: clock.now,
  publicOrigin: PUBLIC_ORIGIN,
  redirectUri: REDIRECT_URI,
  sessionKey: TEST_SESSION_KEY,
  site: 'remote',
  tenantId: 'sentropic',
  ...overrides,
});
