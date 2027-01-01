import type { Context } from 'hono';

import type { AuthHonoPorts } from '../ports.js';
import type { OauthClientRecord } from './state-store-types.js';
import type { OAuthContinuationCodec, OAuthContinuationState } from './state-codec.js';
import { appendParams, oauthJsonError, redirectWithOAuthError } from './http-utils.js';
import { issueAuthorizedCode } from './issue-authorized-code.js';
import { isClientPolicyCurrent } from './client-policy.js';
import { validateRedirectUri } from './redirect-utils.js';
import { resolveOAuthAcr, resolveOAuthAmr, resolveOAuthSession } from './session-resolver.js';
import { findAuthorizationClient, validateAssistantAuthorization, withAssistantUi } from './assistant-authorization.js';
import { isDynamicAssistant, type OAuthAssistants } from './assistant-policy.js';
import { hasOfflineCoverage, isRefreshEligibleClient } from './offline-policy.js';

export interface OAuthAuthorizeHandlerOptions {
  authorizationCodeTtlSeconds?: number;
  assistants?: OAuthAssistants;
  assistantUiBaseUrl?: string;
  consentUrl: string;
  issuer: string;
  loginUrl: string;
  ports: AuthHonoPorts;
  /**
   * BR-39r L4: register URL for the invitation → device-enrollment deep link. When a
   * `sentropic_invite_token` is present and there is no live session, authorize routes here
   * (carrying `login_hint` + `sentropic_invite_token` as PLAIN params) instead of `loginUrl`.
   * Falls back to `loginUrl` when not provided.
   */
  registerUrl?: string;
  /**
   * Life of a request that waits for a person who is not signed in. The consent step and a forced
   * new sign-in use `stateTtlSeconds`, which is also the default here.
   */
  signInTtlSeconds?: number;
  stateCodec: OAuthContinuationCodec;
  stateTtlSeconds?: number;
}

export interface ValidatedAuthorizeRequest {
  client: OauthClientRecord;
  codeChallenge: string;
  dpopJkt: string | null;
  nonce: string | null;
  redirectUri: string;
  resource: string | null;
  scope: string;
  state: string | null;
}

