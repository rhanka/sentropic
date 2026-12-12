import {
  sessionTurnPaths,
  type SessionTurnAuthority,
  type SessionTurnRoutePorts,
  type SessionWorkspaceBinding,
} from '@sentropic/cluster-mesh';
import { createMcpAuth, type McpAuth } from '@sentropic/mcp-auth';
import type { TokenKeySource } from '@sentropic/oauth-verify';

/**
 * The pilot credential: a short-lived Bearer access token minted by the existing IdP, scoped to the
 * turn resource and to one of two scopes. `submit` also stops its own turn (`cancel`); `read` only
 * follows a turn and lists sessions. DPoP arrives in a later hardening lot.
 */
export const SESSION_TURN_RESOURCE_PATH = '/api/v1/auth/session/turn/v1';
export const SESSION_TURN_SCOPES = { submit: 'session:turn:submit', read: 'session:turn:read' } as const;

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/u, '');

/**
 * The one RFC 8707 resource this deployment registers for `stp`, resolved from trusted deployment
 * configuration only. Registration (`oauth-client-seed.ts`) and verification both call this, so the
 * audience is pinned by the deployment: a request origin can never select or borrow another one.
 */
export const sessionTurnResource = (): string => {
  const configured = process.env.SESSION_TURN_RESOURCE_URI;
  if (configured) return trimTrailingSlash(configured);
  const base = process.env.OAUTH_ISSUER_URL ?? process.env.API_BASE_URL
    ?? `http://localhost:${process.env.PORT ?? process.env.API_PORT ?? 8787}`;
  return trimTrailingSlash(base) + SESSION_TURN_RESOURCE_PATH;
};

export type SessionTurnRefusalCode = 'path_refused' | 'token_refused' | 'scope_refused' | 'non_member'
  | 'workspace_refused' | 'binding_refused' | 'generation_stale' | 'lease_expired';

/** One record per authorization decision. It never carries the token, the task or any payload byte. */
export interface SessionTurnAuthorizeRecord {
  readonly event: 'session.turn.authorize';
  readonly outcome: 'accepted' | 'refused';
  readonly reasonCode?: SessionTurnRefusalCode;
  readonly requestId?: string;
  readonly operation?: string;
  readonly principalId?: string;
  readonly tenantId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly generationId?: string;
  readonly turnId?: string;
  readonly tokenJti?: string;
  readonly latencyMs: number;
}

export interface SessionTurnAuthorizerInput {
  /** The IdP issuer the tokens are minted by. */
  readonly issuer: string;
  /** The turn resource; defaults to the deployment-registered value. Never request-derived. */
  readonly resource?: string;
  /** The existing verification key source (`fromJwksPort(createJwksAdapter())` in production). */
  readonly keySource: TokenKeySource;
  /** Active workspace membership; the returned tenant is authoritative, never a request field. */
  readonly membership: (principalId: string, workspaceId: string) => Promise<{ tenantId: string } | null>;
  /**
   * The workspace access policy, not tenant membership alone: a role on THIS workspace. Every turn
   * operation and both pilot endpoints answer through it, so the five operations cannot disagree.
   */
  readonly workspaceAccess: (principalId: string, workspaceId: string) => Promise<boolean>;
  readonly binding: (sessionId: string) => Promise<SessionWorkspaceBinding | null>;
  /** The generation this host currently serves, with the instant it started serving it. */
  readonly generation: () => { generationId: string; status: string; createdAt: string };
  /** Lease lifetime anchored on the binding write, in seconds. */
  readonly leaseSeconds?: number;
  readonly now?: () => number;
  /** One record per decision. Required: an authorizer that cannot audit cannot authorize. */
  readonly audit: (record: SessionTurnAuthorizeRecord) => void;
}

type TurnAddress = Parameters<SessionTurnRoutePorts['cancel']>[0];

const operationOf = (pathname: string): keyof typeof sessionTurnPaths | undefined => {
  if (pathname.split('/').some(segment => segment === '.' || segment === '..')) return undefined;
  return (Object.keys(sessionTurnPaths) as (keyof typeof sessionTurnPaths)[])
    .find(operation => pathname.endsWith(sessionTurnPaths[operation]));
};

const requiredScope = (operation: keyof typeof sessionTurnPaths): string =>
  operation === 'stream' ? SESSION_TURN_SCOPES.read : SESSION_TURN_SCOPES.submit;

/** What the pilot endpoints need from a token: who the caller is and what it may do. */
export interface SessionTurnTokenVerifier {
  verify(request: Request): Promise<{ principalId: string; scopes: string[]; tokenJti?: string } | null>;
}

