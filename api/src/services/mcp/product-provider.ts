import type { AppConnectorProviderAdapter, AppMcpProviderManifest, CapabilityTool } from '@sentropic/mcp-platform';
import { MCP_SCOPES } from '@sentropic/mcp-auth';
import { computeManifestDigest, type RegistryDefinition } from '@sentropic/cluster-mesh/mcp/registry';
import type { createProductGit, ProductGitOperation } from '../../routes/namespaces/product-git';
import { productErrorResponse } from '../product/envelope';
import { gitTools, gitToolSchemas } from './product-git-schemas';
import type { HostProviderRunner } from '../artifacts/transport';
import { createProductRead, type ProductReadPorts } from '../product/read';
import { PRODUCT_DOCTOR_INPUT, PRODUCT_DOCTOR_OUTPUT, PRODUCT_APPS_INPUT, PRODUCT_APPS_OUTPUT } from './product-schemas';
import { PRODUCT_PROVIDER_ID } from './cluster-registry';

export { PRODUCT_PROVIDER_ID } from './cluster-registry';
export const PRODUCT_CONNECTOR_ID = 'sentropic-product' as const;
export const PRODUCT_PROVIDER_VERSION = '1.0.0' as const;
export const PRODUCT_PROVIDER_DISPLAY_NAME = 'Sentropic Product' as const;
export const PRODUCT_DOCTOR_TOOL = 'product_doctor_status' as const;
export const PRODUCT_APPS_TOOL = 'product_apps_list' as const;
export const PRODUCT_TOOL_NAMES = [PRODUCT_DOCTOR_TOOL, PRODUCT_APPS_TOOL, ...gitTools.map(([name]) => name)] as const;
export type ProductToolName = (typeof PRODUCT_TOOL_NAMES)[number];

const REQUIRED_SCOPES = [MCP_SCOPES.TOOLS_INVOKE];
const GIT_READ_SCOPE = 'git:live:read';
const GIT_WRITE_SCOPE = 'git:live:write';
const GIT_READ_OPS = new Set<ProductGitOperation>([
  'list', 'status', 'slocSummary', 'slocSeries', 'slocPrs', 'slocPrDetail',
]);
const isGitRead = (operation: ProductGitOperation) => GIT_READ_OPS.has(operation);
const gitScope = (operation: ProductGitOperation) =>
  isGitRead(operation) ? GIT_READ_SCOPE : GIT_WRITE_SCOPE;
const REQUIRED_CLAIMS = ['sub', 'tid'];
const GATES = { requiresElicitation: false, requiresHumanConfirmation: false,
  requiresPrincipalGate: false } as const;
const IDEMPOTENCY = { required: false } as const;

const tool = (name: ProductToolName, description: string, inputSchema: unknown,
  outputSchema: unknown, write = false, requiredScopes: readonly string[] = REQUIRED_SCOPES): CapabilityTool => ({
    kind: 'tool',
    egress: 'internal',
    writeClass: write ? 'content-write' : 'read',
    name,
    description,
    requiredScopes: [...requiredScopes],
    requiredClaims: REQUIRED_CLAIMS,
    inputSchema,
    outputSchema,
    redactionClass: 'low',
    mutability: write ? 'state-transition' : 'read-only',
    mutatesExternalSystem: write,
    idempotency: IDEMPOTENCY,
    gates: GATES,
  });

export const createProductMcpManifest = (): AppMcpProviderManifest => ({
  appId: PRODUCT_CONNECTOR_ID,
  providerId: PRODUCT_PROVIDER_ID,
  version: PRODUCT_PROVIDER_VERSION,
  displayName: PRODUCT_PROVIDER_DISPLAY_NAME,
  resources: [],
  tools: [
    tool(PRODUCT_DOCTOR_TOOL,
      'Report the deployment doctor: identity, server generation, per-app checks and freshness.',
      PRODUCT_DOCTOR_INPUT, PRODUCT_DOCTOR_OUTPUT),
    tool(PRODUCT_APPS_TOOL,
      'List the member app catalog with availability, MCP resource and capabilities.',
      PRODUCT_APPS_INPUT, PRODUCT_APPS_OUTPUT),
    ...gitTools.map(([name, operation, description]) =>
      tool(name, description, ...gitToolSchemas(operation), !isGitRead(operation),
        [...REQUIRED_SCOPES, gitScope(operation)])),
  ],
  prompts: [],
  authz: { requiredClaims: [...REQUIRED_CLAIMS], scopes: [...REQUIRED_SCOPES, GIT_READ_SCOPE, GIT_WRITE_SCOPE],
    tenantResolution: 'sentropic-account' },
  audit: { eventKinds: ['invoke'], piiClass: 'low' },
  durability: {},
});

