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
