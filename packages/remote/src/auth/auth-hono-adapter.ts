import type { StepUpBinding, StepUpPurpose } from '../ports/remote.ts';
import { passkeyFreshAcr } from '../ports/remote.ts';

/**
 * Local adapter for the `@sentropic/auth-hono` 0.19.0 names. The server codes
 * against these exact names and nothing else:
 *
 * - `beginStepUp(request, { purpose, targetId, returnTo })` starts the step-up
 *   server-side and answers the `303` to the IdP plus the step-up cookie;
 * - the policy `stepUpInitiation: 'programmatic'` makes `POST /auth/step-up`
 *   answer `404 { code: 'step_up_route_disabled' }` — the only start is
 *   `POST /auth/step-up/start`;
 * - `PASSKEY_FRESH_ACR = 'urn:sentropic:loa:passkey-fresh'`, compared by strict
 *   string equality everywhere;
 * - `revokeStepUpAuthorizations(...)` is called by kill, key revocation and
 *   `h2a remote off`.
 *
 * The production backends live in `./site-login-live.ts` and are built on the
 * pinned package at the composition root (`useLiveAuth`). This module's stub
 * stays for tests: it starts no ceremony and records every revocation call
 * instead of dropping it silently, so any non-live composition keeps `/readyz`
 * red.
 */

/** The only `acr` accepted at login and at step-up (§2.4, SAT-03). */
export const PASSKEY_FRESH_ACR: string = passkeyFreshAcr;

/** Strict-equality comparison; the bare word `passkey-fresh` never matches. */
export function isPasskeyFreshAcrValue(acr: string | undefined): boolean {
  return acr === PASSKEY_FRESH_ACR;
}

/** `POST /auth/step-up` is disabled for apps/remote; only `/auth/step-up/start` starts. */
export type StepUpInitiationPolicy = 'route' | 'programmatic';
export const stepUpInitiation: StepUpInitiationPolicy = 'programmatic';

export interface BeginStepUpInput {
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly returnTo: string;
}

/**
 * The 0.19.0 ceremony surface apps/remote depends on. `beginStepUp` returns the
 * library's own `Response` (the `303` + `Set-Cookie`); the route forwards it
 * untouched, so no `purpose` or `targetId` is ever serialized to a client.
 */
export interface StepUpCeremonyBackend {
  readonly initiation: StepUpInitiationPolicy;
  beginStepUp(request: Request, input: BeginStepUpInput): Promise<Response>;
  /** Invalidates step-up authorizations of a session (optionally one binding). */
  revokeStepUpAuthorizations(siteSessionId: string, binding?: StepUpBinding): Promise<void>;
}

export interface StubStepUpCeremonyBackendOptions {
  /** Records calls so tests can assert kill / revocation / remote-off wiring. */
  readonly onRevoke?: (siteSessionId: string, binding?: StepUpBinding) => void;
}

/**
 * Typed fail-closed stub used by tests and any non-live composition: it never
 * starts a ceremony (503, and the placeholder backend keeps `/readyz` red
 * anyway) and records every revocation call. Production uses the live
 * ceremony backend from `./site-login-live.ts`.
 */
export function createStubStepUpCeremonyBackend(
  options: StubStepUpCeremonyBackendOptions = {},
): StepUpCeremonyBackend {
  return {
    initiation: stepUpInitiation,
    async beginStepUp() {
      return new Response(JSON.stringify({ ok: false, code: 'step_up_backend_unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    },
    async revokeStepUpAuthorizations(siteSessionId, binding) {
      options.onRevoke?.(siteSessionId, binding);
    },
  };
}
