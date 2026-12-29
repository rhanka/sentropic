import { readFileSync } from 'node:fs';

import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/env', () => ({ env: { DISABLE_RATE_LIMIT: undefined } }));

import { logger } from '../../src/logger';
import {
  applyAuthRateLimiters,
  createFixedWindowCounter,
  createRefusalLogger,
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

  it.each([
    ['federation starts', ['/api/v1/auth/federation/google/start'], 120],
    ['device codes', ['/api/v1/auth/device/code'], 120],
    ['sign-ins and device codes together', ['/api/v1/auth/login/options', '/api/v1/auth/device/code'], 120],
    ['mail requests of both kinds', ['/api/v1/auth/email/verify-request', '/api/v1/auth/magic-link/request'], 60],
    ['code answers', ['/api/v1/auth/email/verify-code'], 120],
  ])('refuses the call after the shared cap of %s', async (_name, paths, limit) => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    const statuses: number[] = [];
    for (let call = 0; call <= limit; call += 1) {
      statuses.push((await app.request(paths[call % paths.length]!, { method: 'POST' })).status);
    }
    expect(statuses.slice(0, limit)).toEqual(Array.from({ length: limit }, () => 200));
    expect(statuses.at(-1)).toBe(429);
  });

  it('admits forty invited persons and 45 session checks in one minute', async () => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    // Both sign-in pages list the providers; the login page also asks for the passkey by itself.
    const pageLoads = [
      ['GET', '/api/v1/auth/federation/providers'],
      ['POST', '/api/v1/auth/login/options'],
      ['GET', '/api/v1/auth/federation/providers'],
    ] as const;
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
      '/api/v1/auth/credentials',
    ];
    for (let person = 0; person < 40; person += 1) {
      for (const [method, path] of pageLoads) {
        expect((await app.request(path, { method })).status).toBe(200);
      }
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

describe('auth rate limit reporting', () => {
  it.each([
    ['/api/v1/auth/login/options', '120;w=60'],
    ['/api/v1/auth/email/verify-request', '60;w=600'],
    ['/api/v1/auth/email/verify-code', '120;w=600'],
    ['/api/v1/auth/register/options', '600;w=60'],
  ])('announces the tightest cap of %s', async (path, policy) => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    expect((await app.request(path, { method: 'POST' })).headers.get('ratelimit-policy')).toBe(policy);
  });

  it('counts the list of providers in the general cap only', async () => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    for (let call = 0; call < 121; call += 1) {
      const listed = await app.request('/api/v1/auth/federation/providers');
      expect(listed.status).toBe(200);
      expect(listed.headers.get('ratelimit-policy')).toBe('600;w=60');
    }
    const start = await app.request('/api/v1/auth/federation/google/start');
    expect(start.status).toBe(200);
    expect(start.headers.get('ratelimit-policy')).toBe('120;w=60');
  });

  it('logs one refusal window once, whatever the moment of each refusal', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    let at = 1_000_400;
    const count = createFixedWindowCounter(60_000, () => at);
    const log = createRefusalLogger('test_window', 'Test refusal');
    const refuse = () => {
      const hit = count('key', 1);
      if (!hit.allowed) log(hit, at);
      return hit.allowed;
    };

    expect(refuse()).toBe(true);
    for (const later of [100, 700, 1_300, 59_000]) {
      at = 1_000_400 + later;
      expect(refuse()).toBe(false);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    at = 1_060_400;
    expect(refuse()).toBe(true);
    expect(refuse()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('auth rate limiter wiring', () => {
  const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

  it('applies the shared limiters in the standalone IdP app', () => {
    expect(read('../../../apps/auth-idp/idp-app.ts')).toContain('applyAuthRateLimiters(app)');
  });

  it('applies the same shared limiters in the product app', () => {
    expect(read('../../../api/src/app.ts')).toContain('applyAuthRateLimiters(app)');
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
    expect(body.error.message).toBe('Too many attempts. Try again later.');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused!.headers.get('retry-after')).toBe(String(body.error.retryAfterSeconds));
    expect(JSON.stringify(body)).not.toContain('203.0.113');
  });
});

describe('register rate limits', () => {
  it('passes two hesitating registrations for two verified addresses behind one address', () => {
    const gate = createVerifiedRegisterLimiter();
    for (const email of ['first@example.com', 'second@example.com']) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(gate.consume('options', email).allowed).toBe(true);
        expect(gate.consume('verify', email).allowed).toBe(true);
      }
    }
  });

  it('bounds one verified address at ten calls per kind per 10 minutes, then recovers', () => {
    let at = 1_000_000;
    const gate = createVerifiedRegisterLimiter({ now: () => at });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(gate.consume('options', 'person@example.com').allowed).toBe(true);
    }
    const refused = gate.consume('options', 'person@example.com');
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(600);
    // The verify budget is its own bucket.
    expect(gate.consume('verify', 'person@example.com').allowed).toBe(true);
    at += 10 * 60 * 1000;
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
