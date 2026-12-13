import type { Handler } from 'hono';
import type { Pool } from 'pg';

import type { CapacityAdmission, SessionTurnAuthority, SessionTurnRoutePorts, SessionWorkspaceBinding }
  from '@sentropic/cluster-mesh';
import { fromJwksPort } from '@sentropic/oauth-verify';

import { db, pool } from '../../db/client';
import { logger } from '../../logger';
import { createSessionTurnPilotRoutes, SESSION_TURN_LEASE_SECONDS, SessionTurnAttachError,
  type SessionTurnAttachRefusal, type SessionTurnPilotDeps,
  type SessionTurnSessionSummary } from '../../routes/namespaces/session-turn-lease';
import { createJwksAdapter } from '../auth/jwks-adapter';
import { clusterMeshAdapter } from '../cluster-mesh-adapter';
import { createDrizzleBindingStore, sessionWorkspaceService, SessionWorkspaceError,
  type SessionWorkspaceAdoption, type SessionWorkspaceErrorCode } from '../cluster-mesh/session-workspace';
import { findCmMembership, findCmWorkspace } from '../identity/cm-tenancy';
import { getWorkspaceRole } from '../workspace-access';
import { compensateSessionTurnAdoption, hasCommittedIdentity, hasSameBindingIdentity, isOwnAttached,
  SESSION_TURN_ADOPTION_JOB, type SessionTurnRelease }
  from './session-turn-adoption';
import { createSessionTurnAdoptionStore, SESSION_TURN_ADOPTION_PENDING }
  from './session-turn-adoption-store';
import { createSessionTurnAuthorizer, createSessionTurnTokenVerifier,
  type SessionTurnAuthorizeRecord } from './session-turn-authorizer';
import { createSessionTurnHost } from './session-turn-host';
import { configureSessionTurn } from './session-turn-runtime';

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

/**
 * The documented refusal taxonomy of an attachment the workspace service already classified: a
 * foreign tenant or a workspace the caller holds no rights on is refused as authority, a binding
 * already owned elsewhere or ended is a conflict, and an unclassified failure stays unavailable.
 */
const ATTACH_REFUSAL: Readonly<Partial<Record<SessionWorkspaceErrorCode, SessionTurnAttachRefusal>>> = {
  binding_not_found: 'session_turn_conflict',
  cross_tenant_refused: 'session_turn_authority_refused',
  session_already_attached: 'session_turn_conflict',
  session_ended: 'session_turn_conflict',
  session_not_attached: 'session_turn_conflict',
  workspace_not_found: 'session_turn_authority_refused',
  workspace_rights_refused: 'session_turn_authority_refused',
};

export const attachRefusalOf = (code: SessionWorkspaceErrorCode): SessionTurnAttachRefusal =>
  ATTACH_REFUSAL[code] ?? 'session_turn_unavailable';

/** What the pilot lease asks the host to attach: the caller, on the workspace it names. */
export type SessionTurnAttachInput = Parameters<SessionTurnPilotDeps['attach']>[0];

/** Everything the attach port needs: the adoption, the binding it landed, and the undo of both. */
export interface SessionTurnAttachPorts {
  /** Create or re-attach the binding on the workspace; a classified failure is a refusal. */
  adopt(input: SessionTurnAttachInput): Promise<SessionWorkspaceAdoption>;
  /** The binding stored for the session, as the lease will answer it. */
  find(sessionId: string): Promise<SessionWorkspaceBinding | null>;
  /** Conditional write that returns the binding to `detached`, undoing an adoption. */
  release: SessionTurnRelease;
}

/**
 * The refusal a confirmation that landed on somebody else's terms carries: a foreign identity is
 * authority, an ended own binding is a conflict, and anything else the adoption cannot answer for
 * is unavailable. Never the binding itself: it is not this call's to answer with, nor to undo.
 */
const refusalOfConfirmed = (
  binding: SessionWorkspaceBinding,
  input: SessionTurnAttachInput,
): SessionTurnAttachRefusal => (binding.sessionId !== input.sessionId
  || binding.principalId !== input.principalId || binding.tenantId !== input.tenantId
  || binding.workspaceId !== input.workspaceId
  ? 'session_turn_authority_refused'
  : binding.status === 'ended' ? 'session_turn_conflict' : 'session_turn_unavailable');

