import { loadAppRegistrationsFromEnv, projectAppInstance } from '../../services/artifacts/app-registration';
import { runCmIdentityRead } from '../../services/identity/cm-transaction';
import { displayNameForSlug, type ProductCatalogApp } from '../../services/product/apps-catalog';
import { productBackendStates } from '../../services/product/doctor';
import { freshnessUnsupported } from '../../services/product/freshness';
import { productServerSnapshot } from '../../services/product/server-snapshot';
import { resolveSessionTokenSecret } from '../auth/oauth';
import { createProductAuthenticator } from './product-auth';
import type { ProductRouterPorts } from './product';

export const productCatalogApps = (): readonly ProductCatalogApp[] => {
  const { loaded, refused } = loadAppRegistrationsFromEnv();
  if (refused.length) throw new Error('Invalid application registration');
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
  role: (sub, workspaceId, tenantId) => runCmIdentityRead(async ({ stores }) => {
    const workspace = await stores.workspaces.findWorkspace(workspaceId);
    if (workspace?.tenantId !== tenantId) return null;
    return (await stores.workspaceMembers.findWorkspaceMember(workspaceId, sub))?.role ?? null;
  }),
  server: productServerSnapshot,
  backends: () => productBackendStates(process.env),
  freshness: () => freshnessUnsupported(process.env.LIVE_GIT_ENABLED === '1'
    ? 'gl6_storage_pending' : 'capability_disabled'),
  apps: productCatalogApps,
  cursorSecret: resolveSessionTokenSecret(),
});
