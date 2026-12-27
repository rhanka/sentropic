import { Hono } from 'hono';

import {
  DuplicateCookieError,
  deriveSiteSessionId,
  pkceChallenge,
  randomToken,
  readSingleCookie,
  sealCookie,
  timingSafeEqualStrings,
  tryOpenCookie,
  type SealedCookieType,
} from './crypto.js';
import { sanitizeReturnTo, verifyExactOrigin } from './origin-guard.js';
import { createOidcClient, type OidcClient } from './oidc-client.js';
import { withStoreDeadline } from './store-deadline.js';
import type {
  BeginStepUpInput,
  ConsumedStepUpJtiRecord,
  PendingAuthorization,
  PendingStepUpAuthorization,
  PublicSiteLoginPolicy,
  ResolvedSiteLoginPolicy,
  SiteLoginHandle,
  SiteLoginPolicy,
  SiteLoginSession,
  StepUpAuthorization,
  StepUpBinding,
  StepUpProof,
  StepUpPurpose,
} from './types.js';

/**
 * The one exact ACR wire value accepted at login and at step-up, compared by
 * strict string equality against `policy.requiredAcr` (its default). The bare
 * word `passkey-fresh` is a prose nickname and is never a wire value.
 */
export const PASSKEY_FRESH_ACR = 'urn:sentropic:loa:passkey-fresh' as const;
const DEFAULT_AMR = ['hwk', 'user', 'mfa'] as const;
const MAX_AUTH_AGE_SECONDS = 600;
const MIN_AUTH_AGE_SECONDS = 60;
const MAX_STEP_UP_PROOF_AGE_SECONDS = 600;
const MIN_STEP_UP_PROOF_AGE_SECONDS = 60;
const MAX_TARGET_ID_LENGTH = 512;
const STEP_UP_PURPOSES: readonly StepUpPurpose[] = ['operate-acquire', 'enrol-approve', 'enrol-deny', 'anomaly-step-up'];

const jsonResponse = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    headers: { 'cache-control': 'no-store', 'content-type': 'application/json', ...headers },
    status,
  });

const errorResponse = (code: string, status: number, headers: Record<string, string> = {}): Response =>
  jsonResponse({ code }, status, headers);

class SessionRevocationStoreError extends Error {}

const sessionReadError = (error: unknown, headers?: Record<string, string>): Response => {
  if (error instanceof DuplicateCookieError) return errorResponse('duplicate_cookie', 400, headers);
  if (error instanceof SessionRevocationStoreError) return errorResponse('session_revocation_unavailable', 503, headers);
  throw error;
};

