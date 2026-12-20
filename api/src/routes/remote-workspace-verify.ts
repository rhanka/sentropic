import { createRequireServiceAuth, type ServiceAuthPorts } from '@sentropic/mcp-auth/hono';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { logger } from '../logger';
import {
  verifyRemoteWorkspaceAccess,
  type VerifiedWorkspaceAccess,
} from '../services/cluster-mesh/workspace-authority';
import { getSentropicOAuthPorts, resolveOAuthServiceIssuer, resolveOAuthServiceResource } from './auth/oauth';

export const REMOTE_WORKSPACE_VERIFY_SCOPE = 'remote:workspace-verify';

export type RemoteWorkspaceVerifyAllowlist = Readonly<Record<string, readonly string[]>>;

const paramPattern = /^[^\s\x00-\x1f\x7f]+$/u;

export function parseRemoteWorkspaceVerifyAllowlist(
  raw: string | undefined,
): RemoteWorkspaceVerifyAllowlist | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.error('remote workspace verify client allowlist is invalid JSON; denying requests');
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const result: Record<string, readonly string[]> = {};
  for (const [clientId, value] of Object.entries(parsed)) {
    if (!paramPattern.test(clientId) || !Array.isArray(value)) continue;
    const tenants = value.filter((item): item is string => typeof item === 'string' && paramPattern.test(item));
    if (tenants.length > 0) result[clientId] = Object.freeze(tenants);
  }
  return Object.freeze(result);
}

const buildServiceAuthPorts = (): ServiceAuthPorts => {
  const ports = getSentropicOAuthPorts();
  return {
    clock: ports.clock,
    dpopReplay: { recordDpopJti: ports.oauthStateStore.recordDpopJti },
    jwks: ports.jwks,
  };
};

export const requireRemoteWorkspaceVerify: MiddlewareHandler = (c: Context, next: () => Promise<void>) =>
  createRequireServiceAuth({
    issuer: resolveOAuthServiceIssuer(c.req.raw),
    ports: buildServiceAuthPorts(),
    requiredScopes: [REMOTE_WORKSPACE_VERIFY_SCOPE],
    resource: resolveOAuthServiceResource(c.req.raw),
  })(c, next);

export interface RemoteWorkspaceVerifyRouterOptions {
  readonly guard?: MiddlewareHandler;
  readonly verify?: (input: {
    readonly principalId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
  }) => Promise<VerifiedWorkspaceAccess | null>;
  readonly allowlist?: RemoteWorkspaceVerifyAllowlist | null;
}

/**
 * Service-authenticated, tenant-bound Remote workspace verification endpoint.
 * Mounted at `/api/v1` so it serves `GET /api/v1/workspaces/:id/remote-verify`
 * without altering the user-facing `/workspaces` namespace or author fence.
 */
export function createRemoteWorkspaceVerifyRouter(
  options: RemoteWorkspaceVerifyRouterOptions = {},
): Hono {
  const router = new Hono();
  const guard = options.guard ?? requireRemoteWorkspaceVerify;
  const verify = options.verify ?? verifyRemoteWorkspaceAccess;

  router.get('/workspaces/:id/remote-verify', guard, async (c) => {
    c.header('Cache-Control', 'no-store');
    const workspaceId = c.req.param('id') ?? '';
    const principalId = c.req.query('principalId') ?? '';
    const tenantId = c.req.query('tenantId') ?? '';
    if (!paramPattern.test(workspaceId) || !paramPattern.test(principalId) || !paramPattern.test(tenantId)) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    const client = c.get('serviceClient') as { clientId?: unknown } | undefined;
    const clientId = typeof client?.clientId === 'string' ? client.clientId : '';
    if (!clientId) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const allowlist = options.allowlist !== undefined
      ? options.allowlist
      : parseRemoteWorkspaceVerifyAllowlist(process.env.REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON);
    const allowedTenants = allowlist?.[clientId];
    if (!allowedTenants || (!allowedTenants.includes('*') && !allowedTenants.includes(tenantId))) {
      return c.json({ error: 'forbidden_tenant' }, 403);
    }

    let verified: VerifiedWorkspaceAccess | null;
    try {
      verified = await verify({ principalId, tenantId, workspaceId });
    } catch {
      logger.error({ path: '/api/v1/workspaces/:id/remote-verify' }, 'remote workspace verification failed');
      return c.json({ error: 'authority_unavailable' }, 503);
    }
    if (!verified || verified.workspaceId !== workspaceId) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ workspaceId: verified.workspaceId, name: verified.name }, 200);
  });

  return router;
}
