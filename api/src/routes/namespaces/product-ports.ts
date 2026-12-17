import { and, eq, isNull } from 'drizzle-orm';
import { workspaces } from '../../db/schema';
import { logger } from '../../logger';
import { loadAppRegistrationsFromEnv, projectAppInstance } from '../../services/artifacts/app-registration';
import { bindCmAppDatabase, runCmIdentityRead } from '../../services/identity/cm-transaction';
import { displayNameForSlug, type ProductCatalogApp } from '../../services/product/apps-catalog';
import { productBackendStates } from '../../services/product/doctor';
import { freshnessUnsupported } from '../../services/product/freshness';
import { productServerSnapshot } from '../../services/product/server-snapshot';
import { resolveSessionTokenSecret } from '../auth/oauth';
import { createProductAuthenticator } from './product-auth';
import type { ProductRouterPorts } from './product';

export const productCatalogApps = (): readonly ProductCatalogApp[] => {
  const { loaded, refused } = loadAppRegistrationsFromEnv();
  // A negative index means the registration document itself could not be read.
  if (refused.some(row => row.index < 0)) throw new Error('Invalid application registration document');
  if (refused.length) logger.warn({ refused }, 'Skipping invalid application registrations');
  return loaded.map(registration => {
    const instance = projectAppInstance(registration);
    return {
      appInstanceId: instance.id,
      appSlug: registration.appSlug,
      displayName: displayNameForSlug(registration.appSlug),
      environment: registration.environment,
      controlEnvironment: instance.controlEnvironment,
      // The per-app MCP route currently advertises tools but refuses execution.
      availability: 'unsupported',
      unsupportedReason: process.env.CM_PER_APP_MCP_ENABLED === '1' ? 'tool_not_wired' : 'per_app_mcp_disabled',
      mcpResource: registration.mcp.resource,
      webUrl: registration.viewAddress?.appOrigin ?? null,
      capabilities: [...registration.profile.selectedCapabilities],
      freshness: freshnessUnsupported('capability_disabled'),
      tenantId: instance.tenantId,
      workspaceId: instance.workspaceId,
    };
  });
};

export const productRouterPorts = (): ProductRouterPorts => ({
  authenticate: (request, scopes) => createProductAuthenticator().authenticate(request, scopes),
  // OAuth carries the immutable tenant slug. CM stores memberships by registry id.
  tenant: (sub, tid) => runCmIdentityRead(async ({ stores }) => {
    const tenant = await stores.tenants.findTenantBySlug(tid);
    if (tenant?.status !== 'active') return null;
    const member = await stores.memberships.findApprovedMembership(sub, tenant.tenantId);
    return member ? tenant.tenantId : null;
  }),
  role: (sub, workspaceId, tenantId) => runCmIdentityRead(async tx => {
    const workspace = await tx.stores.workspaces.findWorkspace(workspaceId);
    if (workspace?.tenantId !== tenantId) return null;
    const member = await tx.stores.workspaceMembers.findWorkspaceMember(workspaceId, sub);
    if (!member) return null;
    const [visible] = await bindCmAppDatabase(tx).select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.hiddenAt)));
    return visible ? member.role : null;
  }),
  server: productServerSnapshot,
  backends: () => productBackendStates(process.env),
  freshness: () => freshnessUnsupported(process.env.LIVE_GIT_ENABLED === '1'
    ? 'gl6_storage_pending' : 'capability_disabled'),
  apps: productCatalogApps,
  cursorSecret: resolveSessionTokenSecret(),
});
