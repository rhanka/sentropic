import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createArtifactsRegistryDefinition, type ArtifactsDefinitionOptions } from '@sentropic/artifacts/mcp';
import { computeManifestDigest, type CompiledMcpRegistry,
  type RegistryDefinition } from '@sentropic/cluster-mesh/mcp/registry';
import { APP_P1_MANIFEST_DIGEST, MEMORY_PROVIDER_ID, MEMORY_TOOL_NAMES,
  compileAppMcpRegistry, type AppMcpRegistryOptions } from '../../src/services/mcp/cluster-registry';
import { createArtifactTransport, createMcpHostTransportDispatcher } from '../../src/services/artifacts/transport';
import { createRegistryDispatchRouter, type RegistryDispatchPorts } from '../../src/services/mcp/registry-dispatch';
import { MEMORY_CATALOG_CACHE_KEY_FIELDS, HostRegistryCatalogSource, memoryCatalogCacheKey,
  type MemoryCatalogAuthority } from '../../src/services/catalog/sources/host-registry-source';
import type { ToolEntry } from '../../src/services/catalog/types';
import { READ_ONLY_TOOL_ALLOWLIST, SENTROPIC_MCP_CLIENT_ID, isCodeModeReadPermitted,
  isToolPermitted, nonReadOnlyAllowlistEntries } from '../../src/services/mcp/client-policy';
import { createCatalogContextResolver } from '../../src/services/catalog/request-context';

// Spec 6A §3.3.3-3.3.4 / §3.4 (`6A-S2-A`): ONE compiled plan and ONE host transport dispatcher
// serve the artifacts connector and the engram memory connector. Memory stays invisible unless the
// tenant AND the agent opted in, the catalog never caches across a security boundary (nine-field
// key), and the historical REST refusal bodies are preserved per connector.

const identity = { subject: 'alice', tenantId: 'tenant-a', clientId: 'client-a', credentialId: 'token-a' };
const scopes = ['mcp:discover', 'mcp:tools:invoke'];
const principal = { identity, workspaceId: 'workspace-a', scopes };
const optedIn = { tenantEnabled: true, agentEnabled: true };
const artifactsNames = ['artifacts_ensure', 'artifacts_get', 'artifacts_list', 'artifacts_publish'];
/** The six compiled memory names come from the registry contract, never from a local list. */
const memoryNames = (): string[] => [...MEMORY_TOOL_NAMES];
const mutatingNames = ['engram_memory_capture', 'engram_memory_request_admission',
  'engram_memory_withdraw', 'engram_memory_forget'];

function artifactsOptions(): ArtifactsDefinitionOptions {
  const profile = compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE);
  return { profile,
    app: { profileDigest: profile.profileDigest, selectedCapabilities: profile.selectedCapabilities,
      execute: async () => { throw new Error('compilation never executes an artifact'); } },
    createInvocation: () => { throw new Error('compilation never binds a credential'); } };
}

/**
 * Stand-in loaded memory provider: the six contract tools with their real mutability.
 * `requireMandate` makes the four mutations require the verified `h2a_context_mandate` claim, so a
 * row-26 mandate verdict becomes observable in the projection.
 */