export const createOAuthAuthorizeHandler =
  (routerOptions: OAuthAuthorizeHandlerOptions) =>
  async (c: Context): Promise<Response> => {
    let options = routerOptions;
    const continuation = c.req.query('continue');
    if (continuation) {
      return resumeLoginContinuation(c, options, continuation);
    }

    const validation = await validateAuthorizeRequest(c, options);
    if (validation instanceof Response) return validation;

    // OIDC parses `prompt` as a space-delimited set of values (not an exact string). `none`
    // is exclusive and takes precedence. `login` OR `select_account` force re-authentication.
    const prompts = new Set((c.req.query('prompt') ?? '').split(/\s+/).filter(Boolean));
    const assistant = isDynamicAssistant(validation.client.clientId);
    if (assistant) {
      options = withAssistantUi(options);
      if (prompts.has('none')) {
        return oauthJsonError(c, 400, 'consent_required', 'This assistant requires approval.');
      }
    }
    const session = await resolveOAuthSession(c.req.raw, options.ports);

    // BR-39r L4 (OIDC Evolution 2): `login_hint` (standard) + namespaced `sentropic_invite_token`.
    // authorize ROUTES ONLY on token PRESENCE — it NEVER checks invite validity (validity is
    // checked + the token is consumed at registration; an emailed invite link is routinely
    // prefetched by scanners/AV, so consuming here would burn the real user's invite). C3: the
    // redirect SHAPE must not reveal invite validity or account existence.
    const loginHint = c.req.query('login_hint') || null;
    const inviteToken = c.req.query('sentropic_invite_token') || null;

    // Force re-auth when `prompt=login`/`select_account`, OR when `login_hint` is present and the
    // live session resolves to a DIFFERENT email (never silently authorize the wrong account).
    // Normalize BOTH sides for the comparison (the session email is not guaranteed lowercase); a
    // null session email is treated as a mismatch so a hinted RP flow cannot silently continue on
    // a session that cannot match the hint.
    let forceReauth = prompts.has('login') || prompts.has('select_account');
    if (session && loginHint) {
      const sessEmail = session.user.email?.trim().toLowerCase() ?? null;
      if (sessEmail !== loginHint.trim().toLowerCase()) {
        forceReauth = true;
      }
    }

    // B3: per-client minimum ACR. A live session below the required level is
    // treated like `prompt=login`: redirect to login for a forced re-auth. If
    // the resumed session is still insufficient (magic-link/federation bearer),
    // the resume path refuses with `access_denied`.
    if (session && !meetsRequiredAcr(resolveOAuthAcr(session.sessionRecord), validation.client.requiredAcr)) {
      forceReauth = true;
    }

    // C1: per-client subject allowlist, enforced before consent. A live session
    // for a non-listed subject is refused immediately (`access_denied`) — UNLESS
    // a forced re-auth is already in effect (`prompt=login`/`select_account`,
    // `login_hint` mismatch, insufficient ACR): then the flow proceeds to login
    // so a different (allowlisted) account can authenticate. The resume path
    // refuses with `access_denied` if the post-login subject is still listed out.
    if (session && !forceReauth && !isSubjectAllowed(session.user.id, validation.client.allowedUserIds)) {
      if (assistant) return oauthJsonError(c, 403, 'access_denied', 'The current session does not satisfy the client policy.');
      return redirectWithOAuthError(validation.redirectUri, 'access_denied', validation.state, c.req.url, options.issuer);
    }

    if (!session || forceReauth) {
      if (prompts.has('none')) {
        // `prompt=none` cannot be satisfied without re-auth: surface the precise OIDC error.
        const errorCode = prompts.has('select_account') ? 'account_selection_required' : 'login_required';
        return redirectWithOAuthError(validation.redirectUri, errorCode, validation.state, c.req.url, options.issuer);
      }

      // Seal the force-reauth intent + the CURRENT session id (if any). HMAC-signed → tamper-proof.
      // Do NOT proactively revoke: the user may abandon the flow and keep their session.
      const continuation = await sealContinuation(c, options, validation, undefined, {
        forceReauth,
        forceReauthSessionId: session?.sessionRecord.id,
      });

      // Invite present + no live session ⇒ route to the register (device-enrollment) surface,
      // carrying the OAuth request in the sealed `continue` and `login_hint` + the invite token
      // as PLAIN params (the token IS the single-use bearer secret; registration's atomic consume
      // binds token↔email). A live session that must re-auth still goes to login (not register).
      if (inviteToken && !session && options.registerUrl) {
        const registerParams: Record<string, string> = { continue: continuation, sentropic_invite_token: inviteToken };
        if (loginHint) registerParams.login_hint = loginHint;
        return c.redirect(appendParams(options.registerUrl, registerParams, c.req.url), 302);
      }

      // login_hint (with or without invite when no registerUrl is wired) ⇒ pre-fill login.
      const loginParams: Record<string, string> = { continue: continuation };
      if (loginHint) loginParams.login_hint = loginHint;
      return c.redirect(appendParams(options.loginUrl, loginParams, c.req.url), 302);
    }

    const consentState: Pick<OAuthContinuationState, 'acr' | 'amr' | 'authTime' | 'userId' | 'sessionId'> = {
      sessionId: session.sessionRecord.id,
      acr: resolveOAuthAcr(session.sessionRecord),
      amr: resolveOAuthAmr(session.sessionRecord),
      authTime: session.sessionRecord.createdAt.toISOString(),
      userId: session.user.id,
    };

    // Consent persistence (optional): skip the consent screen and issue the code directly
    // when a stored grant for the exact (user, client[, tenant]) covers every requested scope.
    // `prompt=consent` ALWAYS forces the screen; coverage is a strict set-superset check,
    // so any requested scope absent from the grant re-shows consent (scope-escalation guard).
    const authorizeTenantId = await deriveAuthorizeTenantId(
      options.ports,
      validation.client.tenantId,
      session.user.id,
      c.req.query('tenant') ?? null
    );
    const skipConsent =
      !assistant && !prompts.has('consent') &&
      (await hasCoveringGrant(
        options.ports,
        session.user.id,
        validation.client.clientId,
        validation.scope,
        authorizeTenantId, options.issuer, validation.resource
      ));

    if (prompts.has('none')) {
      if (!skipConsent) {
        return redirectWithOAuthError(validation.redirectUri, 'consent_required', validation.state, c.req.url, options.issuer);
      }
    } else if (!skipConsent) {
      const limited = assistant ? options.assistants?.limitAgreement(c, session.user.id) : null;
      if (limited) return limited;
      const sealedState = await sealContinuation(c, options, validation, consentState);
      return c.redirect(appendParams(options.consentUrl, { state: sealedState }, c.req.url), 302);
    }

    const sealedState = await sealContinuation(c, options, validation, consentState);
    const payload = await options.stateCodec.unseal(sealedState);
    if (!payload) {
      return oauthJsonError(c, 400, 'invalid_request', 'OAuth continuation is invalid.');
    }
    return issueAuthorizedCode(c, options, payload);
  };

