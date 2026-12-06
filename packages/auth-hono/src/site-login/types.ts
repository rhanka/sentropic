import type { Hono } from 'hono';

/** Absolute, non-sliding site session. Never refreshed on read. */
export interface SiteLoginSession {
  readonly siteSessionId: string;
  readonly site: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly acr: string;
  readonly amr: readonly string[];
  readonly authTime: number; // epoch seconds
  readonly loginJti: string;
  readonly issuedAt: number; // epoch ms
  readonly expiresAt: number; // epoch ms — absolute 8h default, never sliding
}

/**
 * Request-bound step-up purposes. `site-login` is deliberately absent: an initial
 * login ceremony is never accepted as an approval or anomaly proof.
 */
export type StepUpPurpose = 'operate-acquire' | 'enrol-approve' | 'anomaly-step-up';

/**
 * What a step-up proof authorizes, beyond its own `{ purpose, targetId }`:
 * the exact browser connection (Monday) or the proof-of-possession key
 * thumbprint (reserved). A consumed proof is valid ONLY for the binding it was
 * consumed with — never for the whole site session.
 */
export type StepUpBinding =
  | { readonly kind: 'connection'; readonly value: string }
  | { readonly kind: 'pop-jkt'; readonly value: string };

/** Single-use proof bound to `{ siteSessionId, userId, purpose, targetId }`. */
export interface StepUpProof {
  readonly jti: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly client: string;
  readonly tenantId: string;
  readonly authTime: number; // epoch seconds
  readonly expiresAt: number; // epoch ms
}

/** What the caller may grant once, for one binding, after consuming a proof. */
export interface StepUpAuthorization {
  readonly jti: string;
  readonly binding: StepUpBinding;
  readonly expiresAt: number; // epoch ms — never beyond the site session
}

/** Durable single-use row handed to the store alongside its `jti`. */
export interface ConsumedStepUpJtiRecord {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly binding: StepUpBinding;
  readonly consumedAtMs: number;
  readonly expiresAtMs: number;
}

export interface StepUpJtiStore {
  /** Atomically mark `jti` consumed. `false` means it was already consumed. */
  markConsumed(jti: string, record?: ConsumedStepUpJtiRecord): Promise<boolean>;
}

export type StepUpProofErrorCode =
  | 'step-up-required'
  | 'step-up-target-mismatch'
  | 'step-up-already-consumed'
  | 'step-up-expired'
  | 'step-up-store-unavailable';

export interface ConsumeStepUpProofInput {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly binding: StepUpBinding;
}

export type ConsumeStepUpProofResult =
  | {
      readonly ok: true;
      readonly proof: StepUpProof;
      readonly authorization: StepUpAuthorization;
    }
  | { readonly ok: false; readonly code: StepUpProofErrorCode };

export interface SiteLoginPolicy {
  readonly site: string; // e.g. 'remote' | 'pages'
  readonly publicOrigin: string; // canonical https://<host>
  readonly meshId: string; // e.g. 'remote-preprod' | 'remote-prod'
  readonly tenantId: string; // 'sentropic'
  readonly issuer: string; // e.g. 'https://auth.sent-tech.ca'
