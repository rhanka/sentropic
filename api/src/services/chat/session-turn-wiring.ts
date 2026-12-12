import type { Handler } from 'hono';
import { and, desc, eq, sql } from 'drizzle-orm';

import type { CapacityAdmission, SessionTurnRoutePorts } from '@sentropic/cluster-mesh';
import { fromJwksPort } from '@sentropic/oauth-verify';

import { db } from '../../db/client';
import { sessionWorkspaceBindings } from '../../db/control-schema';
import { logger } from '../../logger';
import { createSessionTurnPilotRoutes, SESSION_TURN_LEASE_SECONDS,
  type SessionTurnSessionSummary } from '../../routes/namespaces/session-turn-lease';
import { createJwksAdapter } from '../auth/jwks-adapter';
import { clusterMeshAdapter } from '../cluster-mesh-adapter';
import { createDrizzleBindingStore, sessionWorkspaceService } from '../cluster-mesh/session-workspace';
import { findCmMembership, findCmWorkspace } from '../identity/cm-tenancy';
import { pgTextArray } from '../llm-metering/budget-admission';
import { getWorkspaceRole } from '../workspace-access';
import { createSessionTurnAuthorizer, createSessionTurnTokenVerifier,
  type SessionTurnAuthorizeRecord } from './session-turn-authorizer';

/** Default turn allowance in micro-USD; a deployment overrides it with `SESSION_TURN_BUDGET_MICROS`. */
export const DEFAULT_SESSION_TURN_BUDGET_MICROS = 2_000_000;

/**
 * The production audit sink for the turn surface: one structured record per decision, accepted at
 * `info` and refused at `warn`. The record type has no field for the token or a payload byte.
 */
export const sessionTurnAudit = (record: SessionTurnAuthorizeRecord): void => {
  if (record.outcome === 'accepted') logger.info(record, record.event);
  else logger.warn(record, record.event);
};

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

/**
 * The workspace access policy, not tenant membership alone: `requireWorkspaceAccess` expressed as a
 * decision. One implementation answers the authorizer and both pilot endpoints, so the five turn
 * operations cannot disagree about who may act on a workspace.
 */
const workspaceAccessOf = async (principalId: string, workspaceId: string): Promise<boolean> =>
  (await getWorkspaceRole(principalId, workspaceId)) !== null;

/** The caller's own attached workspace sessions, most recently active first, with any running turn. */
const listWorkspaceSessions = async (input: {
  tenantId: string;
  workspaceId: string;
  principalId: string;
  limit: number;
}): Promise<SessionTurnSessionSummary[]> => {
  const rows = await db.select({
    sessionId: sessionWorkspaceBindings.sessionId,
    updatedAt: sessionWorkspaceBindings.updatedAt,
    workspaceId: sessionWorkspaceBindings.workspaceId,
  }).from(sessionWorkspaceBindings).where(and(
    eq(sessionWorkspaceBindings.tenantId, input.tenantId),
    eq(sessionWorkspaceBindings.workspaceId, input.workspaceId),
    eq(sessionWorkspaceBindings.principalId, input.principalId),
    eq(sessionWorkspaceBindings.status, 'attached'),
  )).orderBy(desc(sessionWorkspaceBindings.updatedAt)).limit(input.limit);
  if (rows.length === 0) return [];
  // A turn in flight is discovered from the durable job, never from an in-process map.
  const active = await db.execute(sql`SELECT data::jsonb->>'sessionId' AS session_id, id
    FROM job_queue WHERE type = 'session_turn' AND status = 'turn_dispatched'
    AND data::jsonb->>'sessionId' = ANY(${pgTextArray(rows.map(row => row.sessionId))})`);
  const activeBySession = new Map<string, string>(
    (active.rows as { session_id: string | null; id: string }[])
      .filter(row => row.session_id)
      .map(row => [row.session_id!, row.id]),
  );
  return rows.map(row => ({
    activeTurnId: activeBySession.get(row.sessionId) ?? null,
    leaseExpiresAt: new Date(row.updatedAt.getTime() + SESSION_TURN_LEASE_SECONDS * 1000).toISOString(),
    sessionId: row.sessionId,
    updatedAt: row.updatedAt.toISOString(),
    workspaceId: row.workspaceId,
  }));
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
    audit: sessionTurnAudit,
    binding: sessionId => store.findBySession(sessionId),
    generation,
    membership: membershipOf,
    workspaceAccess: workspaceAccessOf,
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
    list: listWorkspaceSessions,
    membership: membershipOf,
    renew: (current, next) => store.compareAndSet(current, next),
    verify: request => tokens.verify(request),
    workspaceAccess: workspaceAccessOf,
    audit: sessionTurnAudit,
  });
  return { authorize, lease: pilot.lease, sessions: pilot.sessions };
};