/**
 * ARCH-11 G1c (spec §4.2.5): derive the org the authorize request is scoped to. This is the SAME
 * derivation `sealContinuation` seals into the auth code — extracted so the consent skip-check keys
 * on the same tenant. Legacy (no tenancy spine) ⇒ the client's tenant, byte-identical to pre-G1c:
 *  - no `tenant` port          → `clientTenantId` (legacy).
 *  - no session user           → null (no tenant claim).
 *  - `requestedTenant` present → honored ONLY if an approved membership, else null.
 *  - exactly one approved org  → that org.
 *  - 0 or >1 without selection  → null (a multi-tenant selection screen is deferred; RP re-requests).
 *
 * `requestedTenant` is passed IN rather than read from the request: on the post-login resume the
 * URL carries `continue` alone, so the caller sources it from the sealed continuation instead of
 * the query string. Taking it as a parameter keeps both call paths on one derivation.
 */
const deriveAuthorizeTenantId = async (
  ports: AuthHonoPorts,
  clientTenantId: string | null,
  userId: string | undefined,
  requestedTenant: string | null
): Promise<string | null> => {
  if (!ports.tenant) return clientTenantId;
  if (!userId) return null;
  const approved = await ports.tenant.listApprovedTenantIds(userId);
  if (requestedTenant) return approved.includes(requestedTenant) ? requestedTenant : null;
  if (approved.length === 1) return approved[0];
  return null;
};

/**
 * True iff `consentStore` is wired AND a stored grant for `(userId, clientId[, tenantId])` covers
 * every requested scope (stored ⊇ requested). No store ⇒ false (legacy always-consent). The
 * superset check is the scope-escalation invariant: a single uncovered scope forces consent.
 *
 * ARCH-11 G1c: `tenantId` is the org the request is scoped to. Under strict the adapter keys the
 * lookup on the tenant leg, so an org-A grant never skips consent in org-B (the §1.5 bypass fix);
 * under alias/shadow the adapter ignores it (byte-identical).
 */
const hasCoveringGrant = async (
  ports: AuthHonoPorts,
  userId: string,
  clientId: string,
  requestedScope: string,
  tenantId: string | null,
  issuer: string,
  resource: string | null
): Promise<boolean> => {
  if (!ports.consentStore) return false;
  const grant = await ports.consentStore.getGrant(userId, clientId, tenantId ?? undefined);
  if (!grant) return false;
  const granted = new Set(grant.scopes);
  const requested = requestedScope.split(/\s+/).filter(Boolean);
  if (requested.includes('offline_access')) {
    return hasOfflineCoverage(grant, { issuer, resource, scope: requestedScope });
  }
  return requested.every((scope) => granted.has(scope));
};

