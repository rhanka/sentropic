import { createLocalJWKSet, jwtVerify, type JWK, type JWTPayload } from 'jose';

import { basicAuthorization } from './crypto.js';

export const DISCOVERY_PATH = '/.well-known/openid-configuration';
export const AUTHORIZE_PATH = '/api/v1/auth/oauth/authorize';
export const TOKEN_PATH = '/api/v1/auth/oauth/token';
export const JWKS_PATH = '/.well-known/jwks.json';
export const OIDC_TIMEOUT_MS = 8_000;

export interface OidcEndpoints {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
}

export interface VerifiedIdToken {
  readonly payload: JWTPayload;
}

export class OidcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OidcError';
  }
}

const isLoopback = (url: URL): boolean =>
  url.hostname === 'localhost' ||
  url.hostname === '127.0.0.1' ||
  url.hostname === '[::1]' ||
  url.hostname === '::1';

const assertSecure = (url: URL, what: string): void => {
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && isLoopback(url)) return;
  throw new OidcError('insecure_transport', `${what} must use HTTPS (loopback HTTP allowed for tests only).`);
};

const withTimeout = async <T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  what: string,
): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new OidcError('oidc_timeout', `${what} timed out after ${timeoutMs}ms.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

export interface OidcClientOptions {
  readonly issuer: string;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs?: number;
}

export interface OidcClient {
  discover(): Promise<OidcEndpoints>;
  exchangeCode(input: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly redirectUri: string;
  }): Promise<string>;
  verifyIdToken(idToken: string, input: { readonly audience: string }): Promise<VerifiedIdToken>;
}

/**
 * Pinned-endpoint OIDC client. Discovery is read once from
 * `/.well-known/openid-configuration` and refused unless the issuer and all
 * three endpoints match the policy issuer byte for byte, so a hostile or
 * compromised discovery document cannot redirect the code or the keys.
 */
export const createOidcClient = (options: OidcClientOptions): OidcClient => {
  const issuer = options.issuer.replace(/\/$/, '');
  const timeoutMs = options.timeoutMs ?? OIDC_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl;
  let endpoints: OidcEndpoints | null = null;
  let jwks: ReturnType<typeof createLocalJWKSet> | null = null;

  const fetchJwks = async (jwksUri: string): Promise<{ keys: JWK[] }> =>
    withTimeout(
      async (signal) => {
        const response = await fetchImpl(jwksUri, { redirect: 'error', signal });
        if (!response.ok) throw new OidcError('jwks_failed', `JWKS fetch failed with ${response.status}.`);
        const document = (await response.json()) as { keys?: JWK[] };
        if (!Array.isArray(document.keys) || document.keys.length === 0) {
          throw new OidcError('jwks_failed', 'JWKS document carries no key.');
        }
        return { keys: document.keys };
      },
      timeoutMs,
      'JWKS fetch',
    );

  const discover = async (): Promise<OidcEndpoints> => {
    if (endpoints) return endpoints;
    const discoveryUrl = new URL(`${issuer}${DISCOVERY_PATH}`);
    assertSecure(discoveryUrl, 'OIDC discovery');

    const document = await withTimeout(
      async (signal) => {
        const response = await fetchImpl(discoveryUrl, { redirect: 'error', signal });
        if (!response.ok) throw new OidcError('discovery_failed', `OIDC discovery failed with ${response.status}.`);
        return (await response.json()) as Record<string, unknown>;
      },
      timeoutMs,
      'OIDC discovery',
    );

    if (document['issuer'] !== issuer) {
      throw new OidcError('discovery_issuer_mismatch', 'OIDC discovery issuer does not match the policy issuer.');
    }
    const pinned: Array<[string, string]> = [
      ['authorization_endpoint', `${issuer}${AUTHORIZE_PATH}`],
      ['token_endpoint', `${issuer}${TOKEN_PATH}`],
      ['jwks_uri', `${issuer}${JWKS_PATH}`],
    ];
    for (const [name, expected] of pinned) {
      const actual = document[name];
      if (typeof actual !== 'string' || actual.replace(/\/$/, '') !== expected) {
        throw new OidcError('discovery_endpoint_mismatch', `OIDC discovery ${name} is not the pinned endpoint.`);
      }
    }

    endpoints = {
      authorizationEndpoint: `${issuer}${AUTHORIZE_PATH}`,
      issuer,
      jwksUri: `${issuer}${JWKS_PATH}`,
      tokenEndpoint: `${issuer}${TOKEN_PATH}`,
    };
    jwks = createLocalJWKSet(await fetchJwks(endpoints.jwksUri));
    return endpoints;
  };

  return {
    discover,

    async exchangeCode(input) {
      const { tokenEndpoint } = await discover();
      const body = new URLSearchParams({
        client_id: input.clientId,
        code: input.code,
        code_verifier: input.codeVerifier,
        grant_type: 'authorization_code',
        redirect_uri: input.redirectUri,
      });
      const authorization = basicAuthorization(input.clientId, input.clientSecret);

      const payload = await withTimeout(
        async (signal) => {
          const response = await fetchImpl(tokenEndpoint, {
            body: body.toString(),
            headers: {
              authorization,
              'content-type': 'application/x-www-form-urlencoded',
            },
            method: 'POST',
            redirect: 'error',
            signal,
          });
          if (!response.ok) {
            throw new OidcError('token_exchange_failed', `Token exchange failed with ${response.status}.`);
          }
          return (await response.json()) as Record<string, unknown>;
        },
        timeoutMs,
        'Token exchange',
      );

      if (typeof payload['id_token'] !== 'string') {
        throw new OidcError('token_exchange_failed', 'Token response carries no id_token.');
      }
      return payload['id_token'];
    },

    async verifyIdToken(idToken, input) {
      await discover();
      if (!jwks) throw new OidcError('discovery_failed', 'JWKS is unavailable.');
      const verified = await jwtVerify(idToken, jwks, {
        algorithms: ['EdDSA'],
        audience: input.audience,
        issuer,
      });
      return { payload: verified.payload };
    },
  };
};