/** Confirm the exact row returned by adoption and preserve its ownership result for the route. */
export const createSessionTurnAttach = (
  ports: SessionTurnAttachPorts,
): ((input: SessionTurnAttachInput) => Promise<SessionWorkspaceAdoption>) => async input => {
  try {
    await ports.find(input.sessionId);
  } catch {
    throw new SessionTurnAttachError('session_turn_unavailable');
  }
  let adoption: SessionWorkspaceAdoption;
  try {
    adoption = await ports.adopt(input);
  } catch (error) {
    if (!(error instanceof SessionWorkspaceError)) throw error;
    throw new SessionTurnAttachError(attachRefusalOf(error.code));
  }
  const binding = adoption?.binding;
  if (!hasCommittedIdentity(binding) || typeof adoption.transitioned !== 'boolean') {
    throw new SessionTurnAttachError('session_turn_unavailable');
  }
  if (!isOwnAttached(binding, input)) throw new SessionTurnAttachError(refusalOfConfirmed(binding, input));

  const confirmed = await ports.find(input.sessionId).catch(() => null);
  const owned = isOwnAttached(confirmed, input);
  if (owned && hasSameBindingIdentity(confirmed, binding)) return adoption;
  if (adoption.transitioned) await compensateSessionTurnAdoption(binding, ports.release);
  throw new SessionTurnAttachError(owned ? 'session_turn_conflict'
    : confirmed ? refusalOfConfirmed(confirmed, input) : 'session_turn_unavailable');
};

/**
 * The caller's own attached workspace sessions, most recently active first, with any running turn.
 *
 * The activity invariant: a session's last activity is the later of its binding write (the lease
 * anchor) and the dispatch of any of its turns, and the answer reports that same instant as
 * `updatedAt`, so the client sorts on the activity it shows. Two sessions can share an instant, so
 * the session id breaks the tie: the order is total and two calls never disagree.
 *
 * The active turn is resolved in the database and only on the generation this host serves: one
 * dispatch of that generation, the newest one, and only its wire `turnId` — never the job id a
 * resume could not address, and never a turn the current generation cannot claim.
 *
 * The query is asynchronous, so nothing it read is answered as it stands: the generation this host
 * serves and the state of the turn it reported are read again once it settles, and a cutover or a
 * terminal transition during the listing suppresses the reference instead of answering it.
 */
const SESSION_LIST_SQL = `SELECT b.session_id, b.updated_at, b.workspace_id, active_turn.active_turn_id,
    GREATEST(b.updated_at, COALESCE(activity.last_activity_at, b.updated_at)) AS last_activity_at
  FROM control.session_workspace_bindings b
  LEFT JOIN LATERAL (
    SELECT max(j.created_at) AS last_activity_at
    FROM job_queue j
    WHERE j.type = 'session_turn' AND j.data::jsonb->>'sessionId' = b.session_id
  ) activity ON TRUE
  LEFT JOIN LATERAL (
    SELECT j.data::jsonb->>'turnId' AS active_turn_id
    FROM job_queue j
    WHERE j.type = 'session_turn' AND j.data::jsonb->>'sessionId' = b.session_id
      AND j.status = 'turn_dispatched' AND j.data::jsonb->>'generationId' = $5::text
    ORDER BY j.created_at DESC, j.id DESC
    LIMIT 1
  ) active_turn ON TRUE
  WHERE b.tenant_id = $1 AND b.workspace_id = $2 AND b.principal_id = $3 AND b.status = 'attached'
    AND NOT EXISTS (SELECT 1 FROM job_queue pending
      WHERE pending.id = concat('${SESSION_TURN_ADOPTION_JOB}:', b.binding_id, ':', b.version)
        AND pending.workspace_id = b.workspace_id AND pending.type = '${SESSION_TURN_ADOPTION_JOB}'
        AND pending.status = '${SESSION_TURN_ADOPTION_PENDING}')
  ORDER BY last_activity_at DESC, b.session_id
  LIMIT $4`;

interface SessionListRow {
  active_turn_id: string | null;
  last_activity_at: Date;
  session_id: string;
  updated_at: Date;
  workspace_id: string;
}

/**
 * The turns the answer may still name, asked once the listing has settled: a turn that reached its
 * terminal state meanwhile (a cancellation included) is no longer dispatched, so its session has no
 * active turn any more. The generation predicate is the one the listing itself resolved on, and the
 * session predicate scopes the proof to the listed sessions: a turn id is only unique inside its
 * session, so a collision can never carry another session's live turn across.
 */
const SESSION_LIST_LIVE_TURN_SQL = `SELECT DISTINCT j.data::jsonb->>'sessionId' AS session_id,
    j.data::jsonb->>'turnId' AS turn_id
  FROM job_queue j
  WHERE j.type = 'session_turn' AND j.status = 'turn_dispatched'
    AND j.data::jsonb->>'generationId' = $1::text AND j.data::jsonb->>'turnId' = ANY($2::text[])
    AND j.data::jsonb->>'sessionId' = ANY($3::text[])`;