const resumeLoginContinuation = async (
  c: Context,
  options: OAuthAuthorizeHandlerOptions,
  continuation: string
): Promise<Response> => {
  const payload = await options.stateCodec.unseal(continuation);
  const now = options.ports.clock.now();
  if (!payload || payload.userId || payload.codeChallengeMethod !== 'S256' || new Date(payload.expiresAt) <= now) {
    return oauthJsonError(c, 400, 'invalid_request', 'OAuth continuation is invalid or expired.');
  }

  const client = await findAuthorizationClient(options, payload.clientId);
  if (!client) return oauthJsonError(c, 400, 'invalid_request', 'Unknown OAuth client.');
  if (!isClientPolicyCurrent(client, { now })) {
    return oauthJsonError(c, 400, 'invalid_grant', 'The client is no longer authorized for this request.');
  }

  const redirectError = validateRedirectUri(client, payload.redirectUri);
  if (redirectError) return oauthJsonError(c, 400, 'invalid_request', redirectError);

  const assistant = isDynamicAssistant(client.clientId);
  if (assistant) {
    options = withAssistantUi(options);
    if (!options.assistants?.allowsGrant(client, payload.resource, payload.scope)) {
      return oauthJsonError(c, 400, 'invalid_grant', 'The requested product permissions have changed.');
    }
  }
  const scopeResult = assistant ? payload.scope :
    validateScope(payload.scope, client, payload.redirectUri, payload.state, c.req.url, options.issuer);
  if (scopeResult instanceof Response) return scopeResult;

  if (!assistant) {
    const resourceResult = validateResource(payload.resource ? [payload.resource] : [], client, payload.redirectUri,
      payload.state, c.req.url, options.issuer);
    if (resourceResult instanceof Response) return resourceResult;
  }

  const session = await resolveOAuthSession(c.req.raw, options.ports);
  // C2: close the silent-resume gap. With no session, OR when force-reauth was sealed AND the
  // resolved session is still the SAME pre-existing session (the user did not actually re-auth),
  // re-redirect to login. A genuinely fresh login mints a NEW session id ≠ the sealed old id →
  // resume proceeds to consent.
  if (!session || (payload.forceReauth && session.sessionRecord.id === payload.forceReauthSessionId)) {
    return c.redirect(appendParams(options.loginUrl, { continue: continuation }, c.req.url), 302);
  }

  // B3+C1 (resume): the post-login session must satisfy the client policy. A
  // still-insufficient level (magic-link/federation bearer after a forced
  // re-auth) or a non-allowlisted subject is refused with `access_denied`
  // rather than looping back to login.
  if (!isSubjectAllowed(session.user.id, client.allowedUserIds)) {
    if (assistant) return oauthJsonError(c, 403, 'access_denied', 'The current session does not satisfy the client policy.');
    return redirectWithOAuthError(payload.redirectUri, 'access_denied', payload.state, c.req.url, options.issuer);
  }
  if (!meetsRequiredAcr(resolveOAuthAcr(session.sessionRecord), client.requiredAcr)) {
    if (assistant) return oauthJsonError(c, 403, 'access_denied', 'The current session does not satisfy the client policy.');
    return redirectWithOAuthError(payload.redirectUri, 'access_denied', payload.state, c.req.url, options.issuer);
  }

  // ARCH-11 §4.2.4: the continuation was sealed BEFORE login, so `deriveAuthorizeTenantId` ran with
  // no `userId` and necessarily returned null (`if (!userId) return null`). Re-derive it HERE, now
  // that the session identifies the principal, and seal THAT value. Spreading `...payload` alone
  // carries the stale null into the auth code, and every token minted from this (dominant)
  // cold-start flow then carries no `tid` at all — a tenancy hole that fails quietly rather than
  // loudly. §4.2.4 requires every emitted `tid` to be the output of an explicit resolution for the
  // authenticated principal; a value inherited through a spread is not one.
  // The resume URL carries `continue` ALONE — no `?tenant=` — so the selection must come from the
  // sealed continuation, not the request. Reading the query here would silently drop a multi-org
  // user's explicit choice and fall through to "0 or >1 approved ⇒ null".
  const resumeTenantId = await deriveAuthorizeTenantId(
    options.ports,
    client.tenantId,
    session.user.id,
    payload.requestedTenant ?? null
  );

  const expiresAt = options.ports.clock.addSeconds(now, options.stateTtlSeconds ?? 10 * 60);

  // Every field whose correct value depends on the now-established session is destructured OUT of
  // `payload` here, so it cannot ride the spread with its stale pre-login value; `restFromRequest`
  // holds only request-scoped fields. Do not collapse this back into `{...payload, <named fields>}`:
  // that form is a positive enumeration with no completeness guarantee, and it is what let
  // `tenantId` be forgotten in the first place.
  //
  // HOW MUCH THE COMPILER ACTUALLY GUARANTEES — read this before trusting it. `tenantId`,
  // `createdAt`, `expiresAt` and `scope` are REQUIRED members, so once excluded from the spread,
  // omitting them from the rebuild below is a type error. `acr`, `authTime` and `userId` are
  // OPTIONAL: omitting those compiles fine and silently yields `undefined`. And a BRAND-NEW
  // session-dependent field added to OAuthContinuationState gets no check at all — absent from
  // this exclusion list it simply rides `restFromRequest` with its stale value, structurally
  // satisfying the interface. So: review this list BY HAND whenever a session-dependent field is
  // added to the state type. The compiler backstops four fields; it will not remind you.
  const {
    acr: _preLoginAcr,
    amr: _preLoginAmr,
    authTime: _preLoginAuthTime,
    createdAt: _preLoginCreatedAt,
    expiresAt: _preLoginExpiresAt,
    scope: _preValidationScope,
    tenantId: _preLoginTenantId,
    userId: _preLoginUserId,
    sessionId: _preLoginSessionId,
    ...restFromRequest
  } = payload;

  const sealedState = await options.stateCodec.seal({
    ...restFromRequest,
    acr: resolveOAuthAcr(session.sessionRecord),
    amr: resolveOAuthAmr(session.sessionRecord),
    authTime: session.sessionRecord.createdAt.toISOString(),
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    scope: scopeResult,
    tenantId: resumeTenantId,
    userId: session.user.id,
    sessionId: session.sessionRecord.id,
  });

  // `prompt=login` forces re-AUTHENTICATION but must NOT force re-CONSENT (OIDC): a stored grant
  // covering the requested scopes still applies. Mirror the main-flow skipConsent check here so the
  // re-auth resume issues the code directly instead of re-showing consent on every login. Note:
  // `prompt=consent` never sets forceReauth, so it never reaches this resume path — no consent
  // override is bypassed, and scope-escalation stays guarded by hasCoveringGrant's superset check.
  // `resumeTenantId` is the SAME value sealed above, so the grant this check READS and the grant
  // the consent handler later WRITES are keyed on one tenant. When they diverged, the write passed
  // `undefined` and Postgres applied the `oauth_consents` column default.
  if (!assistant && await hasCoveringGrant(options.ports, session.user.id, client.clientId, scopeResult, resumeTenantId,
    options.issuer, payload.resource ?? null)) {
    const codePayload = await options.stateCodec.unseal(sealedState);
    if (codePayload) return issueAuthorizedCode(c, options, codePayload);
  }

  const limited = assistant ? options.assistants?.limitAgreement(c, session.user.id) : null;
  if (limited) return limited;
  return c.redirect(appendParams(options.consentUrl, { state: sealedState }, c.req.url), 302);
};

