import { createSiteLogin } from '@sentropic/auth-hono/site-login';
import type {
  SiteLoginHandle,
  SiteLoginPolicy,
  SiteLoginSession,
  SiteSessionRevocationStore,
  StepUpProof as LibraryStepUpProof,
} from '@sentropic/auth-hono/site-login';
import type { Hono } from 'hono';
import type { BrowserSession } from '../broker/protocol.ts';
import { isPasskeyFreshAcr, remoteMounts } from '../ports/remote.ts';
import type { StepUpConsumeRequest } from '../ports/remote.ts';
import type { SiteLoginBackend } from '../server/site-login-adapter.ts';
import type { StepUpCeremonyBackend } from './auth-hono-adapter.ts';
import type { StepUpProof, StepUpProofSource } from '../server/step-up.ts';

/**
 * BLOCKER-5 / NEW-MAJOR-1: the production `@sentropic/auth-hono` 0.19.0 wiring.
 * No stub is left in this path: the site-login backend, the step-up ceremony
 * backend and the non-consuming proof source are all backed by the real
 * `SiteLoginHandle`.
 *
 * The proof source uses `peekStepUpProof` (non-consuming inspection):
 * polling for a proof that is not minted yet answers `null` (pending) without
 * burning anything, and a live proof for another target answers `null` as
 * well — pending stays pending, never a terminal mismatch. The gate never
 * consumes from the no-proof branch; a previously seen proof for this exact
 * target is surfaced from the seen table below so a replay or an expired
 * proof is distinguished through the gate's checked path (where library
 * consumption must equal the evaluated `jti` after every mandatory check),
 * instead of polling pending forever. Consumption prunes the live proof and
 * records the consumed entry through the shared JTI store.
 */

export interface SessionClaims {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly acr: string;
  readonly amr: readonly string[];
  /** OIDC `auth_time`, epoch seconds. */
  readonly authTime: number;
  /** Session issue time, epoch ms (bounds `auth_time` in the gate). */
  readonly issuedAt: number;
  /** Login ceremony JTI: reuse as a step-up proof is refused (SAT-03). */
  readonly loginJti: string;
}

export interface SessionClaimsRegistry {
  note(session: SiteLoginSession): void;
  forget(siteSessionId: string): void;
  get(siteSessionId: string): SessionClaims | undefined;
}

export function createSessionClaimsRegistry(): SessionClaimsRegistry {
  const claims = new Map<string, SessionClaims>();
  return {
    note(session: SiteLoginSession): void {
      claims.set(session.siteSessionId, Object.freeze({
        siteSessionId: session.siteSessionId,
        userId: session.userId,
        meshId: session.meshId,
        tenantId: session.tenantId,
        acr: session.acr,
        amr: Object.freeze([...session.amr]),
        authTime: session.authTime,
        issuedAt: session.issuedAt,
        loginJti: session.loginJti,
      }));
    },
    forget(siteSessionId: string): void {
      claims.delete(siteSessionId);
    },
    get(siteSessionId: string): SessionClaims | undefined {
      return claims.get(siteSessionId);
    },
  };
}

/**
 * The AMR methods the library requires by default at the login callback
 * (`@sentropic/auth-hono` site-login defaults). Remote passes no override in
 * `buildSiteLoginPolicy`, so a sealed session carrying anything less was not
 * opened by a verified passkey sign-in this composition accepts.
 */
const passkeyAmr: readonly string[] = ['hwk', 'user', 'mfa'];

function toBrowserSession(session: SiteLoginSession): BrowserSession {
  return {
    siteSessionId: session.siteSessionId,
    expiresAt: session.expiresAt,
    meshId: session.meshId,
    tenantId: session.tenantId,
    userId: session.userId,
    loginJti: session.loginJti,
    // Server-derived provenance for routine control: computed here, from the
    // library-verified session claims only, never from a browser record.
    // The grant it later authorizes is bound to the connection and expires
    // with this session; it is not a step-up proof and consumes no JTI.
    passkeyVerified: isPasskeyFreshAcr(session.acr) &&
      passkeyAmr.every((method) => session.amr.includes(method)),
  };
}

