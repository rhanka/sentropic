import type { Handler } from 'hono';
import { z } from 'zod';

import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import { SESSION_TURN_SCOPES } from '../../services/chat/session-turn-authorizer';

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
  }): Promise<SessionWorkspaceBinding>;
  /** Version-bumping renewal of `updatedAt`, the anchor of the derived lease. */
  renew(current: SessionWorkspaceBinding, next: SessionWorkspaceBinding): Promise<boolean>;
  generation(): { generationId: string; status: string } | undefined;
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

  const lease: Handler = async (c) => {
    const parsed = leaseRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_session_turn' }, 400);
    const { sessionId, workspaceId } = parsed.data;

    const principal = await deps.verify(c.req.raw);
    if (!principal) return c.json({ error: 'session_turn_authority_refused' }, 403);
    if (!principal.scopes.includes(SESSION_TURN_SCOPES.submit)) {
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    const membership = await deps.membership(id(principal.principalId), workspaceId);
    if (!membership) return c.json({ error: 'session_turn_authority_refused' }, 403);
    if (!await deps.workspaceAccess(id(principal.principalId), workspaceId)) {
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }

    // A lease is only meaningful on the generation this host serves: the client re-leases after a
    // cutover instead of resuming a turn the new generation cannot claim.
    const generation = deps.generation();
    if (!generation || generation.status !== 'active') {
      return c.json({ error: 'session_turn_unavailable' }, 503);
    }

    const existing = await deps.binding(sessionId);
    let bound: SessionWorkspaceBinding;
    if (!existing) {
      bound = await deps.attach({
        principalId: principal.principalId,
        sessionId,
        tenantId: membership.tenantId,
        workspaceId,
      });
    } else {
      // One uniform refusal for a foreign tenant and a foreign principal: no existence oracle.
      if (existing.tenantId !== membership.tenantId || existing.principalId !== principal.principalId) {
        return c.json({ error: 'session_turn_authority_refused' }, 403);
      }
      if (existing.status !== 'attached') {
        // `ended` keeps its workspace history and `detached` is re-attached, never re-leased here.
        if (existing.status === 'detached' && existing.workspaceId === workspaceId) {
          bound = await deps.attach({
            principalId: principal.principalId,
            sessionId,
            tenantId: membership.tenantId,
            workspaceId,
          });
        } else {
          return c.json({ error: 'session_turn_conflict' }, 409);
        }
      } else if (existing.workspaceId !== workspaceId) {
        return c.json({ error: 'session_turn_conflict' }, 409);
      } else {
        const next: SessionWorkspaceBinding = {
          ...existing,
          updatedAt: new Date(now()).toISOString(),
          version: existing.version + 1,
        };
        if (!await deps.renew(existing, next)) return c.json({ error: 'session_turn_conflict' }, 409);
        bound = next;
      }
    }

    return c.json({
      bindingVersion: bound.version,
      generationId: generation.generationId,
      lease: { expiresAt: new Date(Date.parse(bound.updatedAt) + leaseSeconds * 1000).toISOString(), ttlSeconds: leaseSeconds },
      sessionId: bound.sessionId,
      tenantId: bound.tenantId,
      workspaceId: bound.workspaceId,
    }, 200);
  };

  /**
   * `stp --continue` / `stp --resume` need the workspace sessions the caller may resume, most
   * recently active first. A read token suffices: listing grants no authority by itself.
   */
  const sessions: Handler = async (c) => {
    const parsed = sessionsQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'invalid_session_turn' }, 400);
    const { workspaceId } = parsed.data;
    const limit = Math.min(MAX_SESSION_LIST_LIMIT, parsed.data.limit ?? DEFAULT_SESSION_LIST_LIMIT);

    const principal = await deps.verify(c.req.raw);
    if (!principal) return c.json({ error: 'session_turn_authority_refused' }, 403);
    if (!principal.scopes.includes(SESSION_TURN_SCOPES.read)) {
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    const membership = await deps.membership(id(principal.principalId), workspaceId);
    if (!membership) return c.json({ error: 'session_turn_authority_refused' }, 403);
    if (!await deps.workspaceAccess(id(principal.principalId), workspaceId)) {
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }

    const listed = await deps.list({
      limit,
      principalId: principal.principalId,
      tenantId: membership.tenantId,
      workspaceId,
    });
    return c.json({ sessions: listed, workspaceId }, 200);
  };

  return { lease, sessions };
};