function memoryDefinition(requireMandate = false): RegistryDefinition {
  const base = createArtifactsRegistryDefinition({ ...artifactsOptions(), invocationScope: 'mcp:tools:invoke' });
  if (!('toolValues' in base)) throw new Error('expected a loaded definition');
  const read = base.manifest.tools.find(tool => tool.mutability === 'read-only');
  const write = base.manifest.tools.find(tool => tool.mutability !== 'read-only');
  if (!read || !write) throw new Error('artifacts fixture lost its tool templates');
  const manifest = { ...base.manifest, appId: 'engram', providerId: MEMORY_PROVIDER_ID,
    displayName: 'Engram memory', resources: [], prompts: [],
    authz: { ...base.manifest.authz, requiredClaims: ['sub', 'tid'], scopes: ['mcp:tools:invoke'] },
    tools: memoryNames().map(name => ({
      ...(mutatingNames.includes(name) ? write : read),
      name, description: name, inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: {} },
      requiredScopes: ['mcp:tools:invoke'],
      requiredClaims: requireMandate && mutatingNames.includes(name)
        ? ['sub', 'tid', 'h2a_context_mandate'] : ['sub', 'tid'],
    })) };
  const handlers: Record<string, { handlerId: string; capabilityRef: string; configSchema: unknown }> = {};
  const toolValues: Record<string, { handlerId: string; values: Record<string, unknown> }> = {};
  for (const tool of manifest.tools) {
    const handlerId = `${tool.name}-handler`;
    handlers[handlerId] = { handlerId, capabilityRef: tool.name,
      configSchema: { type: 'object', properties: {}, additionalProperties: false } };
    toolValues[tool.name] = { handlerId, values: {} };
  }
  return { manifest, adapter: { ...base.adapter, manifest }, parameterSchema: { properties: {} },
    handlers, requiredPorts: [],
    provenance: { ...base.provenance, manifestDigest: computeManifestDigest(manifest) }, toolValues };
}

/** One compilation input: artifacts plus the memory provider, selected together. */
function compileInput(overrides: Partial<AppMcpRegistryOptions> = {}): AppMcpRegistryOptions {
  const memory = memoryDefinition();
  return { artifacts: overrides.artifacts ?? artifactsOptions(),
    selection: overrides.selection ?? ['sentropic.artifacts', MEMORY_PROVIDER_ID],
    registrations: overrides.registrations ?? [memory],
    memory: overrides.memory,
    configurations: overrides.configurations ?? { 'sentropic.artifacts': {}, [MEMORY_PROVIDER_ID]: {} },
    bindings: overrides.bindings ?? {},
    compatibility: overrides.compatibility ?? { 'sentropic.artifacts': { manifestDigest: APP_P1_MANIFEST_DIGEST },
      [MEMORY_PROVIDER_ID]: { manifestDigest: computeManifestDigest(memory.manifest) } } };
}

async function plan(): Promise<CompiledMcpRegistry> {
  const result = await compileAppMcpRegistry(compileInput());
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.registry;
}

/** The same plan, with the four memory mutations requiring the verified mandate claim. */
async function mandatePlan(): Promise<CompiledMcpRegistry> {
  const memory = memoryDefinition(true);
  const result = await compileAppMcpRegistry(compileInput({ registrations: [memory],
    compatibility: { 'sentropic.artifacts': { manifestDigest: APP_P1_MANIFEST_DIGEST },
      [MEMORY_PROVIDER_ID]: { manifestDigest: computeManifestDigest(memory.manifest) } } }));
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.registry;
}

/**
 * Bound-host double for `createArtifactTransport`: the transport reads the compiled profile and
 * only needs `bind` to resolve at discovery time. The real host carries the whole store surface
 * (`composition.ts`), which no transport call under test reaches.
 */
function transportHost(): Parameters<typeof createArtifactTransport>[0] {
  const profile = compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE);
  return { profile, bind: async () => ({}) } as unknown as Parameters<typeof createArtifactTransport>[0];
}

function artifactsPort() {
  return { discover: vi.fn(async () => artifactsNames.map(name => ({ name, inputSchema: { type: 'object' } }))),
    invoke: vi.fn(async () => ({ status: 200, body: { artifactId: 'artifact-a' } })) };
}

function memoryPort() {
  return { invoke: vi.fn(async () => ({ status: 200, body: { results: [] } })) };
}

async function host(ports: { memory?: ReturnType<typeof memoryPort> } = {}) {
  const registry = await plan();
  const artifacts = artifactsPort();
  const memory = ports.memory ?? memoryPort();
  const dispatcher = createMcpHostTransportDispatcher({ registry: Promise.resolve(registry), artifacts,
    memory });
  return { registry, artifacts, memory, dispatcher };
}

function dispatchPorts(overrides: Partial<RegistryDispatchPorts> = {}): RegistryDispatchPorts {
  return { transport: async () => { throw new Error('no transport mounted'); }, enabled: () => true,
    authenticate: async () => principal, authorize: async () => ({ allowed: true as const }),
    workspaces: async () => ({ workspaces: [] }), ...overrides };
}

