import { createProviderRegistry, type LocalProviderDefinition } from '@sentropic/mcp-platform/registry';
import { computeManifestDigest } from '@sentropic/mcp-platform/tool-configuration';
import type { AppMcpProviderManifest, CapabilityTool } from '@sentropic/mcp-platform';
import { expect, it, vi } from 'vitest';
import type { ArtifactTransport } from '../../src/services/artifacts/transport';
import { resolveMemberWorkspace } from '../../src/services/mcp/client-policy';
import { createRegistryDispatchRouter } from '../../src/services/mcp/registry-dispatch';

it('discovers newly registered reads under a workspace grant without granting invocation', async () => {
  const schema = { type: 'object' };
  const read: CapabilityTool = {
    kind: 'tool', name: 'baseline', description: 'A projected read', inputSchema: schema, outputSchema: schema,
    requiredScopes: ['mcp:tools:invoke'], requiredClaims: [], redactionClass: 'low', mutability: 'read-only', egress: 'internal',
    mutatesExternalSystem: false, idempotency: { required: false },
    gates: { requiresElicitation: false, requiresHumanConfirmation: false, requiresPrincipalGate: false },
  };
  const tools = [read];
  const manifest: AppMcpProviderManifest = {
    appId: 'fixture', providerId: 'fixture', displayName: 'Fixture', version: '0.0.0', tools, resources: [], prompts: [],
    authz: { requiredClaims: [], scopes: read.requiredScopes, tenantResolution: 'connector-instance' },
    audit: { eventKinds: ['invoke'] }, durability: {},
  };
  tools.push({ ...read, name: 'new_read' }, { ...read, name: 'new_private_read', requiredClaims: ['private'] });
  const registry = createProviderRegistry();
  const manifestDigest = computeManifestDigest(manifest);
  registry.register({ manifest, parameterSchema: { properties: {} }, requiredPorts: [],
    adapter: { appId: 'fixture' } as LocalProviderDefinition['adapter'],
    provenance: { approvalRef: 'fixture', revision: 'r1', manifestDigest, reviewedBy: ['fixture'] },
    handlers: Object.fromEntries(tools.map(({ name }) => [name, { handlerId: name, capabilityRef: name, configSchema: schema }])),
    toolValues: Object.fromEntries(tools.map(({ name }) => [name, { handlerId: name, values: {} }])),
  });
  registry.select(['fixture']);
  const result = registry.compile({ bindings: {}, compatibility: { fixture: { manifestDigest } }, codeMode: { descriptionPins: {} } });
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const identity = { subject: 'actor', tenantId: 'tenant', clientId: 'h2a-cli', credentialId: 'fixture' };
  const scopes = ['mcp:discover'];
  const invoke = vi.fn();
  // Grantability and the live host binding are read on each request; the product authenticator omits grants.
  let grants: string[] | undefined = ['mcp:tools:invoke'];
  let bound = true;
  const discover = vi.fn(async () => bound ? tools.map(({ name, inputSchema }) => ({ name, inputSchema })) : []);
  const router = createRegistryDispatchRouter({
    enabled: () => true, authorize: async () => ({ allowed: true }), workspaces: async () => null,
    transport: async () => ({ ready: Promise.resolve(result.registry), invoke, discover }) as unknown as ArtifactTransport,
    async authenticate(_context, required, workspace) {
      const member = await resolveMemberWorkspace(identity.subject, workspace, {
        defaultWorkspaceId: async () => null, role: async (_subject, id) => id === 'member' ? 'member' : null,
      });
      if (!member.ok || required.some(scope => !scopes.includes(scope))) return new Response(null, { status: 403 });
      return { identity, scopes, workspaceId: member.workspaceId, ...(grants && { grantableScopes: grants }) };
    },
  });
  const call = (name: string, workspaceRef: string) => router.request('/', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: { workspaceRef, query: 'new' } } }),
  });
  const response = await call('search', 'member');
  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(JSON.parse(payload.result.content[0].text)).toMatchObject({ workspaceId: 'member',
    hits: [{ publicName: 'new_read', callableName: 'fixture_new_read', inputSchema: schema }] });
  expect((await call('search', 'nonmember')).status).toBe(403);
  expect((await call('new_read', 'member')).status).toBe(403);
  const hits = async () => JSON.parse((await (await call('search', 'member')).json()).result.content[0].text).hits;
  grants = undefined;
  expect(await hits()).toEqual([]);
  grants = ['mcp:tools:invoke'];
  bound = false;
  expect(await hits()).toEqual([]);
  bound = true;
  expect(await hits()).toMatchObject([{ publicName: 'new_read' }]);
  expect(invoke).not.toHaveBeenCalled();
});