const EMPTY_TOOL_CONFIG = { type: 'object', properties: {}, additionalProperties: false } as const;

/**
 * Local, compile-only adapter: `sentropic.product` effects go through the host provider runner, so
 * an adapter invocation is a programming error, never a silent success.
 */
const createProductAdapter = (manifest: AppMcpProviderManifest): AppConnectorProviderAdapter => ({
  appId: manifest.appId,
  connectorId: PRODUCT_PROVIDER_ID,
  manifest,
  resolveTenant: async (input) => ({
    principalRef: input.principalSub,
    tenantRef: input.tenantRef,
    connectorInstanceId: input.connectorInstanceId,
    ...(input.workspaceRef === undefined ? {} : { workspaceRef: input.workspaceRef }),
  }),
  listCapabilities: async () => [...manifest.tools],
  invokeTool: async () => {
    throw new Error('sentropic.product executes via HostProviderRunner');
  },
  readResource: async (request) => ({
    ok: false,
    auditId: request.ctx.auditId,
    redactionClass: 'low',
    error: { code: 'not_found', message: 'not_found', retriable: false },
  }),
  validateSecrets: async () => [],
});

export const createProductMcpRegistryDefinition = (
  manifest: AppMcpProviderManifest = createProductMcpManifest(),
): RegistryDefinition => {
  const handlers: Record<string, { handlerId: string; capabilityRef: string; configSchema: unknown }> = {};
  const toolValues: Record<string, { handlerId: string; values: Record<string, unknown> }> = {};
  for (const entry of manifest.tools) {
    const handlerId = `${entry.name}-handler`;
    handlers[handlerId] = { handlerId, capabilityRef: entry.name, configSchema: EMPTY_TOOL_CONFIG };
    toolValues[entry.name] = { handlerId, values: {} };
  }
  return {
    manifest,
    adapter: createProductAdapter(manifest),
    parameterSchema: { properties: {}, required: [] },
    handlers,
    requiredPorts: [],
    provenance: {
      approvalRef: 'sentropic-product-local-1',
      revision: 'rev-1',
      manifestDigest: computeManifestDigest(manifest),
      reviewedBy: ['host-owner'],
    },
    toolValues,
  };
};

export const productMcpRegistration = createProductMcpRegistryDefinition();
export const PRODUCT_MCP_MANIFEST_DIGEST = computeManifestDigest(productMcpRegistration.manifest);

export const createProductMcpRunner = (ports: ProductReadPorts,
  gitFactory: typeof createProductGit): HostProviderRunner => {
  const git = gitFactory(ports);
  const read = createProductRead(ports);
  return {
    async invoke(tool, args, { identity, scopes, workspaceId }) {
      const entry = gitTools.find(([name]) => name === tool);
      if (entry) {
        const missingScopes = [...REQUIRED_SCOPES, gitScope(entry[1])].filter((scope) => !scopes.includes(scope));
        if (missingScopes.length > 0) {
          const { status, body } = productErrorResponse({
            status: 403,
            code: 'INSUFFICIENT_SCOPE',
            message: 'The token lacks a required Git Live scope.',
            remediation: 'stp login',
            details: { missingScopes },
            now: ports.now?.(),
          });
          return { status, body };
        }
        const { status, body } = await git(entry[1], { sub: identity.subject, tid: identity.tenantId }, args, workspaceId);
        return { status, body };
      }
      if (tool !== PRODUCT_DOCTOR_TOOL && tool !== PRODUCT_APPS_TOOL) {
        return { status: 404, body: { error: 'unknown_tool' } };
      }
      const { status, body } = await read(tool === PRODUCT_DOCTOR_TOOL ? 'doctor' : 'apps', {
        sub: identity.subject, tid: identity.tenantId, clientId: identity.clientId, scopes,
      }, args, workspaceId);
      return { status, body };
    },
  };
};
