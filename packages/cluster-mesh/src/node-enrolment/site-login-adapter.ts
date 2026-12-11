// Clause 12 trusted site-login boundary: the single place human status is
// derived. A site-login adapter verifies a fresh ID token and hands over these
// claims; this function returns the canonical proof record plus the assurance
// it verified, or a refusal. Nothing here reads a caller-supplied
// classification, and `sub` is never promoted to a human identity: a service
// principal carries no `acr`/`amr`/`auth_time` and its `sub` equals its
// `client_id`, so it is refused before any owner comparison.
import {
  OWNER_STEP_UP_ACR,
  OWNER_STEP_UP_AMR,
  OWNER_STEP_UP_PURPOSES,
  type StepUpAssurance,
  type StepUpProof,
} from './wire.js';

/**
 * Claims the site-login adapter verified server-side from the fresh ID token.
 * `acr`/`amr`/`authTime` come from that verification, never from the browser.
 */
export interface VerifiedSiteLoginClaims {
  readonly sub: string;
  readonly clientId: string;
  readonly tenantId: string;
  readonly siteSessionId: string;
  readonly acr?: string;
  readonly amr?: readonly string[];
  /** `auth_time` claim: epoch seconds. */
  readonly authTime?: number;
  /**
   * `iat` claim of the verified ID token: epoch seconds. This is the
   * independently verified issuance instant the authority records; the local
   * minting instant is never substituted for it (review N2).
   */
  readonly issuedAtSec: number;
}

export interface OwnerStepUpMintInput {
  readonly claims: VerifiedSiteLoginClaims;
  readonly purpose: string;
  readonly targetId: string;
  readonly jti: string;
  readonly nowMs: number;
  /** The RP client this authority serves; the ID token must be issued for it. */
  readonly expectedClientId: string;
  /** `max_age`-style bound on the authentication instant (default 600 s). */
  readonly maxAuthAgeSec?: number;
  /** Proof lifetime from now (default 300 s, the RP proof age). */
  readonly proofTtlMs?: number;
  readonly requiredAcr?: string;
  readonly requiredAmr?: readonly string[];
}

export type OwnerStepUpMint =
  | {
      readonly ok: true;
      readonly proof: StepUpProof;
      readonly assurance: StepUpAssurance;
      /** The verified issuance instant, to pass to the authority unchanged. */
      readonly issuedAt: string;
    }
  | { readonly ok: false; readonly code: string };

const isText = (value: unknown, max: number = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

/**
 * Mints the canonical owner proof for one owner act. Refuses a service
 * principal, a bearer or password session and any ambiguous identity before the
 * owner id is used anywhere.
 */
export function mintOwnerStepUpProof(input: OwnerStepUpMintInput): OwnerStepUpMint {
  const { claims } = input;
  const requiredAcr = input.requiredAcr ?? OWNER_STEP_UP_ACR;
  const requiredAmr = input.requiredAmr ?? OWNER_STEP_UP_AMR;
  if (!isText(input.jti) || !isText(input.targetId)) {
    return { ok: false, code: 'step-up-proof-invalid' };
  }
  if (!OWNER_STEP_UP_PURPOSES.includes(input.purpose)) {
    return { ok: false, code: 'step-up-purpose-invalid' };
  }
  // An unambiguous human identity: a subject, its tenant and the live site
  // session, none of them the service client that the token was issued to.
  if (
    !isText(claims.sub)
    || !isText(claims.tenantId)
    || !isText(claims.siteSessionId)
    || claims.sub === claims.clientId
  ) {
    return { ok: false, code: 'owner-human-session-required' };
  }
  // The token must be issued for THIS application: a proof minted for another
  // RP client is refused here, not merely compared with its own stored copy.
  if (!isText(input.expectedClientId) || claims.clientId !== input.expectedClientId) {
    return { ok: false, code: 'owner-client-mismatch' };
  }
  const acr = typeof claims.acr === 'string' ? claims.acr : '';
  const amr = Array.isArray(claims.amr) ? claims.amr : [];
  if (acr !== requiredAcr || !requiredAmr.every((entry) => amr.includes(entry))) {
    return { ok: false, code: 'step-up-assurance-refused' };
  }
  const authTime = claims.authTime;
  if (typeof authTime !== 'number' || !Number.isInteger(authTime) || authTime <= 0) {
    return { ok: false, code: 'step-up-auth-time-invalid' };
  }
  const nowSec = Math.floor(input.nowMs / 1000);
  // 5 s inter-pod skew leeway, then the RP `max_age` bound.
  if (authTime > nowSec + 5) {
    return { ok: false, code: 'step-up-auth-time-invalid' };
  }
  if (nowSec - authTime > (input.maxAuthAgeSec ?? 600)) {
    return { ok: false, code: 'step-up-proof-expired' };
  }
  // Issuance metadata comes from the verified token, never from this
  // process's clock: without a valid `iat` there is nothing to vouch for the
  // authentication, and an authentication long before that issuance is not
  // the step-up the issuance authorized.
  const issuedAtSec = claims.issuedAtSec;
  if (typeof issuedAtSec !== 'number' || !Number.isInteger(issuedAtSec) || issuedAtSec <= 0) {
    return { ok: false, code: 'step-up-issued-at-invalid' };
  }
  if (issuedAtSec > nowSec + 5) {
    return { ok: false, code: 'step-up-issued-at-invalid' };
  }
  if (nowSec - issuedAtSec > (input.maxAuthAgeSec ?? 600)) {
    return { ok: false, code: 'step-up-proof-expired' };
  }
  if (authTime < issuedAtSec - 5) {
    return { ok: false, code: 'step-up-auth-time-invalid' };
  }
  return {
    ok: true,
    proof: {
      jti: input.jti,
      purpose: input.purpose,
      targetId: input.targetId,
      siteSessionId: claims.siteSessionId,
      userId: claims.sub,
      client: claims.clientId,
      tenantId: claims.tenantId,
      authTime,
      expiresAt: input.nowMs + (input.proofTtlMs ?? 300_000),
    },
    assurance: { acr, amr: [...amr] },
    issuedAt: new Date(issuedAtSec * 1000).toISOString(),
  };
}
