import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { app } from '../../src/app';
import { env } from '../../src/config/env';
import {
  createAuthenticatedUser,
  authenticatedRequest,
  unauthenticatedRequest,
  cleanupAuthData,
} from '../utils/auth-helper';

// Exact-origin credentialed CORS (security fix 30/11): no `*.sent-tech.ca`
// wildcard may grant credentialed CORS. Untrusted content hosts
// (Pages subdomains, present and future) must get NO ACAO/ACAC.
describe('Exact-origin credentialed CORS', () => {
  let user: any;

  // Exact https origins effectively configured (no wildcards, no schemes).
  const exactHttpsOrigins = env.CORS_ALLOWED_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter((o) => o.startsWith('https://') && !o.includes('*'));

  const localOrigin = env.CORS_ALLOWED_ORIGINS.split(',').map((o) => o.trim())[0]
    ?? 'http://localhost:5173';

  beforeEach(async () => {
    user = await createAuthenticatedUser('editor');
  });

  afterEach(async () => {
    await cleanupAuthData();
  });

  describe('untrusted subdomains are denied', () => {
    const evilOrigins = [
      'https://evil.pages.sent-tech.ca',
      'https://x.pages.immo.sent-tech.ca',
    ];

    for (const evil of evilOrigins) {
      it(`preflight from ${evil} gets no ACAO/ACAC`, async () => {
        const response = await unauthenticatedRequest(app, 'OPTIONS', '/api/v1/organizations', null, {
          Origin: evil,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Content-Type, Authorization',
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
        // Denied preflights still vary the (empty) answer per origin. (R3 finding 4.)
        expect(response.headers.get('Vary')).toContain('Origin');
      });

      it(`actual request from ${evil} gets no ACAO/ACAC`, async () => {
        const response = await authenticatedRequest(app, 'GET', '/api/v1/organizations', user.sessionToken, null, {
          Origin: evil,
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
        expect(response.headers.get('Vary')).toContain('Origin');
      });
    }

    it('arbitrary new subdomains are denied (no wildcard)', async () => {
      const response = await authenticatedRequest(app, 'GET', '/api/v1/organizations', user.sessionToken, null, {
        Origin: 'https://app.sent-tech.ca',
      });

      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    });
  });

  describe('exact legitimate origins still work', () => {
    const workingOrigins = exactHttpsOrigins.length > 0 ? exactHttpsOrigins : [localOrigin];

    for (const origin of workingOrigins) {
      it(`preflight from exact origin ${origin} keeps ACAO/ACAC`, async () => {
        const response = await unauthenticatedRequest(app, 'OPTIONS', '/api/v1/organizations', null, {
          Origin: origin,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'Content-Type, Authorization',
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
        // Preflight echoes the requested headers, so it varies on both. (R3 finding 4.)
        expect(response.headers.get('Vary')).toContain('Origin');
        expect(response.headers.get('Vary')).toContain('Access-Control-Request-Headers');
      });

      it(`actual request from exact origin ${origin} keeps ACAO/ACAC`, async () => {
        const response = await authenticatedRequest(app, 'GET', '/api/v1/organizations', user.sessionToken, null, {
          Origin: origin,
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
        expect(response.headers.get('Vary')).toContain('Origin');
      });
    }

    it('local dev origin keeps working', async () => {
      const response = await unauthenticatedRequest(app, 'OPTIONS', '/api/v1/organizations', null, {
        Origin: localOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Content-Type, Authorization',
      });

      expect(response.status).toBe(204);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(localOrigin);
      expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    });
  });
});
