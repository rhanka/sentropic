import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/env', () => ({ env: { DISABLE_RATE_LIMIT: undefined } }));
vi.mock('../../src/utils/client-ip', () => ({ resolveClientIp: () => 'test-client' }));

import {
  applyAuthRateLimiters,
  createRegisterIpRateLimiter,
  createSharedAuthRateLimiter,
  createVerifiedRegisterLimiter,
} from '../../src/middleware/auth-rate-limiters';

describe('auth rate limiter bindings', () => {
  it.each([
    '/api/v1/oauth/token',
    '/api/v1/oauth/introspect',
    '/api/v1/oauth/authorize',
    '/api/v1/oauth/revoke',
    '/api/v1/oauth/userinfo',
    '/api/v1/oauth/s2s/self-check',
    '/api/v1/auth/oauth/authorize',
  ])('rate limits %s', async (path) => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    const response = await app.request(path, { method: 'POST' });

    expect(response.headers.get('ratelimit-policy')).not.toBeNull();
  });

  it('enforces the shared 600 per minute cap on OAuth paths with the OAuth error form', async () => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let request = 0; request <= 600; request += 1) {
      const response = await app.request('/api/v1/oauth/token', { method: 'POST' });
      statuses.push(response.status);
      refused = response.status === 429 ? response : refused;
    }

    expect(statuses.slice(0, 600)).toEqual(Array.from({ length: 600 }, () => 200));
    expect(statuses.at(-1)).toBe(429);
    const body = await refused!.json();
    expect(body.error).toBe('temporarily_unavailable');
    expect(typeof body.error_description).toBe('string');
    expect(refused!.headers.get('retry-after')).not.toBeNull();
  });

  it('admits four invited paths in a row and 45 session checks', async () => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    const invitedPaths = [
      '/api/v1/auth/email/verify-request',
      '/api/v1/auth/email/verify-code',
      '/api/v1/auth/register/options',
      '/api/v1/auth/register/verify',
      '/api/v1/auth/login/options',
      '/api/v1/auth/login/verify',
      '/api/v1/auth/session',
      '/api/v1/auth/oauth/authorize',
      '/api/v1/oauth/authorize',
      '/api/v1/auth/magic-link/request',
      '/api/v1/auth/credentials',
      '/api/v1/auth/device/code',
    ];
    for (let person = 0; person < 4; person += 1) {
      for (const path of invitedPaths) {
        expect((await app.request(path, { method: 'POST' })).status).toBe(200);
      }
    }
    for (let check = 0; check < 45; check += 1) {
      const response = await app.request('/api/v1/auth/session', { method: 'GET' });
      expect(response.status).toBe(200);
      expect(response.headers.get('ratelimit-policy')).toBe('600;w=60');
    }
  });

  it('admits a normal registration (options + verify) through the mounted register limiter', async () => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await app.request('/api/v1/auth/register/options', { method: 'POST' })).status).toBe(200);
      expect((await app.request('/api/v1/auth/register/verify', { method: 'POST' })).status).toBe(200);
    }
  });
});

describe('shared auth rate limiter', () => {
  it('ignores a changing X-Forwarded-For: one shared bucket for everybody', async () => {
    const app = new Hono();
    app.use('/api/v1/auth/register/*', createSharedAuthRateLimiter({ limit: 3, windowMs: 60_000, name: 'test_shared' }));
    app.all('*', (c) => c.json({ ok: true }));

    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await app.request('/api/v1/auth/register/options', {
        method: 'POST',
        headers: { 'x-forwarded-for': `203.0.113.${attempt}` },
      });
      statuses.push(response.status);
      refused = response.status === 429 ? response : refused;
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
    const body = await refused!.json();
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused!.headers.get('retry-after')).toBe(String(body.error.retryAfterSeconds));
    expect(JSON.stringify(body)).not.toContain('203.0.113');
  });
});

describe('register rate limits', () => {
  it('refuses a no-proof flood from one address with a usable 429', async () => {
    const app = new Hono();
    app.use('/api/v1/auth/register/*', createRegisterIpRateLimiter({ limit: 3, keyGenerator: () => 'shared-lb' }));
    app.all('*', (c) => c.json({ ok: true }));

    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await app.request('/api/v1/auth/register/options', { method: 'POST' });
      statuses.push(response.status);
      refused = response.status === 429 ? response : refused;
    }

    expect(statuses).toEqual([200, 200, 200, 429]);
    const body = await refused!.json();
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused!.headers.get('retry-after')).toBe(String(body.error.retryAfterSeconds));
    expect(JSON.stringify(body)).not.toContain('shared-lb');
    expect(JSON.stringify(body)).not.toContain('@');
  });

  it('passes two hesitating registrations for two verified addresses behind one address', () => {
    const gate = createVerifiedRegisterLimiter();
    for (const email of ['first@example.com', 'second@example.com']) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(gate.consume('options', email).allowed).toBe(true);
        expect(gate.consume('verify', email).allowed).toBe(true);
      }
    }
  });

  it('bounds one verified address at ten calls per kind per hour, then recovers', () => {
    let at = 1_000_000;
    const gate = createVerifiedRegisterLimiter({ now: () => at });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(gate.consume('options', 'person@example.com').allowed).toBe(true);
    }
    const refused = gate.consume('options', 'person@example.com');
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(3600);
    // The verify budget is its own bucket.
    expect(gate.consume('verify', 'person@example.com').allowed).toBe(true);
    at += 60 * 60 * 1000;
    expect(gate.consume('options', 'person@example.com').allowed).toBe(true);
  });

  it('keeps its meaning when disabled', () => {
    const gate = createVerifiedRegisterLimiter({ disabled: () => true });
    for (let attempt = 0; attempt < 25; attempt += 1) {
      expect(gate.consume('options', 'person@example.com').allowed).toBe(true);
      expect(gate.consume('verify', 'person@example.com').allowed).toBe(true);
    }
  });
});