export const listWorkspaceSessions = async (
  db: Pick<Pool, 'query'>,
  input: { tenantId: string; workspaceId: string; principalId: string; limit: number },
  generation: () => { readonly generationId: string; readonly status: string },
): Promise<SessionTurnSessionSummary[]> => {
  // No turn has authority while this host serves no active generation: the clause then binds no row,
  // so every session answers "no active turn" instead of a stale reference.
  const sampled = generation();
  const generationId = sampled.status === 'active' ? sampled.generationId : null;
  const { rows } = await db.query<SessionListRow>(SESSION_LIST_SQL, [
    input.tenantId, input.workspaceId, input.principalId, input.limit, generationId,
  ]);
  const served = generation();
  const reported = rows.flatMap(row => (row.active_turn_id === null ? [] : [row.active_turn_id]));
  // Only a turn the revalidated generation still dispatches is answered as active: after a cutover
  // the reference is suppressed, never re-resolved against a generation this host does not serve.
  // The proof is per session, so two sessions sharing a turn id cannot lend each other theirs.
  const live = served.status === 'active' && served.generationId === generationId && reported.length > 0
    ? new Set((await db.query<{ session_id: string; turn_id: string }>(SESSION_LIST_LIVE_TURN_SQL,
      [generationId, reported, rows.map(row => row.session_id)]))
      .rows.map(turn => `${turn.session_id}\u0000${turn.turn_id}`))
    : null;
  // The liveness query is asynchronous too, so the generation is read once more after it settles:
  // a cutover or a host stop inside it suppresses the reference instead of answering it stale.
  const settled = generation();
  const stillServing = settled.status === 'active' && settled.generationId === generationId;
  return rows.map(row => ({
    activeTurnId: stillServing && live !== null && row.active_turn_id !== null
      && live.has(`${row.session_id}\u0000${row.active_turn_id}`)
      ? row.active_turn_id
      : null,
    leaseExpiresAt: new Date(row.updated_at.getTime() + SESSION_TURN_LEASE_SECONDS * 1000).toISOString(),
    sessionId: row.session_id,
    updatedAt: row.last_activity_at.toISOString(),
    workspaceId: row.workspace_id,
  }));
};

/** A stream refusal the route answers as JSON before the event stream opens. */
type StreamRefusal = {
  readonly status: 403 | 404;
  readonly error: 'session_turn_authority_refused' | 'session_turn_stream_unavailable';
};

export type SessionTurnMountPorts =
  Partial<SessionTurnRoutePorts>
  & {
    lease?: Handler;
    sessions?: Handler;
    /** Host knowledge the frozen route asks before it commits a `200 text/event-stream`. */
    preflight?: (
      turn: Parameters<SessionTurnRoutePorts['cancel']>[0],
      authority: SessionTurnAuthority,
    ) => Promise<StreamRefusal | null>;
  };

/**
 * Composition root wiring for the `stp` session-turn surface. `undefined` means the root does not
 * serve the turn namespace at all (`auth-idp`: plain `404`); `null` means the namespace is served
 * but unconfigured (frozen `503 session_turn_unavailable` on every turn path). A configured product
 * root returns the WHOLE port set, so no operation falls back to the unwired refusal.
 */
export const sessionTurnPortsFor = (
  compositionRoot: 'product' | 'auth-idp',
): SessionTurnMountPorts | null | undefined => {
  if (compositionRoot !== 'product') return undefined;
  const control = clusterMeshAdapter.sessionControl;
  if (!control) return null;
  const generation = () => control.runtime.generation;
  const store = createDrizzleBindingStore(db);
  const adoptions = createSessionTurnAdoptionStore(db);
  const verifier = { issuer: turnIssuer(), keySource: fromJwksPort(createJwksAdapter()) };
  const tokens = createSessionTurnTokenVerifier(verifier);
  const { authorize } = createSessionTurnAuthorizer({
    ...verifier,
    audit: sessionTurnAudit,
    binding: async sessionId => {
      const binding = await store.findBySession(sessionId);
      return binding && !await adoptions.isPending(binding) ? binding : null;
    },
    generation,
    membership: membershipOf,
    workspaceAccess: workspaceAccessOf,
  });
  // The pilot endpoints provision authority; provisioning needs no execution port to answer.
  const pilot = createSessionTurnPilotRoutes({
    attach: createSessionTurnAttach({
      adopt: input => sessionWorkspaceService.adoptWithResult(input, adoptions.record),
      find: sessionId => store.findBySession(sessionId),
      release: adoptions.release,
    }),
    binding: sessionId => store.findBySession(sessionId),
    generation,
    list: input => listWorkspaceSessions(pool, input, generation),
    membership: membershipOf,
    complete: adoptions.complete,
    release: adoptions.release,
    renew: async (current, next) => !await adoptions.isPending(current) && store.compareAndSet(current, next),
    verify: request => tokens.verify(request),
    workspaceAccess: workspaceAccessOf,
    audit: sessionTurnAudit,
  });
  // The execution host runs the turn behind the same authorizer: submit, stream and cancel are the
  // real ports, with one capacity reservation per running turn and the deployment's spend cap.
  const host = createSessionTurnHost(
    pool,
    authorize,
    (turn, authority) => configureSessionTurn(turn, authority, { budgetMicros: sessionTurnBudgetMicros() }),
    { capacity: createSessionTurnCapacity(control.runtime.admission) },
  );
  return { ...host, lease: pilot.lease, sessions: pilot.sessions };
};