/**
 * The turn resource verifier, shared by the turn authorizer and the pilot endpoints so both enforce
 * the same audience, issuer and key source. Construction does no IO; the key source stays lazy.
 */
export function createSessionTurnTokenVerifier(input: {
  readonly issuer: string;
  readonly keySource: TokenKeySource;
  readonly resource?: string;
}): SessionTurnTokenVerifier {
  // One resource per deployment, so one verifier: the audience is never selected per request.
  const resource = input.resource ?? sessionTurnResource();
  let verifier: McpAuth | undefined;
  return {
    async verify(request) {
      try {
        verifier ??= createMcpAuth({
          resource,
          authorizationServers: [input.issuer],
          keySource: input.keySource,
          scopesSupported: [SESSION_TURN_SCOPES.submit, SESSION_TURN_SCOPES.read],
          // The tenant comes from membership; a token claim never selects it.
          requireTid: false,
        });
        const verified = await verifier.verify(request);
        return {
          principalId: verified.sub,
          scopes: [...verified.scopes],
          tokenJti: typeof verified.claims.jti === "string" ? verified.claims.jti : undefined,
        };
      } catch {
        // A missing, expired, forged or wrong-audience token is one refusal: no oracle for the caller.
        return null;
      }
    },
  };
}

export function createSessionTurnAuthorizer(input: SessionTurnAuthorizerInput): { authorize: SessionTurnRoutePorts['authorize'] } {
  const now = input.now ?? Date.now;
  const leaseSeconds = input.leaseSeconds ?? 1800;
  const tokens = createSessionTurnTokenVerifier(input);

  const authorize: SessionTurnRoutePorts['authorize'] = async (request, turn: TurnAddress) => {
    const startedAt = now();
    const requestId = request.headers.get('x-request-id') ?? undefined;
    const operation = operationOf(new URL(request.url).pathname);
    const refuse = (reasonCode: SessionTurnRefusalCode, detail: Partial<SessionTurnAuthorizeRecord> = {}): null => {
      input.audit({ event: 'session.turn.authorize', outcome: 'refused', reasonCode, requestId, operation,
        sessionId: turn.sessionId, turnId: turn.turnId, ...detail, latencyMs: now() - startedAt });
      return null;
    };

    if (!operation) return refuse('path_refused');
    const verified = await tokens.verify(request);
    if (!verified) return refuse('token_refused');
    const principal = {
      principalId: verified.principalId,
      tokenJti: verified.tokenJti,
    };
    if (!verified.scopes.includes(requiredScope(operation))) return refuse('scope_refused', principal);
    const membership = await input.membership(verified.principalId, turn.workspaceId);
    if (!membership) return refuse('non_member', principal);
    const tenant = { ...principal, tenantId: membership.tenantId, workspaceId: turn.workspaceId };
    // Tenant membership is not workspace authorization: the caller needs a role on the workspace.
    if (!await input.workspaceAccess(verified.principalId, turn.workspaceId)) {
      return refuse('workspace_refused', tenant);
    }
    const session = await input.binding(turn.sessionId);
    if (!session || session.status !== 'attached' || session.sessionId !== turn.sessionId
      || session.workspaceId !== turn.workspaceId || session.tenantId !== membership.tenantId
      || session.principalId !== verified.principalId) return refuse('binding_refused', tenant);
    const generation = input.generation();
    const renewedAt = Date.parse(session.updatedAt);
    const generationStartedAt = Date.parse(generation.createdAt);
    const detail = { ...tenant, generationId: turn.generationId };
    if (generation.status !== 'active' || generation.generationId !== turn.generationId) {
      return refuse('generation_stale', detail);
    }
    // The binding write is the persisted lease authority, and it only counts for the generation it
    // was renewed in: a renewal made before this generation started is stale until renewed again.
    if (!Number.isFinite(renewedAt) || !Number.isFinite(generationStartedAt)
      || renewedAt < generationStartedAt) return refuse('generation_stale', detail);
    const expiresAt = renewedAt + leaseSeconds * 1000;
    if (expiresAt <= now()) return refuse('lease_expired', detail);
    input.audit({ event: 'session.turn.authorize', outcome: 'accepted', requestId, operation, ...detail,
      sessionId: turn.sessionId, turnId: turn.turnId, latencyMs: now() - startedAt });
    return {
      tenantId: membership.tenantId,
      context: {
        generationId: turn.generationId,
        principal: { principalId: verified.principalId },
        workspace: { workspaceId: turn.workspaceId },
      },
      binding: session,
      generation: { generationId: generation.generationId, status: 'active' },
      // The lease names the generation that granted it, never the generation the caller claimed.
      lease: { sessionRef: { sessionId: turn.sessionId }, generationId: generation.generationId, expiresAt },
    };
  };
  return { authorize };
}
