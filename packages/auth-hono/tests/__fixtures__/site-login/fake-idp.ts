import { SignJWT, exportJWK, generateKeyPair } from 'jose';

export const ISSUER = 'https://auth.test.sent-tech.ca';
export const PUBLIC_ORIGIN = 'https://remote.sent-tech.ca';
export const CLIENT_ID = 'remote';
export const CLIENT_SECRET = 'client-secret-value';
export const REDIRECT_URI = `${PUBLIC_ORIGIN}/auth/callback`;
export const USER_ID = 'user-owner-1';
export const ACR = 'urn:sentropic:loa:passkey-fresh';
export const AMR = ['hwk', 'user', 'mfa'];

export interface FakeTokenRequest {
  readonly authorization: string | null;
  readonly body: Record<string, string>;
  readonly redirect: string;
}

export interface FakeIdp {
  readonly keyPair: Awaited<ReturnType<typeof generateKeyPair>>;
  readonly tokenRequests: FakeTokenRequest[];
  readonly fetchImpl: typeof fetch;
  /** Claims returned by the next token exchange; tests mutate `nextClaims`. */
  nextClaims: Record<string, unknown>;
  failTokenExchange: boolean;
  signIdToken(claims: Record<string, unknown>): Promise<string>;
}

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status: 200,
  });

export const createFakeIdp = async (): Promise<FakeIdp> => {
  const keyPair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const publicJwk = { ...(await exportJWK(keyPair.publicKey)), alg: 'EdDSA', kid: 'kid-1', use: 'sig' };
  const tokenRequests: FakeTokenRequest[] = [];

  const idp: FakeIdp = {
    failTokenExchange: false,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const redirect = init?.redirect ?? 'follow';

      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        return jsonResponse({
          authorization_endpoint: `${ISSUER}/api/v1/auth/oauth/authorize`,
          id_token_signing_alg_values_supported: ['EdDSA'],
          issuer: ISSUER,
          jwks_uri: `${ISSUER}/.well-known/jwks.json`,
          token_endpoint: `${ISSUER}/api/v1/auth/oauth/token`,
        });
      }
      if (url === `${ISSUER}/.well-known/jwks.json`) {
        return jsonResponse({ keys: [publicJwk] });
      }
      if (url === `${ISSUER}/api/v1/auth/oauth/token`) {
        const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
        const headers = new Headers(init?.headers);
        tokenRequests.push({ authorization: headers.get('authorization'), body, redirect });
        if (idp.failTokenExchange) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        return jsonResponse({
          access_token: 'access-token',
          id_token: await idp.signIdToken(idp.nextClaims),
          token_type: 'Bearer',
        });
      }

      return new Response('not found', { status: 404 });
    }) as typeof fetch,
    keyPair,
    nextClaims: {},
    signIdToken: (claims) =>
      new SignJWT({ acr: ACR, amr: AMR, tenant: 'sentropic', tid: 'sentropic', ...claims })
        .setProtectedHeader({ alg: 'EdDSA', kid: 'kid-1' })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(CLIENT_ID)
        .setSubject(USER_ID)
        .setJti('login-jti-1')
        .sign(keyPair.privateKey),
    tokenRequests,
  };

  return idp;
};

export const readSetCookie = (response: Response, name: string): string | null => {
  const cookies = response.headers.getSetCookie?.() ?? [];
  const match = cookies.find((cookie) => cookie.startsWith(`${name}=`));
  if (!match) return null;
  return match.split(';')[0]!.slice(name.length + 1);
};

export const readSetCookieAttributes = (response: Response, name: string): string | null => {
  const cookies = response.headers.getSetCookie?.() ?? [];
  return cookies.find((cookie) => cookie.startsWith(`${name}=`)) ?? null;
};

export const randomState = (): string => 'state-0123456789abcdef0123456789abcdef';
export const randomNonce = (): string => 'nonce-0123456789abcdef0123456789abcdef';
export const randomVerifier = (): string => 'verifier-0123456789abcdef0123456789abcdef012345';
