import type { Handler } from 'hono';
import { z } from 'zod';

import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import { compensateSessionTurnAdoption, hasCommittedIdentity, hasSameBindingIdentity, isOwnAttached, type SessionTurnRelease }
  from '../../services/chat/session-turn-adoption';
import type { SessionTurnAdoptionState, SessionTurnSettleInput, SessionTurnSettleOutcome }
  from '../../services/chat/session-turn-adoption-store';
import { SESSION_TURN_SCOPES, type SessionTurnAuthorizeRecord, type SessionTurnRefusalCode }
  from '../../services/chat/session-turn-authorizer';
import type { SessionWorkspaceAdoption } from '../../services/cluster-mesh/session-workspace';

/**
 * The two pilot paths that are not part of the frozen v1.1 turn contract
 * (`sessionTurnPaths`). They live beside the turn routes and are mounted by the same session
 * router, so one auth fence and one mount cover the whole turn resource.
 */
export const SESSION_TURN_PILOT_PATHS = {
  lease: '/session/turn/v1/lease',
  sessions: '/session/turn/v1/sessions',
} as const;

/** The pilot lease never outlives one turn budget window; the authorizer derives the same value. */
export const SESSION_TURN_LEASE_SECONDS = 1800;

export interface SessionTurnPilotPrincipal {
  readonly principalId: string;
  readonly scopes: readonly string[];
}

/**
 * Everything the pilot endpoints need from the host. The route module owns the wire contract and
 * the refusal taxonomy; the host owns identity, membership and the durable binding.
 */
export interface SessionTurnPilotDeps {
  /** Verify the Bearer token against the turn resource; `null` refuses as one uniform refusal. */
  verify(request: Request): Promise<SessionTurnPilotPrincipal | null>;
  /** Tenant the principal shares with the workspace, or `null` when the principal is not a member. */
  membership(principalId: string, workspaceId: string): Promise<{ tenantId: string } | null>;
  /** The workspace access policy (a role on this workspace), never tenant membership alone. */
  workspaceAccess(principalId: string, workspaceId: string): Promise<boolean>;
  binding(sessionId: string): Promise<SessionWorkspaceBinding | null>;
  /** Create or re-attach the binding on the workspace (validates the workspace and its rights). */
  attach(input: {
    sessionId: string;
    workspaceId: string;
    tenantId: string;
    principalId: string;
  }): Promise<SessionWorkspaceAdoption>;
  /** Version-bumping renewal of `updatedAt`, the anchor of the derived lease. */
  renew(current: SessionWorkspaceBinding, next: SessionWorkspaceBinding): Promise<boolean>;
  /**
   * Settle the adoption after a successful confirmation. The final generation fence is evaluated
   * INSIDE the settlement transaction, so a cutover that lands during settlement refuses the lease
   * while the marker stays and the attachment remains recoverable by the sweep.
   */
  settle(input: SessionTurnSettleInput): Promise<SessionTurnSettleOutcome>;
  /**
   * The settlement state of one adoption, from one consistent database snapshot. It resolves an
   * ambiguous settlement against persisted state: a marker that is merely absent never proves the
   * adoption was settled, and a settled adoption is never compensated.
   */
  adoptionState(binding: SessionWorkspaceBinding): Promise<SessionTurnAdoptionState>;
  release: SessionTurnRelease;
  /** The generation this host serves, with the instant it started serving it. */
  generation(): { generationId: string; status: string; createdAt: string } | undefined;
  /**
   * One record per lease or list decision, accepted or refused. Required: a host that serves the
   * pilot surface cannot answer without an audit sink. It never carries the token or a payload byte.
   */
  audit(record: SessionTurnAuthorizeRecord): void;
  /** The caller own workspace sessions, most recent first. */
  list(input: {
    tenantId: string;
    workspaceId: string;
    principalId: string;
    limit: number;
  }): Promise<readonly SessionTurnSessionSummary[]>;
  now?(): number;
  leaseSeconds?: number;
}

/** One workspace session a `--continue`/`--resume` client can offer. */
export interface SessionTurnSessionSummary {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly updatedAt: string;
  readonly leaseExpiresAt: string;
  readonly activeTurnId: string | null;
}

export interface SessionTurnPilotRoutes {
  readonly lease: Handler;
  readonly sessions: Handler;
}

/**
 * The attachment failures the route answers itself, and the status each one carries. Provisioning
 * authority is a decision: an attachment that cannot establish the binding is refused in the same
 * taxonomy as every other lease decision, never as a host fault the caller cannot act on.
 */
