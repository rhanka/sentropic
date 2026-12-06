import { describe, expect, it } from 'vitest';

import { createSiteLogin } from '../src/site-login/index.js';

import { CLIENT_SECRET, createFakeIdp } from './__fixtures__/site-login/fake-idp.js';
import { TEST_SESSION_KEY, createTestClock, createTestPolicy } from './__fixtures__/site-login/policy.js';

// RV-1148 #2/#7/#9: no secret is reachable from `handle.policy` or any
// serializable object, `mount` throws on unsupported routes, and the policy
// numerics are validated (fail closed on NaN / empty requiredAmr).

describe('r6 #2 — handle.policy exposes no clientSecret or sessionKey', () => {
  it('redacts the secrets from the policy view and from any JSON-serialized handle', async () => {
    const idp = await createFakeIdp();
    const login = createSiteLogin(createTestPolicy(idp, createTestClock()));

    const policy = login.policy as Record<string, unknown>;
    expect(policy['clientSecret']).toBeUndefined();
    expect(policy['sessionKey']).toBeUndefined();
    expect(policy['previousSessionKey']).toBeUndefined();

    const serialized = JSON.stringify(login);
    expect(serialized).not.toContain(CLIENT_SECRET);
    expect(serialized).not.toContain(JSON.stringify(TEST_SESSION_KEY).slice(1, 20));
    expect(serialized).not.toContain('"sessionKey"');
    expect(serialized).not.toContain('"clientSecret"');
  });
});

describe('r6 #7 — mount throws on unsupported route specs', () => {
  it('throws for a custom mount path or step-up route instead of silently ignoring it', async () => {
    const { Hono } = await import('hono');
    const idp = await createFakeIdp();
    const login = createSiteLogin(createTestPolicy(idp, createTestClock()));

    expect(() => login.mount(new Hono(), { path: '/custom' })).toThrow(/path/);
    expect(() =>
      login.mount(new Hono(), { path: '/auth', stepUp: { method: 'POST', path: '/elsewhere' } }),
    ).toThrow(/stepUp/);
    expect(() =>
      login.mount(new Hono(), { path: '/auth', stepUp: { method: 'GET', path: '/step-up' } as never }),
    ).toThrow(/stepUp/);
    expect(() => login.mount(new Hono(), { path: '/auth' })).not.toThrow();
    expect(() => login.mount(new Hono())).not.toThrow();
  });
});

describe('r6 #9 — policy numerics are validated and requiredAmr is non-empty', () => {
  const make = async (overrides: Record<string, unknown>) => {
    const idp = await createFakeIdp();
    return createSiteLogin(createTestPolicy(idp, createTestClock(), overrides as never));
  };

  it.each([
    ['clockSkewSeconds: NaN', { clockSkewSeconds: NaN }],
    ['clockSkewSeconds: negative', { clockSkewSeconds: -1 }],
    ['sessionTtlSeconds: NaN', { sessionTtlSeconds: NaN }],
    ['sessionTtlSeconds: 0', { sessionTtlSeconds: 0 }],
    ['sessionTtlSeconds: Infinity', { sessionTtlSeconds: Infinity }],
    ['preauthTtlSeconds: NaN', { preauthTtlSeconds: NaN }],
    ['maxAuthAgeSeconds: NaN', { maxAuthAgeSeconds: NaN }],
    ['maxStepUpProofAgeSeconds: NaN', { maxStepUpProofAgeSeconds: NaN }],
    ['requiredAmr: []', { requiredAmr: [] }],
  ])('createSiteLogin throws for %s', async (_label, overrides) => {
    await expect(make(overrides)).rejects.toThrow(/site-login:/);
  });

  it('accepts valid numerics and a custom non-empty requiredAmr', async () => {
    const login = await make({
      clockSkewSeconds: 0,
      requiredAmr: ['hwk'],
      sessionTtlSeconds: 3600,
    });
    expect(login.policy.clockSkewSeconds).toBe(0);
    expect(login.policy.sessionTtlSeconds).toBe(3600);
    expect(login.policy.requiredAmr).toEqual(['hwk']);
  });
});