/**
 * Narrow view of the library handle this module needs. Stated as an explicit
 * structural type so tests can inject a scripted handle without the OIDC flow.
 */
export interface ProofInspectionHandle {
  peekStepUpProof(siteSessionId: string): LibraryStepUpProof | null;
}

export interface LibraryProofSourceOptions {
  readonly now?: () => number;
}

interface SeenProof {
  readonly composed: StepUpProof;
  readonly expiresAtMs: number;
}

/**
 * Non-consuming proof source over the library's live proof store. Returns
 * `null` while no matching proof is minted (pending); never consumes.
 */
export function createLibraryProofSource(
  handle: ProofInspectionHandle,
  claims: SessionClaimsRegistry,
  options: LibraryProofSourceOptions = {},
): StepUpProofSource {
  const now = options.now ?? Date.now;
  const seen = new Map<string, SeenProof>();
  return {
    isAvailable: () => true,
    async readProof(request: StepUpConsumeRequest): Promise<StepUpProof | null> {
      const claim = claims.get(request.siteSessionId);
      if (!claim || claim.userId !== request.userId) return null;
      const key = request.siteSessionId + '\n' + request.purpose + '\n' + request.targetId;
      const live = handle.peekStepUpProof(request.siteSessionId);
      if (
        live &&
        live.siteSessionId === request.siteSessionId &&
        live.userId === request.userId &&
        live.purpose === request.purpose &&
        live.targetId === request.targetId
      ) {
        // NEW-BLOCKER-1: the step-up's own `authTime` and `tenantId` come
        // from the live library proof (fresh passkey ceremony), never from
        // the cached login session. `meshId`, `loginJti`, `acr`/`amr` remain
        // session claims: the library verifies ACR/AMR at the step-up
        // callback, and the gate's assurance check on the composed claims is
        // a second layer, not the live-path evidence. The proof carries no
        // binding of its own — the gate grants exactly the server-derived
        // request binding — and no login `issuedAtMs` bound.
        const composed: StepUpProof = {
          jti: live.jti,
          siteSessionId: live.siteSessionId,
          userId: live.userId,
          purpose: live.purpose,
          targetId: live.targetId,
          expiresAtMs: live.expiresAt,
          meshId: claim.meshId,
          tenantId: live.tenantId,
          loginJti: claim.loginJti,
          authTime: live.authTime,
          acr: claim.acr,
          amr: claim.amr,
        };
        seen.set(key, { composed, expiresAtMs: live.expiresAt });
        return composed;
      }
      // No live matching proof. A previously seen proof for this exact target
      // (since consumed and pruned from the live store, since expired, or an
      // older matching proof behind a newer one for another target) is
      // surfaced so the gate distinguishes a replay or expiry through its
      // checked path — where every mandatory check runs before any library
      // consumption — instead of polling pending forever. Never-minted or
      // never-seen targets stay `null` (pending); looking never burns the
      // ticket. The gate never grants from this branch.
      const previous = seen.get(key);
      if (previous) {
        // Evict expired entries on read (including this one) so the table
        // cannot grow for the life of the process; this expired proof is
        // still surfaced once, so the gate distinguishes expiry through
        // its checked path. Later reads find no entry and answer pending.
        if (previous.expiresAtMs <= now()) {
          seen.delete(key);
          for (const [k, entry] of seen) {
            if (entry.expiresAtMs <= now()) seen.delete(k);
          }
        }
        return previous.composed;
      }
      return null;
    },
  };
}

export function createLiveSiteLoginBackend(
  handle: SiteLoginHandle,
  claims: SessionClaimsRegistry,
): SiteLoginBackend {
  const map = (session: SiteLoginSession | null): BrowserSession | null => {
    if (!session) return null;
    claims.note(session);
    return toBrowserSession(session);
  };
  return {
    isAvailable: () => true,
    mount(root: Hono, routes: typeof remoteMounts.siteLogin): void {
      // The library subrouter carries absolute `/auth/*` paths: attach it at
      // the root and pass only the mount path, never the `{POST /auth/step-up}`
      // spec (with `programmatic` initiation the library answers that route
      // `404 step_up_route_disabled` itself).
      handle.mount(root, { path: routes.path });
    },
    authorizeWebSocket: async (request: Request) => map(await handle.authorizeWebSocket(request)),
    authorizeRequest: async (request: Request) => map(await handle.readSession(request)),
    readSessionForRestriction: (request) => handle.readSessionForRestriction(request),
  };
}