const validateAuthorizeRequest = async (
  c: Context,
  options: OAuthAuthorizeHandlerOptions
): Promise<ValidatedAuthorizeRequest | Response> => {
  const { ports, issuer } = options;
  const clientId = c.req.query('client_id');
  const client = clientId ? await findAuthorizationClient(options, clientId) : null;
  if (!client) {
    return oauthJsonError(c, 400, 'invalid_request', 'Unknown OAuth client.');
  }

  const redirectUri = c.req.query('redirect_uri') ?? '';
  const redirectError = validateRedirectUri(client, redirectUri);
  if (redirectError) {
    return oauthJsonError(c, 400, 'invalid_request', redirectError);
  }

  if (isDynamicAssistant(client.clientId)) return validateAssistantAuthorization(c, options, client, redirectUri);

  const state = c.req.query('state') ?? null;
  if (!isClientPolicyCurrent(client, { now: ports.clock.now() })) {
    return redirectWithOAuthError(redirectUri, 'invalid_grant', state, c.req.url, issuer);
  }
  if (c.req.query('response_type') !== 'code') {
    return redirectWithOAuthError(redirectUri, 'unsupported_response_type', state, c.req.url, issuer);
  }

  const codeChallenge = c.req.query('code_challenge') ?? '';
  if (!codeChallenge || c.req.query('code_challenge_method') !== 'S256') {
    return redirectWithOAuthError(redirectUri, 'invalid_request', state, c.req.url, issuer);
  }

  const scopeResult = validateScope(c.req.query('scope') ?? '', client, redirectUri, state, c.req.url, issuer);
  if (scopeResult instanceof Response) return scopeResult;

  const resourceResult = validateResource(c.req.queries('resource'), client, redirectUri, state, c.req.url, issuer);
  if (resourceResult instanceof Response) return resourceResult;

  return {
    client,
    codeChallenge,
    dpopJkt: c.req.query('dpop_jkt') ?? null,
    nonce: c.req.query('nonce') ?? null,
    redirectUri,
    resource: resourceResult,
    scope: scopeResult,
    state,
  };
};

const validateScope = (
  scope: string,
  client: OauthClientRecord,
  redirectUri: string,
  state: string | null,
  baseUrl: string,
  issuer: string
): string | Response => {
  // RFC 6749 §3.3: `offline_access` is ignored for a client that may not renew, and the token answer
  // states the scope actually granted. Every other scope outside the allowlist stays refused.
  const requestedScopes = scope.split(/\s+/).filter(Boolean)
    .filter((requestedScope) => requestedScope !== 'offline_access' || isRefreshEligibleClient(client));
  if (requestedScopes.some((requestedScope) => !client.allowedScopes.includes(requestedScope))) {
    return redirectWithOAuthError(redirectUri, 'invalid_scope', state, baseUrl, issuer);
  }
  return requestedScopes.join(' ');
};

