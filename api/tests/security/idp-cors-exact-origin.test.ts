import { describe, it, expect } from 'vitest';
import { createIdpApp } from '../../../apps/auth-idp/idp-app';

// Exact-origin credentialed CORS at the standalone IdP (security fix 30/11,
// R3 finding 6): integration-level preflight + actual coverage through the
// real IdP middleware with the FIXED prod trio — never derived from runtime
// env, so an env regression cannot shrink coverage silently.
const EXACT_PROD_ORIGINS = [
  'https://sentropic.sent-tech.ca',
  'https://auth.sent-tech.ca',
  'https://design-system.sent-tech.ca',
];

const EVIL_ORIGINS = [
  'https://evil.pages.sent-tech.ca',
  'https://x.pages.immo.sent-tech.ca',
  'https://app.sent-tech.ca',
  'https://malicious.com',
];

describe('IdP exact-origin credentialed CORS', () => {
  const idp = createIdpApp();

  describe('untrusted subdomains are denied', () => {
    for (const evil of EVIL_ORIGINS) {
      it(`preflight from ${evil} gets no ACAO/ACAC`, async () => {
        const response = await idp.request('/api/v1/auth/session', {
          method: 'OPTIONS',
          headers: {
            Origin: evil,
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'Content-Type, Authorization',
          },
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
        expect(response.headers.get('Vary')).toContain('Origin');
      });

      it(`actual request from ${evil} gets no ACAO/ACAC`, async () => {
        const response = await idp.request('/api/v1/auth/session', {
          headers: { Origin: evil },
        });

        expect(response.status).toBe(401);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
        expect(response.headers.get('Vary')).toContain('Origin');
      });
    }
  });

  describe('exact prod origins still work', () => {
    for (const origin of EXACT_PROD_ORIGINS) {
      it(`preflight from exact origin ${origin} keeps ACAO/ACAC`, async () => {
        const response = await idp.request('/api/v1/auth/session', {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'Content-Type, Authorization',
          },
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
        expect(response.headers.get('Vary')).toContain('Origin');
        expect(response.headers.get('Vary')).toContain('Access-Control-Request-Headers');
      });

      it(`actual request from exact origin ${origin} keeps ACAO/ACAC`, async () => {
        const response = await idp.request('/api/v1/auth/session', {
          headers: { Origin: origin },
        });

        expect(response.status).toBe(401);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin);
        expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
        expect(response.headers.get('Vary')).toContain('Origin');
      });
    }
  });
});
