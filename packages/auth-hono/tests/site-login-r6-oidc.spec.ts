import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';

import { createOidcClient } from '../src/site-login/index.js';

import { CLIENT_ID, ISSUER } from './__fixtures__/site-login/fake-idp.js';

// RV-1148 #4: jwtVerify requires exp/iat/sub, and a `kid` miss triggers a
// JWKS refresh (with a cooldown) instead of breaking until restart.

interface RotatingIdp {
  readonly fetchImpl: typeof fetch;
  readonly jwksFetches: number[];
  sign(claims: Record<string, unknown>, kid: string, flags?: { iat?: boolean; exp?: boolean }): Promise<string>;
  rotate(): Promise<void>;
}

const createRotatingIdp = async (): Promise<RotatingIdp> => {
  let keyPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  let kid = 'kid-1';
  const jwksFetches: number[] = [];

  const jwksDocument = async () => ({
    keys: [{ ...(await exportJWK(keyPair.publicKey)), alg: 'EdDSA', kid, use: 'sig' }],
  });

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return new Response(
        JSON.stringify({
          authorization_endpoint: `${ISSUER}/api/v1/auth/oauth/authorize`,
          issuer: ISSUER,
          jwks_uri: `${ISSUER}/.well-known/jwks.json`,
          token_endpoint: `${ISSUER}/api/v1/auth/oauth/token`,
        }),
        { headers: { 'content-type': 'application/json' }, status: 200 },
      );
    }
    if (url === `${ISSUER}/.well-known/jwks.json`) {
      jwksFetches.push(Date.now());
      return new Response(JSON.stringify(await jwksDocument()), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const sign = (
    claims: Record<string, unknown>,
    signKid: string,
    flags: { iat?: boolean; exp?: boolean } = {},
  ): Promise<string> => {
    const jwt = new SignJWT({ sub: 'user-owner-1', ...claims }).setProtectedHeader({ alg: 'EdDSA', kid: signKid });
    if (flags.iat !== false) jwt.setIssuedAt();
    if (flags.exp !== false) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + 300);
    return jwt.setIssuer(ISSUER).setAudience(CLIENT_ID).sign(keyPair.privateKey);
  };

  return {
    fetchImpl,
    jwksFetches,
    sign,
    rotate: async () => {
      keyPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
      kid = 'kid-2';
    },
  };
};

describe('r6 #4 — ID-token verification hardening', () => {
  it('rejects a token without exp (requiredClaims exp/iat/sub)', async () => {
    const idp = await createRotatingIdp();
    const client = createOidcClient({ fetchImpl: idp.fetchImpl, issuer: ISSUER });
    await client.discover();

    const token = await idp.sign({}, 'kid-1', { exp: false });

    await expect(client.verifyIdToken(token, { audience: CLIENT_ID })).rejects.toThrow();
  });

  it('rejects a token without iat even when exp is present', async () => {
    const idp = await createRotatingIdp();
    const client = createOidcClient({ fetchImpl: idp.fetchImpl, issuer: ISSUER });
    await client.discover();

    const token = await idp.sign({}, 'kid-1', { iat: false });

    await expect(client.verifyIdToken(token, { audience: CLIENT_ID })).rejects.toThrow();
  });

  it('refreshes the JWKS on a kid miss when the cooldown has elapsed', async () => {
    const idp = await createRotatingIdp();
    const client = createOidcClient({ fetchImpl: idp.fetchImpl, issuer: ISSUER, jwksRefreshCooldownMs: 0 });
    await client.discover();
    expect(idp.jwksFetches).toHaveLength(1);

    await idp.rotate();
    const token = await idp.sign({}, 'kid-2');

    const verified = await client.verifyIdToken(token, { audience: CLIENT_ID });
    expect(verified.payload['sub']).toBe('user-owner-1');
    expect(idp.jwksFetches).toHaveLength(2);
  });

  it('does not refetch the JWKS on a kid miss within the cooldown', async () => {
    const idp = await createRotatingIdp();
    const client = createOidcClient({ fetchImpl: idp.fetchImpl, issuer: ISSUER });
    await client.discover();

    await idp.rotate();
    const token = await idp.sign({}, 'kid-2');

    await expect(client.verifyIdToken(token, { audience: CLIENT_ID })).rejects.toThrow();
    expect(idp.jwksFetches).toHaveLength(1);
  });
});
