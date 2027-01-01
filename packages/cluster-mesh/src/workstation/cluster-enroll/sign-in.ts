import { isExpired, readAuth, writeAuth } from '../enrolment-client/auth-token.js';
import { buildAuthorizeRequest, pkceS256, randomState, verifyCallbackState } from '../enrolment-client/enroll-flow.js';
import {
  decodeJwtPayload, discoverAuthorizationServer, exchangeAuthorizationCode, expiryOf,
  startLoopbackReceiver, validateAccessTokenClaims,
} from '../enrolment-client/oauth-pkce.js';
import { SentropicPublishError } from '../enrolment-client/publish-errors.js';
import type { RemoteClientProfile } from '../profile/schema.js';

/** The site and its sign-in service do not agree on the workstation client. */
export class SignInAgreementError extends Error {
  readonly registration: { readonly issuer: string; readonly clientId: string; readonly resource: string };
  constructor(registration: SignInAgreementError['registration']) {
    super('sign-in-agreement');
    this.name = 'SignInAgreementError';
    this.registration = registration;
  }
}

/**
 * Ask the sign-in service for this exact authorization before a person opens it. The redirect is read, never
 * followed. The request carries no session, so its state and PKCE values stay valid for the person.
 */
async function checkAgreement(
  fetchImpl: typeof fetch, address: string, redirectUri: string, registration: SignInAgreementError['registration'],
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(address, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new SentropicPublishError('discovery', 'authorization: the request failed (network error or timeout)');
  }
  await response.body?.cancel().catch(() => undefined);
  const { status } = response;
  // A proxy that wants a sign-in, a late request or a rate limit says nothing about the agreement: try again.
  if (status >= 500 || [407, 408, 429].includes(status)) throw new SentropicPublishError('discovery', `authorization: network error (status ${status})`);
  if (status === 400) throw new SignInAgreementError(registration);
  // A service may also show its sign-in page at the authorization address itself.
  if (status === 200) return;
  const location = response.headers.get('location');
  const target = status >= 300 && status < 400 && location && URL.canParse(location, address) ? new URL(location, address) : undefined;
  if (target?.origin === new URL(registration.issuer).origin) return;
  if (target && target.origin + target.pathname === redirectUri && target.searchParams.has('error')) {
    throw new SignInAgreementError(registration);
  }
  throw new SentropicPublishError('discovery', `authorization: unexpected answer (status ${status})`);
}

export async function signIn(
  profile: RemoteClientProfile,
  configDir: string,
  fetchImpl: typeof fetch,
  showAddress: (address: string) => void,
  options: { fresh: boolean; readPhoneCallback?: (signal: AbortSignal) => Promise<string> },
) {
  const expected = { issuer: profile.issuer, clientId: profile.oauthClientId, resource: profile.audience };
  const claimsOf = (token: string) => validateAccessTokenClaims(token, expected);
  const live = (token: string) => {
    const exp = decodeJwtPayload(token)?.exp;
    return typeof exp === 'number' && exp * 1000 > Date.now() + 30_000;
  };
  const saved = options.fresh ? undefined : readAuth(profile.publicOrigin, configDir, true);
  if (saved && !isExpired(saved) && live(saved.accessToken)) {
    try {
      return { accessToken: saved.accessToken, userId: claimsOf(saved.accessToken).subject, cached: true };
    } catch {
      // A sign-in for a different OAuth registration cannot authorize this site.
    }
  }
  const meta = await discoverAuthorizationServer(profile.issuer, fetchImpl, profile.oauthClientId);
  const state = randomState();
  const receiver = await startLoopbackReceiver({
    port: 0, state, issuer: profile.issuer, requireIss: meta.issParameterSupported, timeoutMs: 180_000,
  });
  const prompt = new AbortController();
  try {
    const request = buildAuthorizeRequest({
      authorizeUrl: meta.authorizationEndpoint, clientId: profile.oauthClientId, redirectUri: receiver.redirectUri,
      scope: profile.scopes.join(' '), resource: profile.audience,
    }, pkceS256(), state);
    await checkAgreement(fetchImpl, request.url, receiver.redirectUri, expected);
    showAddress(request.url);
    const pasted = options.readPhoneCallback?.(prompt.signal).then(async value => {
      const text = value.trim();
      if (text.length > 4096 || !URL.canParse(text)) throw new Error('sign-in-callback-invalid');
      const callback = new URL(text);
      const { origin, pathname } = new URL(receiver.redirectUri);
      if (callback.origin !== origin || callback.pathname !== pathname ||
          callback.username || callback.password || callback.hash ||
          !verifyCallbackState(state, callback.searchParams.get('state') ?? '')) {
        throw new Error('sign-in-callback-invalid');
      }
      // Use the same receiver and issuer checks as a local browser callback.
      await fetchImpl(callback, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
      return await receiver.code;
    });
    const code = await (pasted ? Promise.race([receiver.code, pasted]) : receiver.code);
    prompt.abort();
    const tokens = await exchangeAuthorizationCode(fetchImpl, meta, {
      ...expected, code, redirectUri: receiver.redirectUri, verifier: request.verifier,
    });
    const userId = claimsOf(tokens.accessToken).subject;
    if (!live(tokens.accessToken)) throw new Error('sign-in-expired');
    const expires = expiryOf(tokens, Date.now());
    writeAuth({
      server: profile.publicOrigin, issuer: profile.issuer, subject: userId, accessToken: tokens.accessToken,
      ...(expires === undefined ? {} : { expiresAt: new Date(expires).toISOString() }),
    }, configDir);
    return { accessToken: tokens.accessToken, userId, cached: false };
  } finally {
    prompt.abort();
    await receiver.close();
  }
}
