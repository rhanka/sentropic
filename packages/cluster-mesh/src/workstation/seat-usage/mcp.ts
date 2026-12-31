import { computeManifestDigest, createMcpRegistry, type RegistryDefinition } from '../../mcp/registry.js';
import { createMcpStdioLeaf, type McpStdioLeafOptions } from '../../mcp/stdio.js';
import { createModuleRegistry } from '../../modules/registry.js';
import type { readAccounts } from './read.js';

const name = 'cluster_mesh_accounts';
const providerId = 'cluster-mesh-accounts';
const scope = 'accounts:read';
const handlerId = `${name}-handler`;
const schema = { type: 'object', properties: {}, additionalProperties: false };
const description = 'Read local subscription usage for the workstation owner.';
const manifest: RegistryDefinition['manifest'] = {
  appId: providerId, providerId, version: '1.0.0', displayName: 'Workstation accounts',
  tools: [{ kind: 'tool', name, description, inputSchema: schema, outputSchema: { type: 'object' },
    requiredScopes: [scope], requiredClaims: [], redactionClass: 'low', mutability: 'read-only',
    mutatesExternalSystem: false, idempotency: { required: false },
    gates: { requiresElicitation: false, requiresHumanConfirmation: false, requiresPrincipalGate: false } }],
  resources: [], prompts: [], audit: { eventKinds: ['invoke'] }, durability: {},
  authz: { requiredClaims: [], scopes: [scope], tenantResolution: 'connector-instance' },
};

export async function openAccountsMcp(read: () => ReturnType<typeof readAccounts>,
  io: Pick<McpStdioLeafOptions, 'stdin' | 'stdout'> = {}) {
  const modules = createModuleRegistry();
  const facade = createMcpRegistry({ modules });
  const manifestDigest = computeManifestDigest(manifest);
  const localOnly = async (): Promise<never> => { throw new Error('Accounts are available over local stdio'); };
  facade.register({ manifest, adapter: { appId: providerId, connectorId: providerId, manifest,
    resolveTenant: localOnly, listCapabilities: async () => manifest.tools, invokeTool: localOnly,
    readResource: localOnly, validateSecrets: async () => [] },
    parameterSchema: { properties: {}, required: [] },
    handlers: { [handlerId]: { handlerId, capabilityRef: name, configSchema: schema } },
    requiredPorts: [], provenance: { approvalRef: 'local-cli', revision: '1', manifestDigest, reviewedBy: ['workstation-owner'] },
    toolValues: { [name]: { handlerId, values: {} } } });
  facade.select([providerId]);
  const plan = await facade.compile({ bindings: {}, compatibility: { [providerId]: { manifestDigest } } });
  if (!plan.ok) throw new Error('Account monitor MCP setup failed');
  return createMcpStdioLeaf(modules, {
    ...io, env: {}, registry: plan.registry, tools: [{ name, description, schema }],
    contextResolver: () => ({ sub: 'workstation-owner', clientId: 'local-stdio', tid: null, scopes: [scope] }),
    invocation: { authorize: async () => ({ allowed: true }) },
    runner: { run: async () => {
      const output = read();
      const metadata = { auditId: name, redactionClass: 'low' as const };
      return output ? { ...metadata, ok: true, output } : { ...metadata, ok: false,
        error: { code: 'read_grant_required', message: 'Owner read grant required', retriable: false } };
    } },
  });
}
