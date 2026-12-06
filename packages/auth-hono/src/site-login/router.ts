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
} from './crypto.js';
import { sanitizeReturnTo, verifyExactOrigin } from './origin-guard.js';
import { createOidcClient, type OidcClient } from './oidc-client.js';
import type {
  ConsumedStepUpJtiRecord,
  PendingAuthorization,
  PendingStepUpAuthorization,
  ResolvedSiteLoginPolicy,
  SiteLoginHandle,
  SiteLoginPolicy,
  SiteLoginSession,
  StepUpAuthorization,
  StepUpBinding,
  StepUpProof,
  StepUpProofErrorCode,
  StepUpPurpose,
} from './types.js';

const DEFAULT_ACR = 'urn:sentropic:loa:passkey-fresh';
const DEFAULT_AMR = ['hwk', 'user', 'mfa'] as const;
const MAX_AUTH_AGE_SECONDS = 600;
const MIN_AUTH_AGE_SECONDS = 60;
const MAX_STEP_UP_PROOF_AGE_SECONDS = 600;
const MIN_STEP_UP_PROOF_AGE_SECONDS = 60;
const STEP_UP_PURPOSES: readonly StepUpPurpose[] = ['operate-acquire', 'enrol-approve', 'anomaly-step-up'];

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

const jsonResponse = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    headers: { 'cache-control': 'no-store', 'content-type': 'application/json', ...headers },
    status,
  });

const errorResponse = (code: string, status: number, headers: Record<string, string> = {}): Response =>
  jsonResponse({ code }, status, headers);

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

  return {
    ...policy,
    allowedStepUpReturnPaths: policy.allowedStepUpReturnPaths ?? [],
    allowedUserIds,
    clockSkewSeconds: policy.clockSkewSeconds ?? 5,
    fetchImpl: policy.fetchImpl ?? fetch,
    maxAuthAgeSeconds: clamp(
      policy.maxAuthAgeSeconds ?? MAX_AUTH_AGE_SECONDS,
      MIN_AUTH_AGE_SECONDS,
      MAX_AUTH_AGE_SECONDS,
    ),
    maxStepUpProofAgeSeconds: clamp(
      policy.maxStepUpProofAgeSeconds ?? 300,
      MIN_STEP_UP_PROOF_AGE_SECONDS,
      MAX_STEP_UP_PROOF_AGE_SECONDS,
    ),
    now: policy.now ?? Date.now,
    preauthCookieName: policy.preauthCookieName ?? (`${policy.cookieName}_preauth` as const),
    preauthTtlSeconds: policy.preauthTtlSeconds ?? 600,
    publicOrigin,
    requireAllowlist,
    requiredAcr: policy.requiredAcr ?? DEFAULT_ACR,
    requiredAmr: policy.requiredAmr ?? [...DEFAULT_AMR],
    sessionTtlSeconds: policy.sessionTtlSeconds ?? 28_800,
  };
};
