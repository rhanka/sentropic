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
      const request = input instanceof Request ? input : null;
      const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      const init2 = request && init === undefined ? undefined : init;
      const redirect = init2?.redirect ?? request?.redirect ?? 'follow';
      const method = init2?.method ?? request?.method ?? 'GET';
      const body = init2?.body ?? (request ? await request.clone().text() : undefined);
      const headers = new Headers(init2?.headers ?? request?.headers);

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
      if (url === `${ISSUER}/api/v1/auth/oauth/token` && method === 'POST') {
        const parsed = Object.fromEntries(new URLSearchParams(String(body ?? '')));
        tokenRequests.push({ authorization: headers.get('authorization'), body: parsed, redirect });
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
    // `sub`/`jti` are seeded from the payload rather than the `setSubject`/
    // `setJti` setters so a test can override them, and an explicit `undefined`
    // omits the claim (`jose` setters would silently win over the payload).
    signIdToken: (claims) => {
      const merged: Record<string, unknown> = {
        acr: ACR,
        amr: AMR,
        jti: 'login-jti-1',
        sub: USER_ID,
        tenant: 'sentropic',
        tid: 'sentropic',
        ...claims,
      };
      const payload = Object.fromEntries(
        Object.entries(merged).filter(([, value]) => value !== undefined),
      );
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'EdDSA', kid: 'kid-1' })
        .setIssuedAt()
        // `exp` is a required claim for site-login verification; mint a token
        // that is valid against the real clock (jose checks exp in real time).
        .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
        .setIssuer(ISSUER)
        .setAudience(CLIENT_ID)
        .sign(keyPair.privateKey);
    },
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
