import type { Handler } from 'hono';

import type { CapacityAdmission, SessionTurnRoutePorts } from '@sentropic/cluster-mesh';
import { fromJwksPort } from '@sentropic/oauth-verify';

import { db } from '../../db/client';
import { createSessionTurnPilotRoutes } from '../../routes/namespaces/session-turn-lease';
import { createJwksAdapter } from '../auth/jwks-adapter';
import { clusterMeshAdapter } from '../cluster-mesh-adapter';
import { createDrizzleBindingStore, sessionWorkspaceService } from '../cluster-mesh/session-workspace';
import { findCmMembership, findCmWorkspace } from '../identity/cm-tenancy';
import { createSessionTurnAuthorizer, createSessionTurnTokenVerifier } from './session-turn-authorizer';

/** Default turn allowance in micro-USD; a deployment overrides it with `SESSION_TURN_BUDGET_MICROS`. */
export const DEFAULT_SESSION_TURN_BUDGET_MICROS = 2_000_000;

/** The host resolves the allowance once per process, never per request: a client cannot raise its own cap. */
export const sessionTurnBudgetMicros = (): number => {
  const configured = Number(process.env.SESSION_TURN_BUDGET_MICROS);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_SESSION_TURN_BUDGET_MICROS;
};

/** The turn quota is the cluster-mesh capacity reservation: one reservation per running turn. */
export const createSessionTurnCapacity = (admission: CapacityAdmission): {
  reserveBeforeSpawn(input: { reservationId: string; subjectRef: string }): { ok: boolean };
  release(id: string): boolean;
} => ({
  release: (id: string) => admission.release(id),
  reserveBeforeSpawn: ({ reservationId, subjectRef }) => ({
    ok: admission.reserveBeforeSpawn({ reservationId, subjectRef }).ok,
  }),
});

/** The issuer the turn tokens are minted by; the same value the authorizer serves. */
const turnIssuer = (): string =>
  (process.env.OAUTH_ISSUER_URL ?? process.env.API_BASE_URL ?? `http://localhost:${process.env.PORT ?? '8787'}`)
    .replace(/\/+$/u, '');

/** The tenant always comes from the workspace and an approved membership, never from a token claim. */
const membershipOf = async (principalId: string, workspaceId: string): Promise<{ tenantId: string } | null> => {
  const workspace = await findCmWorkspace(workspaceId);
  if (!workspace) return null;
  const membership = await findCmMembership(principalId, workspace.tenantId);
  return membership?.status === 'approved' ? { tenantId: workspace.tenantId } : null;
};

export type SessionTurnMountPorts =
  Partial<SessionTurnRoutePorts>
  & { lease?: Handler; sessions?: Handler };

/**
 * Composition root wiring for the `stp` session-turn surface. `undefined` means the root does not
 * serve the turn namespace at all (`auth-idp`: plain `404`); `null` means the namespace is served
 * but unconfigured (frozen `503 session_turn_unavailable` on every turn path).
 */
export const sessionTurnPortsFor = (
  compositionRoot: 'product' | 'auth-idp',
): SessionTurnMountPorts | null | undefined => {
  if (compositionRoot !== 'product') return undefined;
  const control = clusterMeshAdapter.sessionControl;
  if (!control) return null;
  const generation = () => control.runtime.generation;
  const store = createDrizzleBindingStore(db);
  const verifier = { issuer: turnIssuer(), keySource: fromJwksPort(createJwksAdapter()) };
  const tokens = createSessionTurnTokenVerifier(verifier);
  const { authorize } = createSessionTurnAuthorizer({
    ...verifier,
    binding: sessionId => store.findBySession(sessionId),
    generation,
    membership: membershipOf,
  });
  // The pilot endpoints provision authority; provisioning needs no execution port to answer.
  const pilot = createSessionTurnPilotRoutes({
    attach: async input => {
      await sessionWorkspaceService.adopt(input);
      const binding = await store.findBySession(input.sessionId);
      if (!binding) throw new Error('session_turn_binding_unavailable');
      return binding;
    },
    binding: sessionId => store.findBySession(sessionId),
    generation,
    membership: membershipOf,
    renew: (current, next) => store.compareAndSet(current, next),
    verify: request => tokens.verify(request),
  });
  return { authorize, lease: pilot.lease };
};