const cookieDeletion = (name: string): string =>
  `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

const cookieIssue = (name: string, value: string, maxAgeSeconds: number): string =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;

/** A binding authorizes exactly one `(siteSessionId, kind, value)` triple. */
const isValidBinding = (binding: StepUpBinding | undefined): binding is StepUpBinding =>
  Boolean(binding) &&
  (binding?.kind === 'connection' || binding?.kind === 'pop-jkt') &&
  typeof binding.value === 'string' &&
  binding.value.trim().length > 0;

const bindingKey = (siteSessionId: string, binding: StepUpBinding): string =>
  JSON.stringify([siteSessionId, binding.kind, binding.value]);

/**
 * Reads the `POST /auth/step-up` payload from either an `application/json`
 * body (UI `fetch`) or an `application/x-www-form-urlencoded` body (the popup
 * `<form method="POST">`, which WHATWG `fetch()` cannot replace because a
 * cross-origin `303` to the IdP yields an opaque redirect).
 */
const readStepUpBody = async (request: Request): Promise<Record<string, unknown>> => {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(await request.text());
    const body: Record<string, unknown> = {};
    params.forEach((value, key) => {
      body[key] = value;
    });
    return body;
  }
  return (await request.json()) as Record<string, unknown>;
};

/**
 * Validates one optional numeric policy field, failing closed on anything
 * ambiguous (NaN, non-finite, out of bounds) instead of clamping silently.
 */
const numericField = (name: string, value: number | undefined, fallback: number, min: number, max: number): number => {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`site-login: ${name} must be a finite number within [${min}, ${max}].`);
  }
  return value;
};

/** Validates the policy once, failing closed on anything ambiguous. */
export const resolvePolicy = (policy: SiteLoginPolicy): ResolvedSiteLoginPolicy => {
  if (policy.sessionKey.length !== 32) {
    throw new Error('site-login: sessionKey must be exactly 32 bytes (AES-256-GCM).');
  }
  if (policy.previousSessionKey && policy.previousSessionKey.length !== 32) {
    throw new Error('site-login: previousSessionKey must be exactly 32 bytes (AES-256-GCM).');
  }
  if (!policy.cookieName.startsWith('__Host-')) {
    throw new Error('site-login: cookieName must use the __Host- prefix.');
  }
  const publicOrigin = policy.publicOrigin.replace(/\/$/, '');
  if (new URL(publicOrigin).origin !== publicOrigin) {
    throw new Error('site-login: publicOrigin must be a bare origin (https://<host>).');
  }
  if (policy.redirectUri !== `${publicOrigin}/auth/callback`) {
    throw new Error(`site-login: redirectUri must be ${publicOrigin}/auth/callback.`);
  }

  const requireAllowlist = policy.requireAllowlist ?? true;
  const allowedUserIds = policy.allowedUserIds ?? [];
  if (requireAllowlist && allowedUserIds.length === 0) {
    throw new Error('site-login: allowedUserIds must be a non-empty list when requireAllowlist is enabled.');
  }
  if (policy.requiredAmr !== undefined && policy.requiredAmr.length === 0) {
    throw new Error('site-login: requiredAmr must be a non-empty list (an empty list would disable the amr gate).');
  }

  return {
    ...policy,
    allowedStepUpReturnPaths: policy.allowedStepUpReturnPaths ?? [],
    allowedUserIds,
    clockSkewSeconds: numericField('clockSkewSeconds', policy.clockSkewSeconds, 5, 0, 600),
    fetchImpl: policy.fetchImpl ?? fetch,
    maxAuthAgeSeconds: numericField('maxAuthAgeSeconds', policy.maxAuthAgeSeconds, MAX_AUTH_AGE_SECONDS, MIN_AUTH_AGE_SECONDS, MAX_AUTH_AGE_SECONDS),
    maxStepUpProofAgeSeconds: numericField(
      'maxStepUpProofAgeSeconds',
      policy.maxStepUpProofAgeSeconds,
      300,
      MIN_STEP_UP_PROOF_AGE_SECONDS,
      MAX_STEP_UP_PROOF_AGE_SECONDS,
    ),
    now: policy.now ?? Date.now,
    preauthCookieName: policy.preauthCookieName ?? (`${policy.cookieName}_preauth` as const),
    preauthTtlSeconds: numericField('preauthTtlSeconds', policy.preauthTtlSeconds, 600, 1, 3_600),
    publicOrigin,
    requireAllowlist,
    requiredAcr: policy.requiredAcr ?? PASSKEY_FRESH_ACR,
    requiredAmr: policy.requiredAmr ?? [...DEFAULT_AMR],
    sessionTtlSeconds: numericField('sessionTtlSeconds', policy.sessionTtlSeconds, 28_800, 60, 604_800),
    stepUpInitiation: policy.stepUpInitiation ?? 'route',
  };
};

type IdTokenPayload = Record<string, unknown>;

interface LocalRevocation {
  expiresAt: number;
  notification?: Promise<boolean>;
}

export const createSiteLogin = (input: SiteLoginPolicy): SiteLoginHandle => {
  const policy = resolvePolicy(input);
  const oidc: OidcClient = createOidcClient({ fetchImpl: policy.fetchImpl, issuer: policy.issuer });
  const router = new Hono();
  /** Prefix every route is registered under; `mount` may request another one. */
  const base = '/auth';
  /**
   * Live (unconsumed) proofs, keyed by proof `jti`: more than one proof per
   * site session can be minted and consumed over the session life. A consumed
   * or expired proof is pruned from this map.
   */
  const proofStore = new Map<string, StepUpProof>();
  /**
   * Consumed-proof records keyed by `jti` (single-use per proof, not per
   * session). Retained after consumption so a replay can be told apart from
   * "no proof at all": replay on the same binding is `step-up-already-consumed`,
   * any other binding is `step-up-required` (a stolen cookie gets nothing).
   * Records are TTL-pruned once past `maxStepUpProofAge` + skew — see
   * `pruneConsumedRecords`.
   */
  const consumedRecordOf = new Map<string, ConsumedStepUpJtiRecord>();
  /** Live per-binding authorizations; never a session-wide flag. */
  const authorizations = new Map<string, StepUpAuthorization>();
  /** Immutable 8 h cap carried over from login, used to clamp authorizations. */
  const sessionExpiryOf = new Map<string, number>();
  const revocations = policy.sessionRevocationStore;
  const localRevocations = new Map<string, LocalRevocation>();
  const isLocallyRevoked = (id: string): boolean => (localRevocations.get(id)?.expiresAt ?? -Infinity) > policy.now();
  const isDurablyRevoked = (id: string): Promise<boolean> =>
    revocations ? withStoreDeadline(() => revocations.isRevoked(id)) : Promise.resolve(false);
  const isSessionRevoked = async (id: string): Promise<boolean> =>
    isLocallyRevoked(id) || await isDurablyRevoked(id);

  const getLiveAuthorization = (key: string): StepUpAuthorization | undefined => {
    const authorization = authorizations.get(key);
    if (!authorization) return undefined;
    if (authorization.expiresAt > policy.now()) return authorization;
    authorizations.delete(key);
    return undefined;
  };

  const nowSeconds = (): number => Math.floor(policy.now() / 1000);
  const openSealed = <T>(value: string | null, typ: SealedCookieType): Promise<T | null> =>
    tryOpenCookie<T>(value, { key: policy.sessionKey, previousKey: policy.previousSessionKey, typ });

  const stepUpCookieName = `${policy.cookieName}_stepup` as const;

  /**
   * Removes the live per-binding authorizations of one session: only the given
   * `binding` when provided, every binding of the session otherwise. Consumed
   * proofs stay single-use — revocation never resurrects a proof.
   */
  const revokeAuthorizations = (siteSessionId: string, binding?: StepUpBinding): void => {
    for (const key of [...authorizations.keys()]) {
      const [session, kind, value] = JSON.parse(key) as readonly [string, string, string];
      if (session !== siteSessionId) continue;
      if (binding !== undefined && (kind !== binding.kind || value !== binding.value)) continue;
      authorizations.delete(key);
    }
  };

  const proofsOfSession = (siteSessionId: string): StepUpProof[] =>
    [...proofStore.values()].filter((proof) => proof.siteSessionId === siteSessionId);

  /**
   * TTL-prunes consumed records: one lives at most
   * `maxStepUpProofAgeSeconds + clockSkewSeconds` past its consumption. Past
   * that the recorded proof could never have been valid again, so the replay
   * distinction is moot and the record is dropped.
   */
  const pruneConsumedRecords = (): void => {
    const ttlMs = (policy.maxStepUpProofAgeSeconds + policy.clockSkewSeconds) * 1000;
    const now = policy.now();
    for (const [jti, record] of consumedRecordOf) {
      if (now - record.consumedAtMs > ttlMs) consumedRecordOf.delete(jti);
    }
  };

  const consumedOfSession = (siteSessionId: string): ConsumedStepUpJtiRecord[] => {
    pruneConsumedRecords();
    return [...consumedRecordOf.values()].filter((record) => record.siteSessionId === siteSessionId);
  };

  /** Drops every step-up artifact of one site session (proofs and authorizations). */
  const clearStepUpState = (siteSessionId: string): void => {
    for (const proof of proofsOfSession(siteSessionId)) proofStore.delete(proof.jti);
    for (const [jti, record] of consumedRecordOf) {
      if (record.siteSessionId === siteSessionId) consumedRecordOf.delete(jti);
    }
    sessionExpiryOf.delete(siteSessionId);
    revokeAuthorizations(siteSessionId);
  };

  /**
   * Reads the session cookie, type-bound to `session` (AAD) and fail-closed on
   * shape: a sealed payload that is not a well-formed session — including a
   * pending-ceremony cookie replayed in the session slot — resolves `null`.
   */
  const openSessionCookie = async (request: Request): Promise<SiteLoginSession | null> => {
    const session = await openSealed<SiteLoginSession>(readSingleCookie(request, policy.cookieName), 'session');
    if (
      !session ||
      typeof session.siteSessionId !== 'string' ||
      typeof session.userId !== 'string' ||
      !Number.isFinite(session.expiresAt) ||
      !(session.expiresAt > policy.now())
    ) {
      return null;
    }
    return session;
  };

  const isSessionLiveLocally = (session: SiteLoginSession): boolean =>
    session.expiresAt > policy.now() && !isLocallyRevoked(session.siteSessionId);

  const readSessionOrThrow = async (request: Request): Promise<SiteLoginSession | null> => {
    const session = await openSessionCookie(request);
    if (!session) return null;
    try {
      if (await isSessionRevoked(session.siteSessionId)) return null;
    } catch {
      throw new SessionRevocationStoreError();
    }
    return isSessionLiveLocally(session) ? session : null;
  };

  /** Shared IdP claim gate for both the login and the step-up callbacks. */
  const verifyClaims = (payload: IdTokenPayload, pending: PendingAuthorization): Response | null => {
    const nowSec = nowSeconds();
    const skew = policy.clockSkewSeconds;

    if (typeof payload['jti'] !== 'string' || payload['jti'].length === 0) return errorResponse('jti_missing', 401);
    if (payload['nonce'] !== pending.nonce) return errorResponse('nonce_mismatch', 401);
    if (payload['acr'] !== policy.requiredAcr) return errorResponse('acr_mismatch', 401);

    const amr = Array.isArray(payload['amr']) ? (payload['amr'] as unknown[]) : [];
    if (!policy.requiredAmr.every((method) => amr.includes(method))) return errorResponse('amr_mismatch', 401);

    const authTime = payload['auth_time'];
    if (typeof authTime !== 'number' || !Number.isFinite(authTime)) return errorResponse('auth_time_missing', 401);
    if (authTime > nowSec + skew) return errorResponse('auth_time_in_future', 401);
    if (nowSec - authTime > policy.maxAuthAgeSeconds) return errorResponse('auth_time_too_old', 401);

    const subject = payload['sub'];
    if (typeof subject !== 'string' || (policy.requireAllowlist && !policy.allowedUserIds.includes(subject))) {
      return errorResponse('subject_not_allowed', 401);
    }
    if (payload['tid'] !== undefined && payload['tid'] !== policy.tenantId) {
      return errorResponse('tenant_mismatch', 401);
    }
    return null;
  };

  const startCeremony = async (
    returnTo: string,
    stepUpContext?: {
      readonly purpose: StepUpPurpose;
      readonly session: SiteLoginSession;
      readonly targetId: string;
    },
  ): Promise<{
    readonly cookieValue: string;
    readonly location: string;
    readonly pending: PendingStepUpAuthorization | PendingAuthorization;
  }> => {
    const endpoints = await oidc.discover();
    const base: PendingAuthorization = {
      codeVerifier: randomToken(32),
      exp: nowSeconds() + policy.preauthTtlSeconds,
      nonce: randomToken(32),
      returnTo,
      state: randomToken(32),
    };
    const pending: PendingStepUpAuthorization | PendingAuthorization = stepUpContext
      ? {
          ...base,
          loginJti: stepUpContext.session.loginJti,
          purpose: stepUpContext.purpose,
          siteSessionId: stepUpContext.session.siteSessionId,
          stepUpIssuedAt: nowSeconds(),
          targetId: stepUpContext.targetId,
          userId: stepUpContext.session.userId,
        }
      : base;

    const authorizeUrl = new URL(endpoints.authorizationEndpoint);
    authorizeUrl.search = new URLSearchParams({
      client_id: policy.clientId,
      code_challenge: await pkceChallenge(pending.codeVerifier),
      code_challenge_method: 'S256',
      nonce: pending.nonce,
      prompt: 'login',
      redirect_uri: policy.redirectUri,
      response_type: 'code',
      scope: 'openid profile email',
      state: pending.state,
      tenant: policy.tenantId,
    }).toString();

    return {
      cookieValue: await sealCookie(pending, policy.sessionKey, stepUpContext ? 'stepup' : 'preauth'),
      location: authorizeUrl.toString(),
      pending,
    };
  };

  const finishLogin = async (pending: PendingAuthorization, code: string): Promise<Response> => {
    const idToken = await oidc.exchangeCode({
      clientId: policy.clientId,
      clientSecret: policy.clientSecret,
      code,
      codeVerifier: pending.codeVerifier,
      redirectUri: policy.redirectUri,
    });
    const { payload } = await oidc.verifyIdToken(idToken, { audience: policy.clientId });
    const refusal = verifyClaims(payload, pending);
    if (refusal) return refusal;

    const issuedAt = policy.now();
    const loginJti = String(payload['jti']);
    const session: SiteLoginSession = {
      acr: String(payload['acr']),
      amr: Array.isArray(payload['amr']) ? (payload['amr'] as string[]) : [],
      authTime: Number(payload['auth_time']),
      email: typeof payload['email'] === 'string' ? payload['email'] : '',
      emailVerified: payload['email_verified'] === true,
      expiresAt: issuedAt + policy.sessionTtlSeconds * 1000,
      issuedAt,
      loginJti,
      meshId: policy.meshId,
      site: policy.site,
      siteSessionId: await deriveSiteSessionId(loginJti),
      tenantId: policy.tenantId,
      userId: String(payload['sub']),
    };

    const response = new Response(null, {
      headers: {
        'cache-control': 'no-store',
        location: pending.returnTo,
        'set-cookie': cookieIssue(
          policy.cookieName,
          await sealCookie(session, policy.sessionKey, 'session'),
          policy.sessionTtlSeconds,
        ),
      },
      status: 303,
    });
    response.headers.append('set-cookie', cookieDeletion(policy.preauthCookieName));
    return response;
  };

  const finishStepUp = async (
    request: Request,
    pending: PendingStepUpAuthorization,
    code: string,
  ): Promise<Response> => {
    // No exact-Origin check here on purpose: the browser lands on this route
    // through a top-level IdP redirect, which omits `Origin`. CSRF is covered
    // by the SameSite=Lax `__Host-` pending cookie, `state`, `nonce` and the
    // live session's `siteSessionId`/`userId` match — like `finishLogin`.
    // `POST /auth/step-up`, `POST /auth/logout` and `authorizeWebSocket` keep
    // the strict `verifyExactOrigin` guard.
    const session = await readSessionOrThrow(request);
    if (!session) return errorResponse('unauthenticated', 401);
    if (session.siteSessionId !== pending.siteSessionId || session.userId !== pending.userId) {
      return errorResponse('state_mismatch', 400);
    }

    const idToken = await oidc.exchangeCode({
      clientId: policy.clientId,
      clientSecret: policy.clientSecret,
      code,
      codeVerifier: pending.codeVerifier,
      redirectUri: policy.redirectUri,
    });
    const { payload } = await oidc.verifyIdToken(idToken, { audience: policy.clientId });
    const refusal = verifyClaims(payload, pending);
    if (refusal) return refusal;

    // The step-up approver must be the session owner: the ID-token `sub` has
    // to match both the live session and the pending ceremony's user, so a
    // second allowlisted credential cannot approve someone else's proof.
    const subject = payload['sub'];
    if (typeof subject !== 'string' || subject !== session.userId || subject !== pending.userId) {
      return errorResponse('subject_mismatch', 401);
    }

    const jti = String(payload['jti']);
    const authTime = Number(payload['auth_time']);
    const nowSec = nowSeconds();
    const skew = policy.clockSkewSeconds;

    if (authTime < Math.floor(pending.stepUpIssuedAt) - skew) {
      return errorResponse('auth_time_before_step_up', 401);
    }
    if (nowSec - authTime > policy.maxStepUpProofAgeSeconds) return errorResponse('step_up_expired', 401);
    if (jti === session.loginJti) return errorResponse('step-up-already-consumed', 401);

    const proof: StepUpProof = {
      ...((pending.purpose === 'enrol-approve' || pending.purpose === 'enrol-deny') &&
        typeof payload.iat === 'number' ? { tokenIssuedAt: payload.iat } : {}),
      authTime,
      client: policy.clientId,
      expiresAt: policy.now() + policy.maxStepUpProofAgeSeconds * 1000,
      jti,
      purpose: pending.purpose,
      siteSessionId: session.siteSessionId,
      targetId: pending.targetId,
      tenantId: policy.tenantId,
      userId: session.userId,
    };
    if (isLocallyRevoked(session.siteSessionId) || session.expiresAt <= policy.now()) {
      return errorResponse('unauthenticated', 401, { 'set-cookie': cookieDeletion(stepUpCookieName) });
    }
    sessionExpiryOf.set(session.siteSessionId, session.expiresAt);
    proofStore.set(proof.jti, proof);

    const response = new Response(null, {
      headers: {
        'cache-control': 'no-store',
        location: pending.returnTo,
        'set-cookie': cookieDeletion(stepUpCookieName),
      },
      status: 303,
    });
    return response;
  };

  router.get(`${base}/login`, async (c) => {
    const ceremony = await startCeremony(sanitizeReturnTo(c.req.query('return_to')));
    return new Response(null, {
      headers: {
        'cache-control': 'no-store',
        location: ceremony.location,
        'set-cookie': cookieIssue(policy.preauthCookieName, ceremony.cookieValue, policy.preauthTtlSeconds),
      },
      status: 302,
    });
  });

  router.get(`${base}/callback`, async (c) => {
    const request = c.req.raw;
    const query = c.req.query();

    let rawLogin: string | null;
    let rawStepUp: string | null;
    try {
      rawLogin = readSingleCookie(request, policy.preauthCookieName);
      rawStepUp = readSingleCookie(request, stepUpCookieName);
    } catch (error) {
      if (error instanceof DuplicateCookieError) {
        return errorResponse('duplicate_cookie', 400, { 'set-cookie': cookieDeletion(policy.preauthCookieName) });
      }
      throw error;
    }

    // Neither pending cookie may shadow the other: each slot is opened with
    // its own type bound (AAD), then whichever opened and whose sealed `state`
    // matches the callback query wins, compared in constant time.
    const [stepUpCandidate, loginCandidate] = await Promise.all([
      openSealed<PendingStepUpAuthorization>(rawStepUp, 'stepup'),
      openSealed<PendingStepUpAuthorization>(rawLogin, 'preauth'),
    ]);
    const candidates = [stepUpCandidate, loginCandidate];
    const pending = candidates.find(
      (candidate) =>
        candidate !== null &&
        typeof candidate.state === 'string' &&
        typeof query['state'] === 'string' &&
        timingSafeEqualStrings(query['state'], candidate.state),
    );
    const pendingName = pending && candidates[0] === pending ? stepUpCookieName : policy.preauthCookieName;
    const clearPreauth = { 'set-cookie': cookieDeletion(pendingName) };
    if (!pending || pending.exp <= nowSeconds()) return errorResponse('state_mismatch', 400, clearPreauth);
    if (query['iss'] !== undefined && query['iss'] !== policy.issuer) {
      return errorResponse('issuer_mismatch', 400, clearPreauth);
    }
    if (typeof query['code'] !== 'string' || query['code'].length === 0) {
      return errorResponse('code_missing', 400, clearPreauth);
    }

    try {
      return pending.purpose === undefined
        ? await finishLogin(pending, query['code'])
        : await finishStepUp(request, pending, query['code']);
    } catch (error) {
      if (error instanceof SessionRevocationStoreError) return sessionReadError(error, clearPreauth);
      const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'token_exchange_failed';
      return errorResponse(code, 502, clearPreauth);
    }
  });

  router.get(`${base}/session`, async (c) => {
    let session: SiteLoginSession | null;
    try {
      session = await readSessionOrThrow(c.req.raw);
    } catch (error) {
      return sessionReadError(error);
    }
    if (!session) return errorResponse('unauthenticated', 401);
    return jsonResponse(session, 200);
  });

  router.get(`${base}/logout`, () => errorResponse('method_not_allowed', 405, { allow: 'POST' }));

  router.post(`${base}/logout`, async (c) => {
    const request = c.req.raw;
    if (!verifyExactOrigin(request, policy.publicOrigin)) return errorResponse('origin_mismatch', 403);

    let session: SiteLoginSession | null;
    try {
      session = await openSessionCookie(request);
    } catch (error) {
      return sessionReadError(error);
    }
    if (!session) return errorResponse('unauthenticated', 401);

    const { siteSessionId, expiresAt } = session;
    if (!revocations && isLocallyRevoked(siteSessionId)) return errorResponse('unauthenticated', 401);
    const now = policy.now();
    for (const [id, revocation] of localRevocations) {
      if (revocation.expiresAt <= now) localRevocations.delete(id);
    }
    const local = localRevocations.get(siteSessionId) ?? { expiresAt };
    local.expiresAt = Math.max(local.expiresAt, expiresAt);
    localRevocations.set(siteSessionId, local);
    clearStepUpState(siteSessionId);

    // Retries share the hook result, including a timeout or failure.
    const runHook = () => Promise.resolve().then(() => policy.onLogout?.(siteSessionId, session));
    const notification = local.notification ??= (revocations ? withStoreDeadline(runHook) : runHook())
      .then(() => true, () => false);
    let persisted = true;
    try {
      if (revocations && !await isDurablyRevoked(siteSessionId)) {
        await withStoreDeadline(() => revocations.revoke(siteSessionId, expiresAt));
      }
    } catch {
      persisted = false;
    }
    const notified = await notification;
    if (!persisted) return errorResponse('session_revocation_unavailable', 503);

    const headers = {
      'cache-control': 'no-store',
      location: '/',
      'set-cookie': cookieDeletion(policy.cookieName),
    };
    if (!notified) return errorResponse('logout_hook_failed', 500, headers);

    return new Response(null, { headers, status: 303 });
  });

  /**
   * One implementation shared by the `POST <mount>/step-up` route and by
   * `beginStepUp`: exact-`Origin` guard, live site cookie, `returnTo`
   * allowlist, `targetId` bounds, then `303` to the IdP authorize URL with
   * `prompt=login` plus `Set-Cookie: __Host-<site>_stepup`.
   */
  const initiateStepUp = async (request: Request, body: Record<string, unknown>): Promise<Response> => {
    if (!verifyExactOrigin(request, policy.publicOrigin)) return errorResponse('origin_mismatch', 403);

    let session: SiteLoginSession | null;
    try {
      session = await readSessionOrThrow(request);
    } catch (error) {
      return sessionReadError(error);
    }
    if (!session) return errorResponse('unauthenticated', 401);

    const purpose = body['purpose'];
    if (typeof purpose !== 'string' || !STEP_UP_PURPOSES.includes(purpose as StepUpPurpose)) {
      return errorResponse('invalid_purpose', 400);
    }
    const returnTo = body['returnTo'];
    if (
      typeof returnTo !== 'string' ||
      sanitizeReturnTo(returnTo, '\u0000') !== returnTo ||
      !policy.allowedStepUpReturnPaths.includes(returnTo)
    ) {
      return errorResponse('invalid_return_to', 400);
    }
    const targetId = body['targetId'];
    if (typeof targetId !== 'string' || targetId.trim().length === 0 || targetId.length > MAX_TARGET_ID_LENGTH) {
      return errorResponse('invalid_target', 400);
    }

    const ceremony = await startCeremony(returnTo, {
      purpose: purpose as StepUpPurpose,
      session,
      targetId,
    });

    return new Response(null, {
      headers: {
        'cache-control': 'no-store',
        location: ceremony.location,
        'set-cookie': cookieIssue(stepUpCookieName, ceremony.cookieValue, policy.preauthTtlSeconds),
      },
      status: 303,
    });
  };

  router.post(`${base}/step-up`, async (c) => {
    // With 'programmatic' initiation the HTTP route is disabled for every
    // caller and every content type; only `beginStepUp` may start a ceremony.
    if (policy.stepUpInitiation === 'programmatic') return errorResponse('step_up_route_disabled', 404);

    const request = c.req.raw;
    let body: Record<string, unknown>;
    try {
      body = await readStepUpBody(request);
    } catch {
      return errorResponse('invalid_body', 400);
    }
    return initiateStepUp(request, body);
  });

  /**
   * The handle exposes a redacted policy view: `clientSecret`, `sessionKey`
   * and `previousSessionKey` plus the revocation store are not reachable from `handle.policy` or from
   * any JSON-serializable object built from the handle.
   */
  const publicPolicy: PublicSiteLoginPolicy = (() => {
    const copy = { ...policy } as Record<string, unknown>;
    delete copy['clientSecret'];
    delete copy['sessionKey'];
    delete copy['previousSessionKey'];
    delete copy['sessionRevocationStore'];
    return copy as PublicSiteLoginPolicy;
  })();

  const handle: SiteLoginHandle = {
    authorizeWebSocket: async (request) => {
      if (!verifyExactOrigin(request, policy.publicOrigin)) return null;
      return handle.readSession(request);
    },
    beginStepUp: (request, input: BeginStepUpInput) =>
      initiateStepUp(request, {
        purpose: input.purpose,
        returnTo: input.returnTo,
        targetId: input.targetId,
      }),
    consumeStepUpProof: async (input) => {
      if (!isValidBinding(input.binding)) return { code: 'step-up-required', ok: false };
      try {
        if (await isSessionRevoked(input.siteSessionId)) return { code: 'step-up-required', ok: false };
      } catch {
        return { code: 'step-up-store-unavailable', ok: false };
      }
      pruneConsumedRecords();

      // The live proof is selected FIRST: consumption is decided by THAT
      // proof's `jti`, so a fresh step-up for an already-consumed target
      // stays consumable. A consumed record only refuses a replay of the same
      // jti — never a fresh proof for the same (user, purpose, target).
      const liveProofs = proofsOfSession(input.siteSessionId);
      const matches = liveProofs.filter(
        (proof) => proof.userId === input.userId && proof.purpose === input.purpose && proof.targetId === input.targetId,
      );
      const proof = matches[matches.length - 1];

      if (!proof) {
        // No live proof for this (user, purpose, target): a consumed record
        // here is a replay of that consumed proof (same binding:
        // `step-up-already-consumed`; any other binding — a stolen cookie —
        // learns nothing and gets `step-up-required`).
        const consumedMatch = consumedOfSession(input.siteSessionId).find(
          (record) =>
            record.userId === input.userId && record.purpose === input.purpose && record.targetId === input.targetId,
        );
        if (consumedMatch) {
          return consumedMatch.binding.kind === input.binding.kind &&
            consumedMatch.binding.value === input.binding.value
            ? { code: 'step-up-already-consumed', ok: false }
            : { code: 'step-up-required', ok: false };
        }
        return liveProofs.length > 0
          ? { code: 'step-up-target-mismatch', ok: false }
          : { code: 'step-up-required', ok: false };
      }

      const consumedRecord = consumedRecordOf.get(proof.jti);
      if (consumedRecord) {
        return consumedRecord.binding.kind === input.binding.kind &&
          consumedRecord.binding.value === input.binding.value
          ? { code: 'step-up-already-consumed', ok: false }
          : { code: 'step-up-required', ok: false };
      }

      const expiresAt = Math.min(proof.expiresAt, sessionExpiryOf.get(input.siteSessionId) ?? 0);
      if (expiresAt <= policy.now()) {
        proofStore.delete(proof.jti); // prune the expired proof
        return { code: 'step-up-expired', ok: false };
      }
      const jtiStore = policy.stepUpJtiStore;
      if (!jtiStore) return { code: 'step-up-store-unavailable', ok: false };

      const consumedAtMs = policy.now();
      const record: ConsumedStepUpJtiRecord = {
        binding: { kind: input.binding.kind, value: input.binding.value },
        consumedAtMs,
        expiresAtMs: proof.expiresAt,
        purpose: proof.purpose,
        siteSessionId: proof.siteSessionId,
        targetId: proof.targetId,
        userId: proof.userId,
      };
      try {
        const markConsumed = () => jtiStore.markConsumed(proof.jti, record);
        const fresh = await (revocations ? withStoreDeadline(markConsumed) : markConsumed());
        // Acknowledged consumption remains single-use even if no grant is issued.
        if (fresh || !consumedRecordOf.has(proof.jti)) consumedRecordOf.set(proof.jti, record);
        proofStore.delete(proof.jti);
        if (!fresh) return { code: 'step-up-already-consumed', ok: false };
        if (revocations && await isSessionRevoked(input.siteSessionId)) return { code: 'step-up-required', ok: false };
      } catch {
        // A timed-out write may still consume the proof in the store.
        return { code: 'step-up-store-unavailable', ok: false };
      }
      if (isLocallyRevoked(input.siteSessionId)) return { code: 'step-up-required', ok: false };
      if (expiresAt <= policy.now()) return { code: 'step-up-expired', ok: false };

      const authorization: StepUpAuthorization = {
        binding: { kind: input.binding.kind, value: input.binding.value },
        expiresAt,
        jti: proof.jti,
      };
      // Authorize strictly this `(siteSessionId, kind, value)` triple.
      const key = bindingKey(input.siteSessionId, authorization.binding);
      authorizations.set(key, authorization);
      return { authorization, ok: true, proof };
    },
    isStepUpAuthorized: (siteSessionId, binding) => {
      if (revocations || !isValidBinding(binding) || isLocallyRevoked(siteSessionId)) return false;
      return getLiveAuthorization(bindingKey(siteSessionId, binding)) !== undefined;
    },
    checkStepUpAuthorized: async (siteSessionId, binding) => {
      if (!isValidBinding(binding) || isLocallyRevoked(siteSessionId)) return false;
      const key = bindingKey(siteSessionId, binding);
      const authorization = getLiveAuthorization(key);
      if (!authorization) return false;
      if (!revocations) return true;
      try {
        if (await isDurablyRevoked(siteSessionId)) {
          clearStepUpState(siteSessionId);
          return false;
        }
      } catch {
        return false;
      }
      return !isLocallyRevoked(siteSessionId) && getLiveAuthorization(key) === authorization;
    },
    mount: (root, routes) => {
      // The subrouter already carries absolute `${base}/*` paths, so it must be
      // attached at the root: nesting it under `base` again would produce
      // `/auth/auth/session`. Any other route spec is unsupported and throws
      // instead of being silently ignored.
      if (routes) {
        if (routes.path !== '/auth') {
          throw new Error("site-login: mount routes.path must be '/auth' (the subrouter carries absolute /auth/* paths).");
        }
        if (
          routes.stepUp !== undefined &&
          (routes.stepUp.method !== 'POST' || routes.stepUp.path !== '/step-up')
        ) {
          throw new Error("site-login: mount routes.stepUp must be { method: 'POST', path: '/step-up' }.");
        }
      }
      root.route('/', router);
    },
    peekStepUpProof: (siteSessionId) => {
      // Inspection only — never an authorization check. Consumed and expired
      // proofs are pruned and reported as absent (null).
      const now = policy.now();
      let latest: StepUpProof | null = null;
      for (const proof of proofsOfSession(siteSessionId)) {
        if (consumedRecordOf.has(proof.jti) || proof.expiresAt <= now) {
          proofStore.delete(proof.jti);
          continue;
        }
        latest = proof;
      }
      return latest;
    },
    revokeStepUpAuthorizations: (siteSessionId, binding) => revokeAuthorizations(siteSessionId, binding),
    policy: publicPolicy,
    readPendingAuthorization: async (source) =>
      openSealed<PendingAuthorization>(cookieValueOf(source, policy.preauthCookieName), 'preauth'),
    readSession: async (request) => {
      try {
        // `await` is load-bearing: without it the `catch` never runs and a
        // duplicate-cookie request rejects instead of resolving `null`.
        return await readSessionOrThrow(request);
      } catch {
        return null;
      }
    },
    readSessionForRestriction: async (request) => {
      const session = await openSessionCookie(request).catch(() => null);
      if (!session || isLocallyRevoked(session.siteSessionId)) return null;

      let status: 'verified' | 'unverified' = 'verified';
      try {
        if (await isDurablyRevoked(session.siteSessionId)) return null;
      } catch {
        status = 'unverified';
      }
      return isSessionLiveLocally(session) ? { status, session } : null;
    },
    readStepUpPendingAuthorization: async (source) =>
      openSealed<PendingStepUpAuthorization>(cookieValueOf(source, stepUpCookieName), 'stepup'),
    router,
    verifyExactOrigin: (request) => verifyExactOrigin(request, policy.publicOrigin),
    verifyStepUpProof: async (request, expected) => {
      // Inspection only — never an authorization check and never consuming.
      // The live proof is selected first; a consumed record only matters for
      // that same jti, or when no live proof matches (a replay) — a fresh
      // proof for an already-consumed target still reports `ok`.
      const session = await handle.readSession(request);
      if (!session) return { code: 'step-up-required', ok: false };
      pruneConsumedRecords();
      const liveProofs = proofsOfSession(session.siteSessionId);
      const proof = [...liveProofs].reverse().find(
        (candidate) => candidate.purpose === expected.purpose && candidate.targetId === expected.targetId,
      );
      if (!proof) {
        const consumed = consumedOfSession(session.siteSessionId).find(
          (record) => record.purpose === expected.purpose && record.targetId === expected.targetId,
        );
        if (consumed) return { code: 'step-up-already-consumed', ok: false };
        return liveProofs.length > 0
          ? { code: 'step-up-target-mismatch', ok: false }
          : { code: 'step-up-required', ok: false };
      }
      if (consumedRecordOf.has(proof.jti)) return { code: 'step-up-already-consumed', ok: false };
      if (proof.expiresAt <= policy.now()) {
        proofStore.delete(proof.jti); // prune the expired proof
        return { code: 'step-up-expired', ok: false };
      }
      return { ok: true, proof, session };
    },
  };

  return handle;
};

/**
 * Resolves the sealed cookie value used by the pending-authorization
 * inspection helpers. Accepts either the response that issued the cookie
 * (`Set-Cookie`) or a request that already carries it.
 */
const cookieValueOf = (source: Request | Response, name: string): string | null => {
  if (source instanceof Request) {
    try {
      return readSingleCookie(source, name);
    } catch {
      return null;
    }
  }
  const cookies = source.headers.getSetCookie();
  const match = cookies.find((cookie) => cookie.startsWith(`${name}=`));
  if (!match) return null;
  return match.slice(0, match.indexOf(';')).slice(name.length + 1);
};
