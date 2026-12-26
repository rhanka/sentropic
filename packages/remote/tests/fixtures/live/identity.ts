// The tier identity provider behind `fetch`, for suites that run the real
// `@sentropic/auth-hono` stack in process: discovery, keys and token endpoint.
// `approve` is the passkey confirmation; the caller decides when it happened.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';

export interface IdentityOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly subject: string;
  readonly tenantId: string;
}

const base64url = (value: string) => Buffer.from(value).toString('base64url');

export function identityProvider(options: IdentityOptions) {
  const { issuer, clientId } = options;
  const keys = generateKeyPairSync('ed25519');
  const codes = new Map<string, { nonce: string; challenge: string; authTime: number }>();

  function idToken(nonce: string, authTime: number): string {
    const now = Math.floor(Date.now() / 1000);
    const input = [{ alg: 'EdDSA', kid: 'live-1', typ: 'JWT' }, {
      iss: issuer, aud: clientId, sub: options.subject, tid: options.tenantId, jti: randomUUID(), nonce,
      email: 'camille.martin@example.test', email_verified: true,
      acr: 'urn:sentropic:loa:passkey-fresh', amr: ['hwk', 'user', 'mfa'], auth_time: authTime, iat: now, exp: now + 600,
    }].map((part) => base64url(JSON.stringify(part))).join('.');
    return `${input}.${sign(null, Buffer.from(input), keys.privateKey).toString('base64url')}`;
  }

  const answer: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    switch (url.href.slice(issuer.length)) {
      case '/.well-known/openid-configuration': return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/api/v1/auth/oauth/authorize`,
        token_endpoint: `${issuer}/api/v1/auth/oauth/token`,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
      });
      case '/.well-known/jwks.json': return Response.json({
        keys: [{ ...keys.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid: 'live-1', use: 'sig' }],
      });
      case '/api/v1/auth/oauth/token': {
        const form = new URLSearchParams(String(init?.body));
        const code = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const verifier = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!code || verifier !== code.challenge) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return Response.json({ id_token: idToken(code.nonce, code.authTime), token_type: 'Bearer' });
      }
      default: return new Response(null, { status: 404 });
    }
  };

  return {
    /** Runs `compose` with the issuer answered here and every other host untouched. */
    serving<T>(compose: () => T): T {
      const network = globalThis.fetch;
      globalThis.fetch = (input, init) =>
        String(input instanceof Request ? input.url : input).startsWith(issuer) ? answer(input, init) : network(input, init);
      try { return compose(); } finally { globalThis.fetch = network; }
    },
    /** Confirms the passkey of one authorization request; answers the callback path. */
    approve(location: string, authTimeMs: number): string {
      const url = new URL(location);
      assert.ok(url.href.startsWith(`${issuer}/api/v1/auth/oauth/authorize?`), 'the ceremony leaves for the provider');
      const code = randomUUID();
      codes.set(code, {
        nonce: url.searchParams.get('nonce')!, challenge: url.searchParams.get('code_challenge')!,
        authTime: Math.floor(authTimeMs / 1000),
      });
      return '/auth/callback?' + new URLSearchParams({ code, state: url.searchParams.get('state')! });
    },
  };
}
