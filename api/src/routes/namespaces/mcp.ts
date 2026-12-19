import {
  createMcpAuth,
  McpAuthError,
  legacyProtectedResourceMetadataPath,
  MCP_SCOPES,
  PROTECTED_RESOURCE_METADATA_PATH,
  protectedResourceMetadataPath,
  type McpAuth,
} from '@sentropic/mcp-auth';
import { getMcpAuthContext, mcpAuthRoutes, requireMcpAuth } from '@sentropic/mcp-auth/hono';
import {
  createMcpSupervisor,
  createClusterMeshModules,
  type ClusterMeshHonoNamespaceModule,
} from '@sentropic/cluster-mesh';
import type {
  McpConnectorPort,
  McpHonoOptions,
  McpInvocation,
} from '#mcp-platform-hono';
import { loadMcpPlatformHono } from '@sentropic/cluster-mesh/loaders/mcp';
import { Hono } from 'hono';
import { fromJwksPort } from '@sentropic/oauth-verify';

import { env } from '../../config/env';
import { createJwksAdapter } from '../../services/auth/jwks-adapter';
import { createGmailConnectorHost } from '../../services/connector-host/gmail';
import { createGoogleConnectorHost } from '../../services/connector-host/google-drive';
import { getWorkspaceRole, resolveDefaultWorkspaceId } from '../../services/workspace-access';
import { clusterMeshAdapter } from '../../services/cluster-mesh-adapter';
import { resolveOAuthIssuer } from '../auth/oauth';
import { productArtifactTransport, productWorkspaceDirectory } from '../../services/artifacts/instance';
import { createMcpHostTransportDispatcher } from '../../services/artifacts/transport';
import { PRODUCT_PROVIDER_ID, createProductMcpRunner } from '../../services/mcp/product-provider';
import { createProductGit } from './product-git';
import { productRouterPorts } from './product-ports';
import { artifactCredential } from '../../services/artifacts/credentials';
import { createConnectorAdmission, resolveMemberWorkspace, type WorkspaceMembershipPorts } from '../../services/mcp/client-policy';
import { createRegistryDispatchRouter } from '../../services/mcp/registry-dispatch';

await productArtifactTransport.ready;
const { createMcpPlatformHono } = await loadMcpPlatformHono(createClusterMeshModules());

const isEnabled = (): boolean => {
  const flag = process.env.MCP_RESOURCE_SERVER_ENABLED ?? env.MCP_RESOURCE_SERVER_ENABLED;
  return flag === 'true' || flag === '1';
};

let cachedMcp: McpAuth | null = null;

const resolveMcpResource = (request?: Request): string => {
  const issuer = resolveOAuthIssuer(request);
  return env.MCP_RESOURCE_URI ?? `${issuer}/api/v1/mcp`;
};

const productMcpResource = resolveMcpResource();
export const MCP_PATHS = [
  '/*',
  protectedResourceMetadataPath(productMcpResource),
  PROTECTED_RESOURCE_METADATA_PATH,
  legacyProtectedResourceMetadataPath(productMcpResource),
  '/invoke',
  '/resources/read',
  '/',
] as const;

const getMcpAuth = (request?: Request): McpAuth => {
  if (cachedMcp) return cachedMcp;
  const issuer = resolveOAuthIssuer(request);
  const resource = resolveMcpResource(request);
  cachedMcp = createMcpAuth({
    resource,
    authorizationServers: [env.MCP_AUTHORIZATION_SERVER_URL ?? issuer],
    keySource: fromJwksPort(createJwksAdapter()),
    scopesSupported: [MCP_SCOPES.DISCOVER, MCP_SCOPES.RESOURCES_READ, MCP_SCOPES.TOOLS_INVOKE],
  });
  return cachedMcp;
};