export function createLiveStepUpCeremony(handle: SiteLoginHandle): StepUpCeremonyBackend {
  return {
    initiation: 'programmatic',
    beginStepUp: (request: Request, input) => handle.beginStepUp(request, input),
    revokeStepUpAuthorizations: async (siteSessionId: string) => {
      handle.revokeStepUpAuthorizations(siteSessionId);
    },
  };
}

export interface LiveAuthPolicyInput {
  readonly publicOrigin: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly cookieName: `__Host-${string}`;
  readonly sessionKey: Uint8Array;
  readonly previousSessionKey?: Uint8Array;
  readonly allowedUserIds: readonly string[];
  readonly allowedStepUpReturnPaths: readonly string[];
  readonly stepUpJtiStore: SiteLoginPolicy['stepUpJtiStore'];
  /**
   * Durable logout revocations shared by every instance that can accept
   * the same cookie. Absent only in store-less test compositions: the
   * production composition always supplies one (see `main.ts`).
   */
  readonly sessionRevocationStore?: SiteSessionRevocationStore;
  /**
   * Local teardown the library runs on logout for a verified cookie —
   * including when the revocation store is down or already reports the
   * session revoked. Must tolerate duplicate calls.
   */
  readonly onLogout?: SiteLoginPolicy['onLogout'];
  /** `REMOTE_MAX_STEP_UP_PROOF_AGE`, required: the library default must never stand in for it. */
  readonly maxStepUpProofAgeSeconds: number;
  readonly now?: () => number;
}

export function buildSiteLoginPolicy(input: LiveAuthPolicyInput): SiteLoginPolicy {
  return {
    site: 'remote',
    publicOrigin: input.publicOrigin,
    meshId: input.meshId,
    tenantId: input.tenantId,
    issuer: input.issuer,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    redirectUri: input.redirectUri,
    cookieName: input.cookieName,
    ...(input.previousSessionKey ? { previousSessionKey: input.previousSessionKey } : {}),
    sessionKey: input.sessionKey,
    allowedUserIds: input.allowedUserIds,
    allowedStepUpReturnPaths: input.allowedStepUpReturnPaths,
    stepUpInitiation: 'programmatic',
    stepUpJtiStore: input.stepUpJtiStore,
    ...(input.sessionRevocationStore ? { sessionRevocationStore: input.sessionRevocationStore } : {}),
    ...(input.onLogout ? { onLogout: input.onLogout } : {}),
    maxStepUpProofAgeSeconds: input.maxStepUpProofAgeSeconds,
    ...(input.now ? { now: input.now } : {}),
  };
}

export interface LiveAuth {
  readonly handle: SiteLoginHandle;
  readonly claims: SessionClaimsRegistry;
  readonly backend: SiteLoginBackend;
  readonly ceremony: StepUpCeremonyBackend;
  readonly proofSource: StepUpProofSource;
  forgetSession(siteSessionId: string): void;
}

export function createLiveAuth(policy: SiteLoginPolicy): LiveAuth {
  const claims = createSessionClaimsRegistry();
  const handle = createSiteLogin({
    ...policy,
    onLogout(siteSessionId, session) {
      claims.forget(siteSessionId);
      return policy.onLogout?.(siteSessionId, session);
    },
  });
  return {
    handle,
    claims,
    backend: createLiveSiteLoginBackend(handle, claims),
    ceremony: createLiveStepUpCeremony(handle),
    proofSource: createLibraryProofSource(handle, claims, {
      ...(policy.now ? { now: policy.now } : {}),
    }),
    forgetSession: (siteSessionId: string) => {
      claims.forget(siteSessionId);
    },
  };
}