/**
 * B3: minimum-ACR check. No policy (null/undefined/empty) allows any session
 * (zero change for existing clients). `passkey-fresh` requires exactly that
 * level; `bearer` allows any session. Unknown required values fail closed.
 */
export const meetsRequiredAcr = (sessionAcr: string, requiredAcr?: string | null): boolean => {
  if (!requiredAcr) return true;
  if (requiredAcr === 'urn:sentropic:loa:passkey-fresh') return sessionAcr === requiredAcr;
  if (requiredAcr === 'urn:sentropic:loa:bearer') return true;
  return false;
};

/**
 * C1: subject-allowlist check. An empty/absent list allows every subject (zero
 * change for existing clients); otherwise the session user id must be listed.
 */
export const isSubjectAllowed = (userId: string, allowedUserIds?: string[] | null): boolean => {
  if (!allowedUserIds || allowedUserIds.length === 0) return true;
  return allowedUserIds.includes(userId);
};

/**
 * RFC 8707 resource indicator validation on the `authorization_code` flow (BR-39l Lot 2).
 * - C1 single-aud: more than one `resource` value ⇒ `invalid_target` (no multi-audience tokens).
 * - C2 default-deny allowlist: a requested `resource` must be in `client.resourceIndicators`,
 *   else `invalid_target`. No `resource` ⇒ `null` (default-aud = userinfo, byte-identical to 0.5.0).
 * The validated value is sealed into the continuation and becomes the access-token `aud`.
 */
const validateResource = (
  resources: string[] | undefined,
  client: OauthClientRecord,
  redirectUri: string,
  state: string | null,
  baseUrl: string,
  issuer: string
): string | null | Response => {
  const requested = (resources ?? []).filter((value) => value.length > 0);
  if (requested.length === 0) return null;
  if (requested.length > 1) {
    return redirectWithOAuthError(redirectUri, 'invalid_target', state, baseUrl, issuer);
  }

  const value = requested[0];
  const allowlist = client.resourceIndicators ?? [];
  if (!allowlist.includes(value)) {
    return redirectWithOAuthError(redirectUri, 'invalid_target', state, baseUrl, issuer);
  }
  return value;
};

const sealContinuation = async (
  c: Context,
  options: OAuthAuthorizeHandlerOptions,
  request: ValidatedAuthorizeRequest,
  session?: Pick<OAuthContinuationState, 'acr' | 'amr' | 'authTime' | 'userId' | 'sessionId'>,
  forceReauth?: Pick<OAuthContinuationState, 'forceReauth' | 'forceReauthSessionId'>
): Promise<string> => {
  const now = options.ports.clock.now();
  const stateTtlSeconds = options.stateTtlSeconds ?? 10 * 60;
  const waitsForSignIn = !session && !forceReauth?.forceReauth;
  const expiresAt = options.ports.clock.addSeconds(
    now,
    waitsForSignIn ? options.signInTtlSeconds ?? stateTtlSeconds : stateTtlSeconds
  );

  // BR-39e: derive the tenant bound to this auth code from the user's VALIDATED membership,
  // never from the raw client/param. Legacy behavior (client tenant) when no tenancy spine is
  // wired. An explicit `?tenant=` selection is honored ONLY if it is an approved membership.
  // ARCH-11 G1c: same derivation as the consent skip-check (`deriveAuthorizeTenantId`).
  const requestedTenant = c.req.query('tenant') ?? null;
  const tenantId = await deriveAuthorizeTenantId(
    options.ports,
    request.client.tenantId,
    session?.userId,
    requestedTenant
  );

  return options.stateCodec.seal({
    acr: session?.acr,
    amr: session?.amr,
    authTime: session?.authTime,
    clientId: request.client.clientId,
    codeChallenge: request.codeChallenge,
    codeChallengeMethod: 'S256',
    createdAt: now.toISOString(),
    dpopJkt: request.dpopJkt,
    expiresAt: expiresAt.toISOString(),
    forceReauth: forceReauth?.forceReauth,
    forceReauthSessionId: forceReauth?.forceReauthSessionId,
    nonce: request.nonce,
    redirectUri: request.redirectUri,
    requestedTenant,
    resource: request.resource,
    scope: request.scope,
    ...(isDynamicAssistant(request.client.clientId) ? { sessionId: session?.sessionId } : {}),
    state: request.state,
    tenantId,
    userId: session?.userId,
  });
};