const createAuthPort = (): McpHonoOptions['auth'] => {
  const auth = getMcpAuth();
  return {
    routes: mcpAuthRoutes(auth),
    require: (requiredScopes) => requireMcpAuth(auth, { requiredScopes }),
    context: (c) => {
      const value = getMcpAuthContext(c);
      return {
        sub: value.sub,
        clientId: value.clientId,
        tid: value.tid,
        scopes: value.scopes,
      };
    },
    scopes: {
      discover: MCP_SCOPES.DISCOVER,
      invoke: MCP_SCOPES.TOOLS_INVOKE,
      read: MCP_SCOPES.RESOURCES_READ,
    },
  };
};

const membershipPorts: WorkspaceMembershipPorts = {
  defaultWorkspaceId: resolveDefaultWorkspaceId,
  role: getWorkspaceRole,
};

// One identity contract for every MCP path (A4): sub and tid are required, and a refusal
// carries the same RFC 6750 challenge (WWW-Authenticate with resource_metadata).
const missingTenantError = () =>
  new McpAuthError(403, 'invalid_token', 'Tenant (tid) is required.');

const resolveDriver = async (request: McpInvocation) => {
  const member = await resolveMemberWorkspace(request.principal.sub, request.workspaceRef, membershipPorts);
  if (!member.ok) throw new Error('workspace_forbidden');
  const workspaceId = member.workspaceId;
  const sessionUser = { userId: request.principal.sub, workspaceId };
  const driver = request.connectorId === 'google-drive'
    ? createGoogleConnectorHost({ sessionUser })
    : createGmailConnectorHost({ sessionUser });
  return {
    driver,
    request: {
      sessionPrincipalSub: request.principal.sub,
      requestedWorkspaceRef: request.workspaceRef,
      connectorId: request.connectorId,
      capabilityRef: request.capabilityRef,
      input: request.input,
      hints: request.accountSelectorHint
        ? { accountSelectorHint: request.accountSelectorHint }
        : undefined,
    },
  };
};

const connector: McpConnectorPort = {
  async invoke(request) {
    const resolved = await resolveDriver(request);
    return resolved.driver.invoke(resolved.request);
  },
  async readResource(request) {
    const resolved = await resolveDriver(request);
    return resolved.driver.readResource(resolved.request);
  },
};

export const authorizeConnectorInvocation = createConnectorAdmission(
  membershipPorts,
  () => authorizeProductMcpInvocation(),
);

export const productMcpPorts = { createAuthPort, connector, isEnabled };

/**
 * One dispatcher above the compiled plan (CLI5 §2.4 C4): `sentropic.artifacts` keeps its own
 * transport, every other provider routes through its host runner. The memory port stays absent
 * until CLI5-4 attaches it, and the artifact host is gated inside the artifacts transport only —
 * so a product tool stays reachable while `APP_ARTIFACT_HOST_ENABLED` is off.
 */
const productMcpDispatcher = createMcpHostTransportDispatcher({
  registry: productArtifactTransport.ready,
  artifacts: productArtifactTransport,
  providers: {
    [PRODUCT_PROVIDER_ID]: createProductMcpRunner(productRouterPorts(), createProductGit),
  },
});

const AUTHOR = 'cluster-mesh-mcp-module';
const control = clusterMeshAdapter.mcpControl;
if (!control) throw new Error('cluster mesh MCP control is not configured');
const supervisor = createMcpSupervisor({ store: control.store });
let activation: Promise<void> | undefined;

const ensureAuthor = async (): Promise<boolean> => {
  const key = { compositionRoot: 'product' as const, namespace: '/mcp' as const };
  let record = await control.cutovers.find(key);
  if (!record || record.status === 'shadow') {
    activation ??= (async () => {
      const evidence = {
        strategy: 'pre-deletion-shadow-suite',
        prmReadIntentRef: 'api/tests/api/mcp-resource-server.test.ts',
        deterministicProtocolRef: 'packages/mcp-platform/tests/hono.test.ts',
        providerEffectsDuplicated: false,
      };
      const shadow = {
        ...key,
        selectedGenerationId: control.runtime.generation.generationId,
        previousGenerationId: 'legacy-api-mcp-v1',
        activeAuthor: AUTHOR,
        status: 'shadow' as const,
        shadowComparison: evidence,
        rollbackCheckpoint: { generationId: 'legacy-api-mcp-v1', activeAuthor: 'legacy-api-mcp' },
      };
      await control.cutovers.activate(shadow);
      await control.cutovers.activate({
        ...shadow,
        status: 'active',
        activatedAt: new Date().toISOString(),
      });
    })().finally(() => { activation = undefined; });
    await activation;
    record = await control.cutovers.find(key);
  }
  return record?.status === 'active'
    && record.activeAuthor === AUTHOR
    && record.selectedGenerationId === control.runtime.generation.generationId;
};

