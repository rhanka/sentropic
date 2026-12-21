import { describe, expect, it } from 'vitest';
import {
  refreshTokenGrant,
  startLoopbackReceiver,
  validateIdToken,
} from '../../../src/workstation/enrolment-client/oauth-pkce.js';

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

describe('workstation/enrolment-client oauth-pkce loopback, refresh grant, id_token', () => {
  it('receives authorization code via loopback HTTP listener and closes cleanly', async () => {
    const receiver = await startLoopbackReceiver({
      port: 0,
      state: 'st-123',
      issuer: 'https://auth.example.com',
      requireIss: true,
      timeoutMs: 5_000,
    });
    try {
      const res = await fetch(`${receiver.redirectUri}?code=abc-code&state=st-123&iss=${encodeURIComponent('https://auth.example.com')}`);
      expect(res.status).toBe(200);
      await expect(receiver.code).resolves.toBe('abc-code');
    } finally {
      await receiver.close();
    }
  });

  it('validates id_token issuer, audience, nonce, and expiry', () => {
    const now = Math.floor(Date.now() / 1000);
    const idToken = fakeJwt({
      iss: 'https://auth.example.com',
      aud: 'h2a-cli',
      sub: 'user-1',
      nonce: 'n-1',
      iat: now - 5,
      exp: now + 300,
    });
    const claims = validateIdToken(idToken, {
      issuer: 'https://auth.example.com',
      clientId: 'h2a-cli',
      nonce: 'n-1',
      now: now * 1000,
    });
    expect(claims.subject).toBe('user-1');
    expect(() =>
      validateIdToken(idToken, {
        issuer: 'https://evil.example.com',
        clientId: 'h2a-cli',
        nonce: 'n-1',
        now: now * 1000,
      }),
    ).toThrow();
  });

  it('posts refresh_token grant and returns updated token set', async () => {
    const tokens = await refreshTokenGrant(
      async (url, init) => {
        expect(String(url)).toBe('https://auth.example.com/oauth/token');
        const body = String(init?.body ?? '');
        expect(body).toContain('grant_type=refresh_token');
        expect(body).toContain('refresh_token=rt-old');
        return new Response(
          JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, token_type: 'Bearer' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      {
        issuer: 'https://auth.example.com',
        authorizationEndpoint: 'https://auth.example.com/oauth/authorize',
        tokenEndpoint: 'https://auth.example.com/oauth/token',
        authorizationResponseIssParameterSupported: true,
        supportsResource: true,
      },
      {
        clientId: 'h2a-cli',
        refreshToken: 'rt-old',
        resource: 'https://app.example.com/mcp',
      },
    );
    expect(tokens.accessToken).toBe('at-new');
    expect(tokens.refreshToken).toBe('rt-new');
  });
});
