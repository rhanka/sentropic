import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseBareHttpsUrl } from '../profile/schema.js';

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
  readonly state: string;
}

export interface OAuthDiscoveryMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
}

export interface OAuthTokenResponse {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly idToken?: string;
  readonly expiresInSec: number;
  readonly scope?: string;
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const state = randomBytes(16).toString('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256', state };
}

export function verifyPkceCallbackState(expectedState: string, receivedState: string): boolean {
  if (!expectedState || !receivedState) return false;
  const a = Buffer.from(expectedState, 'utf8');
  const b = Buffer.from(receivedState, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function discoverOAuthMetadata(
  issuer: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<OAuthDiscoveryMetadata> {
  const base = parseBareHttpsUrl(issuer);
  if (!base) throw new Error('oauth-issuer-invalid');
  const discoveryUrl = new URL('.well-known/openid-configuration', base.href.endsWith('/') ? base.href : `${base.href}/`);
  const res = await fetchImpl(discoveryUrl.href, { method: 'GET', redirect: 'error' });
  if (!res.ok) throw new Error(`oauth-discovery-http-${res.status}`);
  const data = (await res.json()) as Record<string, unknown>;
  if (
    data.issuer !== issuer &&
    `${String(data.issuer ?? '')}/` !== `${issuer}/`
  ) {
    throw new Error('oauth-discovery-issuer-mismatch');
  }
  const authEndpoint = parseBareHttpsUrl(data.authorization_endpoint);
  const tokenEndpoint = parseBareHttpsUrl(data.token_endpoint);
  if (!authEndpoint || !tokenEndpoint) throw new Error('oauth-discovery-endpoint-invalid');
  return {
    issuer: String(data.issuer),
    authorization_endpoint: authEndpoint.href,
    token_endpoint: tokenEndpoint.href,
  };
}

export function buildAuthorizationUrl(opts: {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly pkce: PkcePair;
  readonly audience?: string;
}): string {
  const url = new URL(opts.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', opts.clientId);
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('scope', opts.scopes.join(' '));
  url.searchParams.set('state', opts.pkce.state);
  url.searchParams.set('code_challenge', opts.pkce.codeChallenge);
  url.searchParams.set('code_challenge_method', opts.pkce.codeChallengeMethod);
  if (opts.audience) url.searchParams.set('audience', opts.audience);
  return url.toString();
}

export async function exchangePkceToken(opts: {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    code: opts.code,
    code_verifier: opts.codeVerifier,
  });
  const res = await (opts.fetchImpl ?? globalThis.fetch)(opts.tokenEndpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`oauth-token-http-${res.status}`);
  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.access_token !== 'string' || data.access_token.length === 0) {
    throw new Error('oauth-token-missing-access-token');
  }
  const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) ? data.expires_in : 300;
  return {
    accessToken: data.access_token,
    ...(typeof data.refresh_token === 'string' ? { refreshToken: data.refresh_token } : {}),
    ...(typeof data.id_token === 'string' ? { idToken: data.id_token } : {}),
    expiresInSec: Math.max(0, Math.floor(expiresIn)),
    ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
  };
}