export type SessionTurnAttachRefusal =
  | 'session_turn_authority_refused'
  | 'session_turn_conflict'
  | 'session_turn_unavailable';

const ATTACH_STATUS: Readonly<Record<SessionTurnAttachRefusal, 403 | 409 | 503>> = {
  session_turn_authority_refused: 403,
  session_turn_conflict: 409,
  session_turn_unavailable: 503,
};

/** A refusal the host already classified; its message is the wire error, never a payload. */
export class SessionTurnAttachError extends Error {
  constructor(readonly refusal: SessionTurnAttachRefusal) {
    super(refusal);
    this.name = 'SessionTurnAttachError';
  }
}

const leaseRequest = z.strictObject({
  sessionId: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
});

const id = (value: string): string => value;

const sessionsQuery = z.object({
  workspaceId: z.string().trim().min(1).max(128),
  limit: z.coerce.number().int().min(1).optional(),
});
const DEFAULT_SESSION_LIST_LIMIT = 20;
const MAX_SESSION_LIST_LIMIT = 50;

export const createSessionTurnPilotRoutes = (deps: SessionTurnPilotDeps): SessionTurnPilotRoutes => {
  const now = deps.now ?? Date.now;
  const leaseSeconds = deps.leaseSeconds ?? SESSION_TURN_LEASE_SECONDS;
  // One record per decision: identity and outcome only, never the token, its header or a payload.
  const recorder = (operation: 'lease' | 'sessions', requestId?: string) => {
    const startedAt = now();
    return (
      outcome: 'accepted' | 'refused',
      detail: Partial<SessionTurnAuthorizeRecord> = {},
    ): void => deps.audit({ event: 'session.turn.authorize', outcome, operation, requestId,
      ...detail, latencyMs: now() - startedAt });
  };
  const refusal = (reasonCode: SessionTurnRefusalCode, detail: Partial<SessionTurnAuthorizeRecord> = {}) =>
    ({ reasonCode, ...detail });

  // Provisioning answers in the same taxonomy as every other lease decision: an attachment the host
  // classified becomes a refusal, and an unclassified fault stays a host fault the route never
  // disguises as authority.
  const attachBound = async (
    authority: Parameters<SessionTurnPilotDeps['attach']>[0],
  ): Promise<{ adoption: SessionWorkspaceAdoption } | { refusal: SessionTurnAttachRefusal }> => {
    try {
      const adoption = await deps.attach(authority);
      return hasCommittedIdentity(adoption?.binding) && typeof adoption.transitioned === 'boolean'
        ? { adoption } : { refusal: 'session_turn_unavailable' };
    } catch (error) {
      if (!(error instanceof SessionTurnAttachError)) throw error;
      return { refusal: error.refusal };
    }
  };

  const lease: Handler = async (c) => {
    const record = recorder('lease', c.req.header('x-request-id') ?? undefined);
    const parsed = leaseRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_session_turn' }, 400);
    const { sessionId, workspaceId } = parsed.data;

    const principal = await deps.verify(c.req.raw);
    if (!principal) {
      record('refused', refusal('token_refused', { sessionId, workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    if (!principal.scopes.includes(SESSION_TURN_SCOPES.submit)) {
      record('refused', refusal('scope_refused', { principalId: principal.principalId, sessionId, workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    const membership = await deps.membership(id(principal.principalId), workspaceId);
    if (!membership) {
      record('refused', refusal('non_member', { principalId: principal.principalId, sessionId, workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    if (!await deps.workspaceAccess(id(principal.principalId), workspaceId)) {
      record('refused', refusal('workspace_refused', { principalId: principal.principalId,
        sessionId, tenantId: membership.tenantId, workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    const authority = { principalId: principal.principalId, tenantId: membership.tenantId,
      sessionId, workspaceId };

    // A lease is only meaningful on the generation this host serves: the client re-leases after a
    // cutover instead of resuming a turn the new generation cannot claim. The identity sampled here
    // fences the whole request: the generation read again after the confirmation must be this one,
    // even when a cutover lands inside the same millisecond and no timestamp can tell them apart.
    const generation = deps.generation();
    if (!generation || generation.status !== 'active') {
      record('refused', refusal('generation_stale', authority));
      return c.json({ error: 'session_turn_unavailable' }, 503);
    }
    const entryGenerationId = generation.generationId;

    const existing = await deps.binding(sessionId);
    let bound: SessionWorkspaceBinding;
    let adoption: SessionWorkspaceAdoption | undefined;
    if (!existing) {
      const created = await attachBound(authority);
      if ('refusal' in created) {
        record('refused', refusal('binding_refused', authority));
        return c.json({ error: created.refusal }, ATTACH_STATUS[created.refusal]);
      }
      adoption = created.adoption;
      bound = adoption.binding;
    } else {
      // One uniform refusal for a foreign tenant and a foreign principal: no existence oracle.
      if (existing.tenantId !== membership.tenantId || existing.principalId !== principal.principalId) {
        record('refused', refusal('binding_refused', authority));
        return c.json({ error: 'session_turn_authority_refused' }, 403);
      }
      if (existing.status !== 'attached') {
        // `ended` keeps its workspace history and `detached` is re-attached, never re-leased here.
        if (existing.status === 'detached' && existing.workspaceId === workspaceId) {
          const reattached = await attachBound(authority);
          if ('refusal' in reattached) {
            record('refused', refusal('binding_refused', authority));
            return c.json({ error: reattached.refusal }, ATTACH_STATUS[reattached.refusal]);
          }
          adoption = reattached.adoption;
          bound = adoption.binding;
        } else {
          record('refused', refusal('binding_refused', { ...authority, tenantId: existing.tenantId }));
          return c.json({ error: 'session_turn_conflict' }, 409);
        }
      } else if (existing.workspaceId !== workspaceId) {
        record('refused', refusal('binding_refused', authority));
        return c.json({ error: 'session_turn_conflict' }, 409);
      } else {
        const next: SessionWorkspaceBinding = {
          ...existing,
          updatedAt: new Date(now()).toISOString(),
          version: existing.version + 1,
        };
        if (!await deps.renew(existing, next)) {
          record('refused', refusal('binding_refused', authority));
          return c.json({ error: 'session_turn_conflict' }, 409);
        }
        bound = next;
      }
    }

    // Compensation never undoes a SETTLED adoption — that binding is authority, not a recovery
    // record. Any other state, including an unreadable one, goes to the release CAS: it is
    // marker-guarded and is the only place that may clear a surviving marker or detach the exact
    // identity, so a lost settlement stays recoverable.
    const detachAdoption = async (): Promise<void> => {
      if (adoption?.transitioned !== true || !isOwnAttached(bound, authority)) return;
      if (await deps.adoptionState(bound).catch(() => 'pending') === 'settled') return;
      await compensateSessionTurnAdoption(bound, deps.release, now);
    };

    // The confirmation is asynchronous and the answer depends on it, so the generation is read only
    // once it has settled — on the happy path, on a fault and on a timeout alike: a cutover that
    // lands inside that read can no longer leave this lease naming a retired generation. A faulting
    // confirmation is a classified refusal with an audit record, never an unhandled host fault, and
    // the adoption it could not confirm is detached again instead of left half-bound.
    let confirmed: SessionWorkspaceBinding | null = null;
    let confirmationFaulted = false;
    try {
      confirmed = await deps.binding(sessionId);
    } catch {
      confirmationFaulted = true;
    }
    const served = deps.generation();
    if (confirmationFaulted) {
      await detachAdoption();
      record('refused', refusal('binding_refused',
        served ? { ...authority, generationId: served.generationId } : authority));
      return c.json({ error: 'session_turn_unavailable' }, 503);
    }
    if (!served || served.status !== 'active') {
      await detachAdoption();
      record('refused', refusal('generation_stale', authority));
      return c.json({ error: 'session_turn_unavailable' }, 503);
    }
    if (served.generationId !== entryGenerationId) {
      await detachAdoption();
      record('refused', refusal('binding_refused', { ...authority, generationId: served.generationId }));
      return c.json({ error: 'session_turn_conflict' }, 409);
    }
    // Ownership is re-proved on the binding that actually landed: a writer that rebound the session
    // to another principal (or another workspace) must not hand this caller a lease on it.
    if (!isOwnAttached(confirmed, authority) || !isOwnAttached(bound, authority)) {
      await detachAdoption();
      record('refused', refusal('binding_refused', { ...authority, generationId: served.generationId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    // The state is then the one this request wrote: a lost write is a conflict, not authority.
    const renewedAt = Date.parse(confirmed.updatedAt);
    if (!hasSameBindingIdentity(confirmed, bound) || confirmed.updatedAt !== bound.updatedAt
      || !Number.isFinite(renewedAt) || renewedAt < Date.parse(served.createdAt)) {
      await detachAdoption();
      record('refused', refusal('binding_refused', { ...authority, generationId: served.generationId }));
      return c.json({ error: 'session_turn_conflict' }, 409);
    }

    if (adoption) {
      // Settlement is synchronous with the final generation fence: the store evaluates the fence
      // again after the last write it can still refuse and keeps the marker when it fails, so a
      // cutover inside settlement refuses this lease while its adoption stays recoverable.
      const fence = (): boolean => {
        const current = deps.generation();
        return !!current && current.status === 'active' && current.generationId === entryGenerationId;
      };
      let settlement: SessionTurnSettleOutcome | SessionTurnAdoptionState | 'unresolved';
      try {
        settlement = await deps.settle({ binding: bound, transitioned: adoption.transitioned, fence });
      } catch {
        // A settlement whose commit acknowledgement was lost is resolved against persisted state:
        // a committed settlement reads back as settled and is answered, a surviving marker reads
        // back as pending and is refused, never the other way round.
        settlement = await deps.adoptionState(bound).catch(() => 'unresolved' as const);
      }
      if (settlement !== 'settled') {
        await detachAdoption();
        const refusedGeneration = deps.generation();
        record('refused', refusal(settlement === 'stale_generation' ? 'generation_stale' : 'binding_refused',
          refusedGeneration ? { ...authority, generationId: refusedGeneration.generationId } : authority));
        if (settlement === 'superseded') return c.json({ error: 'session_turn_conflict' }, 409);
        if (settlement === 'stale_generation' && refusedGeneration?.status === 'active') {
          return c.json({ error: 'session_turn_conflict' }, 409);
        }
        return c.json({ error: 'session_turn_unavailable' }, 503);
      }
    }

    // The settlement is the last asynchronous boundary of the success path: the generation is read
    // once more, synchronously, so the answer never names a generation that retired meanwhile. A
    // settled adoption is left attached — it is the caller's binding, not a pending recovery.
    const answered = deps.generation();
    if (!answered || answered.status !== 'active' || answered.generationId !== entryGenerationId) {
      record('refused', refusal('generation_stale', authority));
      return c.json({ error: 'session_turn_unavailable' }, 503);
    }

    record('accepted', { ...authority, generationId: served.generationId, sessionId: confirmed.sessionId,
      tenantId: confirmed.tenantId, workspaceId: confirmed.workspaceId });
    return c.json({
      bindingVersion: confirmed.version,
      generationId: served.generationId,
      lease: { expiresAt: new Date(renewedAt + leaseSeconds * 1000).toISOString(), ttlSeconds: leaseSeconds },
      sessionId: confirmed.sessionId,
      tenantId: confirmed.tenantId,
      workspaceId: confirmed.workspaceId,
    }, 200);
  };

  /**
   * `stp --continue` / `stp --resume` need the workspace sessions the caller may resume, most
   * recently active first. A read token suffices: listing grants no authority by itself.
   */
  const sessions: Handler = async (c) => {
    const record = recorder('sessions', c.req.header('x-request-id') ?? undefined);
    const parsed = sessionsQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'invalid_session_turn' }, 400);
    const { workspaceId } = parsed.data;
    const limit = Math.min(MAX_SESSION_LIST_LIMIT, parsed.data.limit ?? DEFAULT_SESSION_LIST_LIMIT);

    const principal = await deps.verify(c.req.raw);
    if (!principal) {
      record('refused', refusal('token_refused', { workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    if (!principal.scopes.includes(SESSION_TURN_SCOPES.read)) {
      record('refused', refusal('scope_refused', { principalId: principal.principalId, workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    const membership = await deps.membership(id(principal.principalId), workspaceId);
    if (!membership) {
      record('refused', refusal('non_member', { principalId: principal.principalId, workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    if (!await deps.workspaceAccess(id(principal.principalId), workspaceId)) {
      record('refused', refusal('workspace_refused', { principalId: principal.principalId,
        tenantId: membership.tenantId, workspaceId }));
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }

    const listed = await deps.list({
      limit,
      principalId: principal.principalId,
      tenantId: membership.tenantId,
      workspaceId,
    });
    record('accepted', { principalId: principal.principalId, tenantId: membership.tenantId, workspaceId });
    return c.json({ sessions: listed, workspaceId }, 200);
  };

  return { lease, sessions };
};