const mount = (ports: RegistryDispatchPorts) =>
  new Hono().route('/api/v1/mcp', createRegistryDispatchRouter(ports));

const restPost = (app: Hono, body: unknown) => app.request('/api/v1/mcp/invoke', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const rpcPost = (app: Hono, body: unknown) => app.request('/api/v1/mcp', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function authority(overrides: Partial<MemoryCatalogAuthority> = {}): MemoryCatalogAuthority {
  return { tenantEnabled: true, agentEnabled: true, agentId: 'agent-a', scopeRef: 'scope-a',
    activeGeneration: 'generation-1', policyEpoch: 'policy-1',
    trustEpoch: 'trust-1', ...overrides };
}

const catalogAuthority = () => ({ tenantId: 'tenant-a', membershipRef: 'member', consentRef: 'consent',
  policyVersion: 'v1', readOnly: false, allowedTools: [...artifactsNames, ...memoryNames()] });
const resolveContext = createCatalogContextResolver(async () => catalogAuthority());

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? sourceFiles(join(dir, entry.name)) : [join(dir, entry.name)].filter(name => /\.(ts|tsx|mts|js|mjs)$/.test(name)));
}

describe('compiled app registry memory dispatch', () => {
  it('one compiled registry and one host transport dispatcher route the artifacts and the memory connectors, and hide memory tools from tenants and agents that did not opt in', async () => {
    const { registry, artifacts, memory, dispatcher } = await host();
    // One plan owns both providers; nothing is compiled twice.
    expect([...registry.providers.keys()]).toEqual(['sentropic.artifacts', MEMORY_PROVIDER_ID]);
    expect([...registry.tools.keys()].sort()).toEqual([...artifactsNames, ...memoryNames()].sort());
    expect(await dispatcher.ready).toBe(registry);

    // Opt-in is literally two `true`: absent, or half opt-in, hides every memory tool.
    expect((await dispatcher.discover(identity, 'workspace-a', scopes)).map(tool => tool.name))
      .toEqual(artifactsNames);
    expect((await dispatcher.discover(identity, 'workspace-a', scopes,
      { tenantEnabled: true, agentEnabled: false })).map(tool => tool.name)).toEqual(artifactsNames);
    expect((await dispatcher.discover(identity, 'workspace-a', scopes, optedIn)).map(tool => tool.name).sort())
      .toEqual([...artifactsNames, ...memoryNames()].sort());

    // A hidden memory tool is refused before the connector is ever reached.
    expect((await dispatcher.invoke(identity, 'workspace-a', scopes, 'engram_memory_search', {})).status)
      .toBe(403);
    expect(memory.invoke).not.toHaveBeenCalled();

    // The permitted call is routed by the compiled providerId, never by the tool name.
    expect(await dispatcher.invoke(identity, 'workspace-a', scopes, 'engram_memory_search',
      { query: 'q' }, optedIn)).toEqual({ status: 200, body: { results: [] } });
    expect(memory.invoke).toHaveBeenCalledExactlyOnceWith('engram_memory_search', { query: 'q' }, {
      identity, workspaceId: 'workspace-a', scopes, providerId: MEMORY_PROVIDER_ID,
      connectorId: 'engram-memory', sourceId: 'mcp:engram-memory', tenantId: 'tenant-a',
      claims: ['sub', 'tid'], optIn: optedIn,
    });
    expect(await dispatcher.invoke(identity, 'workspace-a', scopes, 'artifacts_list', { limit: 1 }, optedIn))
      .toEqual({ status: 200, body: { artifactId: 'artifact-a' } });
    expect(artifacts.invoke).toHaveBeenCalledExactlyOnceWith(identity, 'workspace-a', scopes,
      'artifacts_list', { limit: 1 }, optedIn);
    expect(memory.invoke).toHaveBeenCalledTimes(1);

    // The same dispatcher serves both REST connectors at the historical URL.
    const app = mount(dispatchPorts({ transport: async () => dispatcher,
      memoryOptIn: async () => optedIn }));
    const artifactCall = await restPost(app, { connectorId: 'sentropic.artifacts',
      capabilityRef: 'artifacts_list', input: {} });
    expect(artifactCall.status).toBe(200);
    expect(await artifactCall.json()).toEqual({ artifactId: 'artifact-a' });
    const memoryCall = await restPost(app, { connectorId: 'engram-memory',
      capabilityRef: 'engram_memory_get', input: { recordId: 'mem_a' } });
    expect(memoryCall.status).toBe(200);
    expect(await memoryCall.json()).toEqual({ results: [] });
    expect(memory.invoke).toHaveBeenLastCalledWith('engram_memory_get', { recordId: 'mem_a' },
      expect.objectContaining({ connectorId: 'engram-memory', sourceId: 'mcp:engram-memory' }));

    // A connector that binds another provider is refused before any effect.
    const mismatched = await restPost(app, { connectorId: 'engram-memory',
      capabilityRef: 'artifacts_list', input: {} });
    expect(mismatched.status).toBe(403);
    expect(await mismatched.json()).toEqual({ error: 'source_binding_mismatch' });

    // A memory builtin the selection does not name never loads and contributes zero tools.
    const load = vi.fn(async () => memoryDefinition());
    const unselected = await compileAppMcpRegistry(compileInput({ registrations: [],
      memory: { providerId: MEMORY_PROVIDER_ID, version: '1.0.0', capabilities: memoryNames(),
        parameterSchema: { properties: {} }, load },
      selection: ['sentropic.artifacts'],
      compatibility: { 'sentropic.artifacts': { manifestDigest: APP_P1_MANIFEST_DIGEST } },
      configurations: { 'sentropic.artifacts': {} } }));
    expect(unselected.ok).toBe(true);
    if (!unselected.ok) throw new Error(JSON.stringify(unselected.diagnostics));
    expect(load).not.toHaveBeenCalled();
    expect([...unselected.registry.tools.keys()].sort()).toEqual([...artifactsNames].sort());
  });

  it('the nine-field catalogue cache key and the client policy hold, artifact_request_refused is preserved, a memory failure outside RPC answers memory_request_refused, and chat-server imports no engram module', async () => {
    const registry = await plan();
    const alice = await resolveContext({ kind: 'http', userId: 'alice', sessionId: 'session-a',
      workspaceId: 'workspace-a' });
    const readOnly = await resolveContext({ kind: 'http', userId: 'alice', sessionId: 'session-a',
      workspaceId: 'workspace-a', readOnly: true });

    // The nine-field key of `MemoryCatalogCacheKeyV1`, in contract order, no field optional.
    expect([...MEMORY_CATALOG_CACHE_KEY_FIELDS]).toHaveLength(9);
    expect(Object.keys(memoryCatalogCacheKey(alice, authority())))
      .toEqual([...MEMORY_CATALOG_CACHE_KEY_FIELDS]);
    const key = memoryCatalogCacheKey(alice, authority());
    expect(key).toEqual({ tenant_id: 'tenant-a', principal_id: 'alice', agent_id: 'agent-a',
      scope_ref: 'scope-a', selected_source_id: 'mcp:engram-memory', active_generation: 'generation-1',
      policy_epoch: 'policy-1', trust_epoch: 'trust-1', read_only: false });
    expect(memoryCatalogCacheKey(readOnly, authority()).read_only).toBe(true);
    for (const field of ['agentId', 'scopeRef', 'activeGeneration', 'policyEpoch',
      'trustEpoch'] as const) {
      expect(memoryCatalogCacheKey(alice, authority({ [field]: 'other' })))
        .not.toEqual(key);
    }

    // A view is reused inside one key and never across a changed security field.
    let current = authority();
    const source = new HostRegistryCatalogSource({ registry: () => registry,
      invoke: async () => ({ status: 200, body: {} }), memoryAuthority: () => current });
    const first = source.snapshot(alice).find(entry => entry.metadata.name === 'engram_memory_search');
    expect(first).toBeDefined();
    expect(source.snapshot(alice).find(entry => entry.metadata.name === 'engram_memory_search'))
      .toBe(first);
    current = authority({ policyEpoch: 'policy-2' });
    const afterEpoch = source.snapshot(alice).find(entry => entry.metadata.name === 'engram_memory_search');
    expect(afterEpoch).not.toBe(first);
    expect(afterEpoch?.sourceId).toBe('mcp:engram-memory');
    expect(source.snapshot(alice).find(entry => entry.metadata.name === 'artifacts_list')?.sourceId)
      .toBe('host-registry');
    // No opt-in means no memory entry at all, even with the key otherwise unchanged.
    current = authority({ agentEnabled: false });
    expect(source.snapshot(alice).some(entry => entry.metadata.name === 'engram_memory_search'))
      .toBe(false);
    // The other half is just as insufficient: tenant disabled, agent enabled stays hidden.
    current = authority({ tenantEnabled: false, agentEnabled: true });
    expect(source.snapshot(alice).some(entry => entry.metadata.name === 'engram_memory_search'))
      .toBe(false);
    current = authority();
    // A read-only context keeps the two memory reads and drops all four mutations.
    expect(source.snapshot(readOnly).filter(entry => entry.metadata.name.startsWith('engram_memory_'))
      .map(entry => entry.metadata.name).sort()).toEqual(['engram_memory_get', 'engram_memory_search']);
    expect(source.snapshot(readOnly).some(entry => mutatingNames.includes(entry.metadata.name)))
      .toBe(false);

    // DEC-116: the two memory reads join the read-only allowlist, the four mutations never do.
    expect(READ_ONLY_TOOL_ALLOWLIST).toContain('engram_memory_search');
    expect(READ_ONLY_TOOL_ALLOWLIST).toContain('engram_memory_get');
    for (const name of mutatingNames) expect(READ_ONLY_TOOL_ALLOWLIST).not.toContain(name);
    expect(isToolPermitted(SENTROPIC_MCP_CLIENT_ID, 'engram_memory_search')).toBe(true);
    expect(isToolPermitted(SENTROPIC_MCP_CLIENT_ID, 'engram_memory_forget')).toBe(false);
    expect(nonReadOnlyAllowlistEntries()).toEqual([]);
    expect(nonReadOnlyAllowlistEntries([...registry.tools].map(([name, resolution]) => ({ name,
      mutability: resolution.entry.mutability })))).toEqual([]);

    // The REST refusal bodies stay connector-discriminated.
    const refusedArtifacts = mount(dispatchPorts({ transport: async () => { throw new Error('bind secret'); } }));
    const artifactsRefusal = await restPost(refusedArtifacts, { connectorId: 'sentropic.artifacts',
      capabilityRef: 'artifacts_list', input: {} });
    expect(artifactsRefusal.status).toBe(403);
    expect(await artifactsRefusal.json()).toEqual({ error: 'artifact_request_refused' });

    const failing = await host({ memory: { invoke: vi.fn(async () => { throw new Error('store down'); }) } });
    const refusedMemory = mount(dispatchPorts({ transport: async () => failing.dispatcher,
      memoryOptIn: async () => optedIn }));
    const memoryRefusal = await restPost(refusedMemory, { connectorId: 'engram-memory',
      capabilityRef: 'engram_memory_search', input: {} });
    expect(memoryRefusal.status).toBe(403);
    expect(await memoryRefusal.json()).toEqual({ error: 'memory_request_refused' });
    // ... while the JSON-RPC path keeps its terminal internal-error envelope.
    const rpcRefusal = await rpcPost(refusedMemory, { jsonrpc: '2.0', id: 'call-m',
      method: 'tools/call', params: { name: 'engram_memory_search', arguments: {} } });
    expect(await rpcRefusal.json()).toMatchObject({ jsonrpc: '2.0', id: 'call-m',
      error: { code: -32603, message: 'Internal error' } });

    // G-FENCE: a chat-server turn reaches memory only through the catalog seam, never directly.
    const chatServer = fileURLToPath(new URL('../../../packages/chat-server/src', import.meta.url));
    const offenders = sourceFiles(chatServer).filter(file =>
      /@sentropic\/engram|@sentropic\/cluster-mesh\/mcp\/memory|@sentropic\/mcp-platform\/memory/
        .test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('a memory view is projected per security boundary, so a narrower allowedTools or a differing verified mandate never inherits the broader view', async () => {
    const registry = await plan();
    const alice = await resolveContext({ kind: 'http', userId: 'alice', sessionId: 'session-a',
      workspaceId: 'workspace-a' });
    const narrow = await resolveContext({ kind: 'http', userId: 'alice', sessionId: 'session-a',
      workspaceId: 'workspace-a', allowedTools: ['engram_memory_search'] });
    const memoryNamesOf = (entries: readonly ToolEntry[]) => entries
      .filter(entry => entry.metadata.name.startsWith('engram_memory_'))
      .map(entry => entry.metadata.name).sort();
    // Both requests carry the same nine security fields; only the per-client tool policy differs.
    expect(memoryCatalogCacheKey(narrow, authority()))
      .toEqual(memoryCatalogCacheKey(alice, authority()));
    const current = authority();
    const source = new HostRegistryCatalogSource({ registry: () => registry,
      invoke: async () => ({ status: 200, body: {} }), memoryAuthority: () => current });
    expect(memoryNamesOf(source.snapshot(alice))).toEqual([...memoryNames()].sort());
    // The wider request primed the cache; the narrower one is re-filtered on read, never served whole.
    expect(memoryNamesOf(source.snapshot(narrow))).toEqual(['engram_memory_search']);
    // ... and that narrow read never truncates the next wider caller either.
    expect(memoryNamesOf(source.snapshot(alice))).toEqual([...memoryNames()].sort());

    // A differing verified mandate is a different boundary under the same nine fields.
    const mandated = await mandatePlan();
    let verdict = authority({ h2aContextMandateVerified: true });
    const mandateSource = new HostRegistryCatalogSource({ registry: () => mandated,
      invoke: async () => ({ status: 200, body: {} }), memoryAuthority: () => verdict });
    expect(memoryNamesOf(mandateSource.snapshot(alice))).toEqual([...memoryNames()].sort());
    verdict = authority({ h2aContextMandateVerified: false });
    expect(memoryNamesOf(mandateSource.snapshot(alice)))
      .toEqual(['engram_memory_get', 'engram_memory_search']);
    verdict = authority({ h2aContextMandateVerified: true });
    expect(memoryNamesOf(mandateSource.snapshot(alice))).toEqual([...memoryNames()].sort());
  });

  it('the read-only client reaches the two memory reads through the code-mode policy and never the four mutations', () => {
    // The memory reads grant through the same exact-name allowlist as the artifacts tools ...
    expect(isCodeModeReadPermitted(SENTROPIC_MCP_CLIENT_ID, MEMORY_PROVIDER_ID, 'engram_memory_search'))
      .toBe(true);
    expect(isCodeModeReadPermitted(SENTROPIC_MCP_CLIENT_ID, MEMORY_PROVIDER_ID, 'engram_memory_get'))
      .toBe(true);
    for (const name of mutatingNames) {
      expect(isCodeModeReadPermitted(SENTROPIC_MCP_CLIENT_ID, MEMORY_PROVIDER_ID, name)).toBe(false);
    }
    // ... a client outside the read-only set keeps the whole surface ...
    expect(isCodeModeReadPermitted('client-a', MEMORY_PROVIDER_ID, 'engram_memory_forget')).toBe(true);
    // ... and a capability connector keeps its gmail/drive allowlist.
    expect(isCodeModeReadPermitted(SENTROPIC_MCP_CLIENT_ID, 'gmail', 'messages.get')).toBe(true);
    expect(isCodeModeReadPermitted(SENTROPIC_MCP_CLIENT_ID, 'gmail', 'messages.send')).toBe(false);
  });

  it('a selected memory builtin materializes from options.memory while the artifacts transport and the router hide and refuse memory until the full opt-in', async () => {
    // Selection is the materialization gate: `options.memory` loads only when its provider is named.
    const builtin = { providerId: MEMORY_PROVIDER_ID, version: '1.0.0', capabilities: memoryNames(),
      parameterSchema: { properties: {} }, load: vi.fn(async () => memoryDefinition()) };
    const selected = await compileAppMcpRegistry(compileInput({ registrations: [], memory: builtin }));
    expect(selected.ok).toBe(true);
    if (!selected.ok) throw new Error(JSON.stringify(selected.diagnostics));
    expect(builtin.load).toHaveBeenCalledTimes(1);
    expect([...selected.registry.providers.keys()]).toEqual(['sentropic.artifacts', MEMORY_PROVIDER_ID]);
    expect([...selected.registry.tools.keys()].sort())
      .toEqual([...artifactsNames, ...memoryNames()].sort());

    // One plan, two providers: the artifacts transport publishes its own names only.
    const transport = createArtifactTransport(transportHost(), { memory: builtin, registrations: [],
      selection: ['sentropic.artifacts', MEMORY_PROVIDER_ID],
      configurations: { 'sentropic.artifacts': {}, [MEMORY_PROVIDER_ID]: {} },
      compatibility: { 'sentropic.artifacts': { manifestDigest: APP_P1_MANIFEST_DIGEST },
        [MEMORY_PROVIDER_ID]: { manifestDigest: computeManifestDigest(memoryDefinition().manifest) } } });
    expect((await transport.discover(identity, 'workspace-a', scopes)).map(tool => tool.name).sort())
      .toEqual([...artifactsNames].sort());
    const memory = memoryPort();
    const dispatcher = createMcpHostTransportDispatcher({ registry: transport.ready,
      artifacts: transport, memory });
    // Half opt-in: the agent opted in, the tenant did not. Nothing is disclosed, nothing is reached.
    const halfOptIn = { tenantEnabled: false, agentEnabled: true };
    expect((await dispatcher.discover(identity, 'workspace-a', scopes, halfOptIn))
      .map(tool => tool.name).sort()).toEqual([...artifactsNames].sort());
    const halfInvoke = await dispatcher.invoke(identity, 'workspace-a', scopes,
      'engram_memory_search', {}, halfOptIn);
    expect(halfInvoke.status).toBe(403);
    expect(memory.invoke).not.toHaveBeenCalled();
    // Full opt-in: every memory name is disclosed exactly once, never duplicated by the artifact half.
    const disclosed = (await dispatcher.discover(identity, 'workspace-a', scopes, optedIn))
      .map(tool => tool.name);
    expect(disclosed.sort()).toEqual([...artifactsNames, ...memoryNames()].sort());
    expect(new Set(disclosed).size).toBe(disclosed.length);

    // The router owns the opt-in lookup: hidden on discovery, refused on call, both REST spellings.
    const router = mount(dispatchPorts({ transport: async () => dispatcher,
      memoryOptIn: async () => halfOptIn }));
    const hidden = await rpcPost(router, { jsonrpc: '2.0', id: 'list-half', method: 'tools/list' });
    const hiddenNames = (await hidden.json()).result.tools.map(tool => tool.name);
    for (const name of memoryNames()) expect(hiddenNames).not.toContain(name);
    for (const connectorId of ['engram-memory', 'sentropic.engram.memory']) {
      const refusedCall = await restPost(router, { connectorId,
        capabilityRef: 'engram_memory_search', input: {} });
      expect(refusedCall.status).toBe(403);
      expect(await refusedCall.json()).toEqual({ error: 'access_denied' });
    }
    expect(memory.invoke).not.toHaveBeenCalled();

    // The canonical alias is the provider id; both spellings reach the same compiled memory tool.
    const optedInRouter = mount(dispatchPorts({ transport: async () => dispatcher,
      memoryOptIn: async () => optedIn }));
    for (const connectorId of ['engram-memory', 'sentropic.engram.memory']) {
      const call = await restPost(optedInRouter, { connectorId,
        capabilityRef: 'engram_memory_search', input: { query: 'q' } });
      expect(call.status).toBe(200);
      expect(await call.json()).toEqual({ results: [] });
    }
    expect(memory.invoke).toHaveBeenCalledTimes(2);
  });
});