const ensureSupervisor = async () => {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
  await control.store.saveGeneration({
    generationId: control.runtime.generation.generationId,
    status: 'active',
    supervisorRef: control.supervisorRef,
    supervisorLeaseExpiresAt: leaseExpiresAt,
    maxConcurrent: control.runtime.admission.maxConcurrent,
    poolSize: control.runtime.generation.config.capacity.poolSize,
  });
  const registered = await supervisor.register({
    serverId: control.serverId,
    generationId: control.runtime.generation.generationId,
    supervisorRef: control.supervisorRef,
    leaseExpiresAt,
  });
  if (!registered.ok) return registered;
  return supervisor.authorize(control.runtime.generation.generationId, control.supervisorRef);
};

export const authorizeProductMcpInvocation = async () => {
  try {
    if (!await ensureAuthor()) return { allowed: false as const, reason: 'wrong_author', status: 503 as const };
    const registration = await ensureSupervisor();
    return registration.ok ? { allowed: true as const }
      : { allowed: false as const, reason: registration.reason, status: 503 as const };
  } catch { return { allowed: false as const, reason: 'mcp_control_unavailable', status: 503 as const }; }
};

export const productMcpModule: ClusterMeshHonoNamespaceModule = {
  namespace: '/mcp',
  enabled: true,
  createRouter() {
    const router = new Hono();
    router.route('/', createRegistryDispatchRouter({
      transport: async () => productMcpDispatcher,
      enabled: isEnabled,
      authorize: authorizeProductMcpInvocation,
      workspaces: productWorkspaceDirectory,
      async authenticate(context, scopes, requestedWorkspace, options) {
        const auth = getMcpAuth();
        try {
          const verified = await auth.verify(context.req.raw, { requiredScopes: scopes });
          const jti = verified.claims.jti;
          if (!verified.sub || !verified.tid) return auth.challenge(missingTenantError());
          if (typeof jti !== 'string' || !jti) {
            return auth.challenge(new McpAuthError(403, 'invalid_token', 'Token identifier (jti) is required.'));
          }
          const requested = requestedWorkspace ?? context.req.query('workspace_id');
          if (options?.allowNoWorkspace && !requested) {
            // A workspace-optional tool runs tenant-wide: no default workspace is substituted and a
            // member with zero workspaces is not refused.
            return { workspaceId: '', scopes: verified.scopes, identity: {
              subject: verified.sub, tenantId: verified.tid, clientId: verified.clientId,
              credentialId: artifactCredential('oauth', jti, verified.jkt, scopes),
            } };
          }
          const member = await resolveMemberWorkspace(
            verified.sub, requested, membershipPorts);
          if (!member.ok) return context.json({ error: 'access_denied' }, 403);
          return { workspaceId: member.workspaceId, scopes: verified.scopes, identity: {
            subject: verified.sub, tenantId: verified.tid, clientId: verified.clientId,
            credentialId: artifactCredential('oauth', jti, verified.jkt, scopes),
          } };
        } catch (error) { return auth.challenge(error); }
      },
    }));
    router.route('/', createMcpPlatformHono({
      auth: createAuthPort(),
      connector,
      enabled: isEnabled,
      invocation: {
        authorize: authorizeConnectorInvocation,
      },
    }));
    return router;
  },
};
