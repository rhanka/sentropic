/**
 * Lot 7 — mesh composition over the compiled plan: `createMcpNamespaceModule`
 * preflights the platform leaves, then serves `/mcp` through per-request
 * verified servers. B1: every request is verified through the mesh
 * verified-invocation context port (401 when unverified); the runner chain
 * uses the verified-derived identity only — client headers are never
 * authority. `authorizeDispatch` enforces the compiled plan before the host
 * invocation guard and runner; a refusal stops before any tool effect.
 * A missing platform fails startup.
 */
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { VerifiedInvocationContext, VerifiedInvocationContextPort } from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import type { AppMcpProviderManifest } from '@sentropic/mcp-platform';
import type { McpPrincipal } from '@sentropic/mcp-platform/hono';
import { MEMORY_PROVIDER_MANIFEST } from '@sentropic/engram/mcp-memory';
import {
  MEMORY_TOOL_NAMES,
  requireTrustedInvocationContext,
  type StpConnectorContext,
} from '@sentropic/mcp-platform/memory';
import { computeManifestDigest } from '@sentropic/mcp-platform/tool-configuration';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { ClusterMeshModules } from '../src/modules/contracts.js';
import { createGuardedRunner, createMcpNamespaceModule, createRegistryPolicy, type McpNamespaceOptions } from '../src/compose/mcp.js';
import { createEngramMemoryWireManifest } from '../src/integrations/mcp/memory.js';
import { createMcpRegistry } from '../src/mcp/registry.js';

const kernelModules = (): ClusterMeshModules =>
  ({
    load: async (id: string) => {
      if (id === 'mcp-platform/registry') return import('@sentropic/mcp-platform/registry');
      if (id === 'mcp-platform/bridge') return import('@sentropic/mcp-platform/transport/bridge');
      if (id === 'mcp-platform/hono') return import('@sentropic/mcp-platform/hono');
      throw new Error(`unexpected module load in composition spec: ${id}`);
    },
  }) as unknown as ClusterMeshModules;

const MANIFEST = {
  appId: 'probe-app',
  providerId: 'immo',
  version: '0.0.0',
  displayName: 'Probe immo',
  resources: [],
  tools: [
    {
      kind: 'tool',
      name: 'immo_search',
      description: 'Synthetic.',
      requiredScopes: ['probe:use'],
      requiredClaims: [],
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      redactionClass: 'low',
      mutability: 'read-only',
      mutatesExternalSystem: false,
      idempotency: { required: false },
      gates: {
        requiresElicitation: false,
        requiresHumanConfirmation: false,
        requiresPrincipalGate: false,
      },
    },
  ],
  prompts: [],
  authz: { requiredClaims: [], scopes: ['probe:use'], tenantResolution: 'connector-instance' },
  audit: { eventKinds: ['invoke'] },
  durability: {},
};

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['surface'],
  properties: { surface: { type: 'number', minimum: 9, maximum: 10000 } },
};

const LIMIT_SCHEMA = {
  type: 'object',
  properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
  required: ['limit'],
  additionalProperties: false,
};

async function compiledRegistry(manifest: AppMcpProviderManifest = MANIFEST) {
  const facade = createMcpRegistry({ modules: kernelModules() });
  facade.register({
    manifest,
    adapter: { appId: 'probe-app', connectorId: 'probe' },
    parameterSchema: { properties: {}, required: [] },
    handlers: {
      'immo_search-handler': {
        handlerId: 'immo_search-handler',
        capabilityRef: 'immo_search',
        configSchema: LIMIT_SCHEMA,
      },
    },
    requiredPorts: [],
    provenance: { approvalRef: 'a', revision: 'r', manifestDigest: 'm', reviewedBy: ['probe-owner'] },
    toolValues: { immo_search: { handlerId: 'immo_search-handler', values: { limit: 20 } } },
  } as never);
  facade.select(['immo']);
  const compiled = await facade.compile({
    bindings: {},
    compatibility: { immo: { manifestDigest: computeManifestDigest(manifest) } },
  });
  if (!compiled.ok) throw new Error('fixture must compile');
  return compiled.registry;
}

/** The real six-tool memory plan: producer manifest projected onto the wire. */
async function memoryRegistry() {
  const manifest = createEngramMemoryWireManifest(MEMORY_PROVIDER_MANIFEST);
  const handlers: Record<string, { handlerId: string; capabilityRef: string; configSchema: unknown }> = {};
  const toolValues: Record<string, { handlerId: string; values: Record<string, unknown> }> = {};
  for (const tool of manifest.tools) {
    const handlerId = `${tool.name}-handler`;
    handlers[handlerId] = { handlerId, capabilityRef: tool.name,
      configSchema: { type: 'object', properties: {}, additionalProperties: false } };
    toolValues[tool.name] = { handlerId, values: {} };
  }
  const facade = createMcpRegistry({ modules: kernelModules() });
  facade.register({
    manifest,
    adapter: { appId: manifest.appId, connectorId: 'engram-memory' },
    parameterSchema: { properties: {}, required: [] },
    handlers,
    requiredPorts: [],
    provenance: { approvalRef: 'a', revision: 'r', manifestDigest: computeManifestDigest(manifest), reviewedBy: ['probe-owner'] },
    toolValues,
  } as never);
  facade.select(['sentropic.engram.memory']);
  const compiled = await facade.compile({
    bindings: {},
    compatibility: { 'sentropic.engram.memory': { manifestDigest: computeManifestDigest(manifest) } },
  });
  if (!compiled.ok) throw new Error('memory fixture must compile');
  return compiled.registry;
}

const auth = () => {
  const routes = new Hono().get('/.well-known/x', (c) => c.json({ ok: true }));
  return {
    routes,
    scopes: { discover: 'mcp:discover', invoke: 'mcp:tools:invoke', read: 'mcp:resources:read' },
    require: () => async (_c: unknown, next: () => Promise<void>) => {
      await next();
    },
    context: () => ({ sub: 'user-1', clientId: 'c', tid: null, scopes: [] }),
  };
};

const ports = (context: VerifiedInvocationContextPort) => ({
  context,
  receipts: {} as InvocationReceiptPort,
});

/** Controllable verified-invocation context double (B1: authenticity failures throw). */
const verifiedContext = (options: {
  scopes?: string[];
  principalId?: string;
  workspaceId?: string;
  fail?: boolean;
  byInvocationId?: Record<string, { principalId: string; workspaceId: string }>;
} = {}): VerifiedInvocationContextPort => {
  const fixed = {
    invocationId: 'inv-1',
    correlationId: 'corr-1',
    generationId: 'test-generation',
    principal: {
      principalId: options.principalId ?? 'user-1',
      kind: 'human',
      verifierId: 'test-verifier',
    },
    workspace: {
      bindingId: 'b-1',
      workspaceId: options.workspaceId ?? 'tenant-1',
      revision: 'r-1',
    },
    scopes: [...(options.scopes ?? ['probe:use'])],
    policyRevision: 'rev-1',
    issuedAt: new Date(1_700_000_000_000).toISOString(),
  };
  return {
    verify: async (input: unknown) => {
      if (options.fail === true) throw new Error('unverified-test');
      if (options.byInvocationId === undefined) return fixed;
      const invocationId = (input as { invocationId?: string }).invocationId;
      const entry = invocationId === undefined ? undefined : options.byInvocationId[invocationId];
      // Unknown invocation ids fail closed: no verified context is minted.
      if (entry === undefined) throw new Error('unverified-test');
      return {
        ...fixed,
        invocationId,
        correlationId: `corr-${invocationId}`,
        principal: { ...fixed.principal, principalId: entry.principalId },
        workspace: { ...fixed.workspace, workspaceId: entry.workspaceId },
      };
    },
  } as unknown as VerifiedInvocationContextPort;
};

const parseBody = async (response: Response): Promise<unknown> => {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (contentType.includes('application/json')) return JSON.parse(text);
  const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
  if (!dataLine) throw new Error(`no SSE data: ${text.slice(0, 120)}`);
  return JSON.parse(dataLine.slice('data:'.length).trim());
};

const rpc = (router: Hono, body: unknown, headers: Record<string, string> = {}) =>
  router.request('/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });

/** Namespace-mounted request: the composition serves the root under '/mcp'. */
const rpcMounted = (app: Hono, body: unknown, headers: Record<string, string> = {}) =>
  app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });

async function initialize(router: Hono, headers: Record<string, string> = {}) {
  const response = await rpc(router, {
    jsonrpc: '2.0',
    id: 'init-1',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '0' } },
  }, headers);
  expect(response.status).toBe(200);
  const notified = await rpc(router, { jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
  expect([200, 202]).toContain(notified.status);
}

async function initializeMounted(app: Hono, headers: Record<string, string> = {}) {
  const response = await rpcMounted(app, {
    jsonrpc: '2.0',
    id: 'init-1',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '0' } },
  }, headers);
  expect(response.status).toBe(200);
  const notified = await rpcMounted(app, { jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
  expect([200, 202]).toContain(notified.status);
}

/** Trusted-context projection from verified facts (test host authority). */
const projectContext = ({
  verified,
  principal,
}: {
  verified: VerifiedInvocationContext;
  principal: McpPrincipal;
}): StpConnectorContext => {
  const tenant = principal.tid ?? verified.workspace.workspaceId;
  return {
    requestId: verified.invocationId,
    correlationId: verified.correlationId,
    auditId: 'audit-composition',
    principal: {
      sub: principal.sub,
      claims: { sub: principal.sub, tid: tenant },
      scopes: [...principal.scopes],
      tenantRef: tenant,
      authTime: verified.issuedAt,
    },
    surface: 'stp',
    session: { mcpSessionId: verified.invocationId },
    tenantRef: tenant,
    workspaceRef: verified.workspace.workspaceId,
    connectorInstanceId: 'connector-memory',
    consentRefs: [],
    grantRefs: [],
    getSecret: async () => {
      throw new Error('no secret store is attached to this composition');
    },
    connectorConfig: {},
    audit: { emit: async () => {} },
    logger: undefined,
  };
};

/** Default verified-passthrough resolver: preserves the authoritative identity. */
const passthroughResolver: McpNamespaceOptions['contextResolver'] = async (identity) => ({
  sub: identity?.clientId ?? 'anonymous',
  clientId: identity?.clientId ?? 'anonymous',
  tid: identity?.tenantRef ?? null,
  scopes: [...(identity?.scopes ?? [])],
});

/**
 * Memory composition fixture for the row 23 negative and isolation cases:
 * counts runner effects and trusted-context projections per dispatch, and
 * records each runner invocation — tool, arguments, identity and
 * projected connector context — so tests can bind a request to everything
 * the runner observed. `invocation` overrides the host invocation guard.
 */
async function memoryComposition(overrides: {
  context?: VerifiedInvocationContextPort;
  resolver?: McpNamespaceOptions['contextResolver'];
  projection?: NonNullable<McpNamespaceOptions['connectorContext']>;
  auth?: ReturnType<typeof auth>;
  invocation?: McpNamespaceOptions['invocation'];
  /** Simulates a host that projects no trusted context for memory dispatch. */
  omitConnectorContext?: boolean;
} = {}) {
  const manifest = createEngramMemoryWireManifest(MEMORY_PROVIDER_MANIFEST);
  const seen: { tool: string; args: unknown; identity: unknown; connectorContext: StpConnectorContext | undefined }[] = [];
  let effects = 0;
  let projections = 0;
  const module = await createMcpNamespaceModule(kernelModules(), {
    registry: await memoryRegistry(),
    tools: manifest.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      schema: tool.inputSchema,
    })),
    runner: {
      run: async (tool, args, identity, connectorContext) => {
        effects += 1;
        seen.push({ tool, args, identity, connectorContext });
        return { ok: true, output: { echoed: true }, auditId: 'composition-audit', redactionClass: 'high' };
      },
    },
    auth: (overrides.auth ?? auth()) as never,
    contextResolver: overrides.resolver ?? passthroughResolver,
    ...(overrides.omitConnectorContext === true
      ? {}
      : {
          connectorContext: async (input) => {
            projections += 1;
            return (overrides.projection ?? projectContext)(input);
          },
        }),
    invocation: overrides.invocation ?? { authorize: async () => ({ allowed: true as const }) },
    createTransport: () => new WebStandardStreamableHTTPServerTransport(),
    generationId: 'test-generation',
  });
  const app = new Hono().route(
    '/mcp',
    module.createRouter(ports(overrides.context ?? verifiedContext({ scopes: ['mcp:tools:invoke'] }))),
  );
  return { app, seen, effects: () => effects, projections: () => projections };
}

describe('mesh mcp composition', () => {
  it('compose/mcp mounts the root under the /mcp namespace and projects the sub and tid claims, the authoritative tenant and the connector context', async () => {
    const manifest = createEngramMemoryWireManifest(MEMORY_PROVIDER_MANIFEST);
    const seen: { tool: string; identity: unknown; connectorContext: StpConnectorContext | undefined }[] = [];
    let projected: { verified: unknown; principal: unknown } | undefined;
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: await memoryRegistry(),
      tools: manifest.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        schema: tool.inputSchema,
      })),
      runner: {
        run: async (tool, _args, identity, connectorContext) => {
          seen.push({ tool, identity, connectorContext });
          return { ok: true, output: { echoed: true }, auditId: 'composition-audit', redactionClass: 'high' };
        },
      },
      auth: auth() as never,
      contextResolver: passthroughResolver,
      connectorContext: ({ verified, principal }) => {
        projected = { verified, principal };
        return projectContext({ verified, principal });
      },
      invocation: { authorize: async () => ({ allowed: true as const }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    expect(module.namespace).toBe('/mcp');
    // The composition serves its root through the namespace mount, never a doubled segment.
    const app = new Hono().route('/mcp', module.createRouter(ports(verifiedContext({ scopes: ['mcp:tools:invoke'] }))));
    const forged = { 'x-mcp-tenant-ref': 't-9', 'x-mcp-scopes': 'mcp:tools:invoke' };
    await initializeMounted(app, forged);
    // No flag hides a tool: the namespace lists the six memory tools.
    const listed = await parseBody(await rpcMounted(app, { jsonrpc: '2.0', id: 'list-1', method: 'tools/list' }, forged));
    const names = ((listed as { result?: { tools?: { name: string }[] } }).result?.tools ?? []).map((tool) => tool.name);
    expect([...names].sort()).toEqual([...MEMORY_TOOL_NAMES].sort());
    // The projected sub and tid claims admit the memory tool at the compiled-plan gate.
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }, forged),
    );
    expect(called).toMatchObject({ result: { isError: false } });
    expect(seen).toEqual([{
      tool: 'engram_memory_search',
      identity: { clientId: 'user-1', tenantRef: 'tenant-1', scopes: ['mcp:tools:invoke'], hasBearer: true },
      connectorContext: expect.anything(),
    }]);
    // The verified facts, never the forged header, reach the trusted context projection.
    expect(projected).toMatchObject({
      verified: { invocationId: 'inv-1', workspace: { workspaceId: 'tenant-1' } },
      principal: { sub: 'user-1', tid: 'tenant-1' },
    });
    const connectorContext = seen[0].connectorContext;
    expect(requireTrustedInvocationContext(connectorContext)).toBe(connectorContext);
    expect(connectorContext).toMatchObject({
      requestId: 'inv-1',
      tenantRef: 'tenant-1',
      principal: { sub: 'user-1', claims: { sub: 'user-1', tid: 'tenant-1' }, tenantRef: 'tenant-1' },
    });
  });

  it('serves the compiled plan over /mcp with verified identity only', async () => {
    const seen: unknown[] = [];
    let effects = 0;
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: await compiledRegistry(),
      tools: [{ name: 'immo_search', description: 'Synthetic', schema: SCHEMA }],
      runner: {
        run: async (_tool, args, identity) => {
          seen.push(identity);
          effects += 1;
          return { ok: true, output: { echo: args }, auditId: 'a', redactionClass: 'low' };
        },
      },
      auth: auth() as never,
      contextResolver: async (identity) => ({
        sub: identity?.clientId ?? 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: identity?.tenantRef ?? null,
        scopes: [...(identity?.scopes ?? [])],
      }),
      invocation: { authorize: async () => ({ allowed: true as const }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    expect(module.namespace).toBe('/mcp');
    expect(module.enabled).toBe(true);
    const router = module.createRouter(ports(verifiedContext()));
    const forged = {
      'x-mcp-client-id': 'mallory',
      'x-mcp-tenant-ref': 't-9',
      'x-mcp-scopes': 'admin:*',
    };
    await initialize(router, forged);
    const called = await parseBody(
      await rpc(router, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'immo_search', arguments: { surface: 80 } },
      }, forged),
    );
    expect(called).toMatchObject({
      result: { isError: false, content: [{ type: 'text', text: '{"echo":{"surface":80}}' }] },
    });
    expect(effects).toBe(1);
    expect(seen).toEqual([{ clientId: 'user-1', tenantRef: 'tenant-1', scopes: ['probe:use'], hasBearer: true }]);
  });

  it('refuses unverified invocations on /mcp with 401 before any effect', async () => {
    let effects = 0;
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: await compiledRegistry(),
      tools: [{ name: 'immo_search', schema: SCHEMA }],
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' };
        },
      },
      auth: auth() as never,
      contextResolver: async () => ({ sub: 'x', clientId: 'x', tid: null, scopes: [] }),
      invocation: { authorize: async () => ({ allowed: true as const }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    const router = module.createRouter(ports(verifiedContext({ fail: true })));
    const response = await rpc(router, {
      jsonrpc: '2.0',
      id: 'init-1',
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '0' } },
    });
    expect(response.status).toBe(401);
    expect(effects).toBe(0);
  });

  it('refuses forged scopes with insufficient_scope and no tool effect', async () => {
    let effects = 0;
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: await compiledRegistry(),
      tools: [{ name: 'immo_search', schema: SCHEMA }],
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' };
        },
      },
      auth: auth() as never,
      contextResolver: async (identity) => ({
        sub: identity?.clientId ?? 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: identity?.tenantRef ?? null,
        scopes: [...(identity?.scopes ?? [])],
      }),
      invocation: { authorize: async () => ({ allowed: true as const }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    const router = module.createRouter(ports(verifiedContext({ scopes: [] })));
    const forged = { 'x-mcp-scopes': 'probe:use' };
    await initialize(router, forged);
    const called = await parseBody(
      await rpc(router, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'immo_search', arguments: { surface: 80 } },
      }, forged),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'insufficient_scope' } } });
    expect(effects).toBe(0);
  });

  it('stops a refused call before any tool effect', async () => {
    let effects = 0;
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: await compiledRegistry(),
      tools: [{ name: 'immo_search', schema: SCHEMA }],
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' };
        },
      },
      auth: auth() as never,
      contextResolver: async () => ({ sub: 'x', clientId: 'x', tid: null, scopes: ['probe:use'] }),
      invocation: { authorize: async () => ({ allowed: false as const, reason: 'denied' }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    const router = module.createRouter(ports(verifiedContext()));
    await initialize(router);
    const called = await parseBody(
      await rpc(router, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'immo_search', arguments: { surface: 80 } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true } });
    expect(effects).toBe(0);
  });

  it('enforces the compiled plan on /invoke with insufficient_scope', async () => {
    let effects = 0;
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: await compiledRegistry(),
      tools: [{ name: 'immo_search', schema: SCHEMA }],
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' };
        },
      },
      auth: auth() as never,
      contextResolver: async (identity) => ({
        sub: identity?.clientId ?? 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: identity?.tenantRef ?? null,
        scopes: [...(identity?.scopes ?? [])],
      }),
      invocation: { authorize: async () => ({ allowed: true as const }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    const router = module.createRouter(ports(verifiedContext()));
    const response = await router.request('/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: 'mesh', capabilityRef: 'immo_search', input: {} }),
    });
    expect(await response.json()).toMatchObject({ error: { code: 'insufficient_scope' } });
    expect(effects).toBe(0);
  });

  it('preserves the verified principal on /invoke', async () => {
    const seenIdentities: unknown[] = [];
    let effects = 0;
    const scopedAuth = {
      ...auth(),
      context: () => ({ sub: 'user-1', clientId: 'c-1', tid: 't-2', scopes: ['probe:use'] }),
    };
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: await compiledRegistry(),
      tools: [{ name: 'immo_search', schema: SCHEMA }],
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: { echo: true }, auditId: 'a', redactionClass: 'low' };
        },
      },
      auth: scopedAuth as never,
      contextResolver: async (identity: unknown) => {
        seenIdentities.push(identity);
        const record = (identity ?? {}) as { clientId?: string; tenantRef?: string; scopes?: string[] };
        return {
          sub: record.clientId ?? 'anonymous',
          clientId: record.clientId ?? 'anonymous',
          tid: record.tenantRef ?? null,
          scopes: [...(record.scopes ?? [])],
        };
      },
      invocation: { authorize: async () => ({ allowed: true as const }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    const router = module.createRouter(ports(verifiedContext()));
    const response = await router.request('/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: 'mesh', capabilityRef: 'immo_search', input: {} }),
    });
    expect(response.status).toBe(200);
    expect(effects).toBe(1);
    expect(seenIdentities).toEqual([
      { clientId: 'c-1', tenantRef: 't-2', scopes: ['probe:use'], hasBearer: true },
    ]);
  });

  it('refuses a bridge tool outside the compiled plan at startup', async () => {
    await expect(
      createMcpNamespaceModule(kernelModules(), {
        registry: await compiledRegistry(),
        tools: [{ name: 'nope.tool', schema: SCHEMA }],
        runner: { run: async () => ({ ok: true, output: {}, auditId: 'a', redactionClass: 'low' }) },
        auth: auth() as never,
        contextResolver: async () => ({ sub: 'x', clientId: 'x', tid: null, scopes: [] }),
        invocation: { authorize: async () => ({ allowed: true as const }) },
        createTransport: () => new WebStandardStreamableHTTPServerTransport(),
        generationId: 'test-generation',
      }),
    ).rejects.toThrow(/not in the compiled plan/);
  });

  it('refuses startup when the platform is unavailable', async () => {
    const dead = (): ClusterMeshModules =>
      ({
        load: async (id: string) => {
          throw new Error(`unavailable: ${id}`);
        },
      }) as unknown as ClusterMeshModules;
    await expect(
      createMcpNamespaceModule(dead(), {
        registry: await compiledRegistry(),
        tools: [],
        runner: { run: async () => ({ ok: false, auditId: 'a', redactionClass: 'low' }) },
        auth: auth() as never,
        contextResolver: async () => ({ sub: 'x', clientId: 'x', tid: null, scopes: [] }),
        invocation: { authorize: async () => ({ allowed: true as const }) },
        createTransport: () => new WebStandardStreamableHTTPServerTransport(),
        generationId: 'test-generation',
      }),
    ).rejects.toThrow();
  });

  it('refuses memory tools on the classic /invoke surface without mesh verification', async () => {
    // Even a fully scoped, claim-matching host principal cannot reach memory
    // tools through /invoke: the classic surface carries no mesh-verified
    // invocation context, so no trusted connector context can be projected.
    const scopedAuth = {
      ...auth(),
      context: () => ({ sub: 'user-1', clientId: 'c-1', tid: 'tenant-1', scopes: ['mcp:tools:invoke'] }),
    };
    const { app, effects, projections } = await memoryComposition({ auth: scopedAuth });
    const response = await app.request('/mcp/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        connectorId: 'mesh',
        capabilityRef: 'engram_memory_search',
        input: { query: 'probe', purpose_ref: 'purpose-composition' },
      }),
    });
    expect(await response.json()).toMatchObject({ error: { code: 'unverified_context' } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('refuses memory dispatch when the resolver defaults sub instead of preserving the verified claim', async () => {
    const { app, effects, projections } = await memoryComposition({
      resolver: async (identity) => ({
        sub: 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: identity?.tenantRef ?? null,
        scopes: [...(identity?.scopes ?? [])],
      }),
    });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'insufficient_claims' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('refuses memory dispatch when the resolved tenant differs from the verified workspace', async () => {
    const { app, effects, projections } = await memoryComposition({
      resolver: async (identity) => ({
        sub: identity?.clientId ?? 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: 'tenant-forged',
        scopes: [...(identity?.scopes ?? [])],
      }),
    });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'insufficient_claims' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('never asserts plan claims the host resolver invented on /invoke', async () => {
    const claimsRegistry = await compiledRegistry({
      ...MANIFEST,
      tools: [{ ...MANIFEST.tools[0]!, requiredClaims: ['sub', 'tid'] }],
    });
    let effects = 0;
    const scopedAuth = {
      ...auth(),
      context: () => ({ sub: 'user-1', clientId: 'c-1', tid: 't-2', scopes: ['probe:use'] }),
    };
    const module = await createMcpNamespaceModule(kernelModules(), {
      registry: claimsRegistry,
      tools: [{ name: 'immo_search', description: 'Synthetic', schema: SCHEMA }],
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' };
        },
      },
      auth: scopedAuth as never,
      contextResolver: passthroughResolver,
      invocation: { authorize: async () => ({ allowed: true as const }) },
      createTransport: () => new WebStandardStreamableHTTPServerTransport(),
      generationId: 'test-generation',
    });
    const router = module.createRouter(ports(verifiedContext()));
    const response = await router.request('/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: 'mesh', capabilityRef: 'immo_search', input: {} }),
    });
    expect(await response.json()).toMatchObject({ error: { code: 'insufficient_claims' } });
    expect(effects).toBe(0);
  });

  it('serves the SDK endpoint at /mcp only — the doubled /mcp/mcp route is gone', async () => {
    const { app } = await memoryComposition();
    const initialize = {
      jsonrpc: '2.0' as const,
      id: 'probe',
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '0' } },
    };
    const posted = await app.request('/mcp/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(initialize),
    });
    expect(posted.status).toBe(404);
    const fetched = await app.request('/mcp/mcp', {
      headers: { accept: 'application/json, text/event-stream' },
    });
    expect(fetched.status).toBe(404);
  });

  it('never dispatches legacy platform root envelopes through the verified root', async () => {
    const { app, effects, projections } = await memoryComposition();
    await initializeMounted(app);
    const legacy = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'legacy-1',
        method: 'tools/call',
        params: {
          connectorId: 'mesh',
          capabilityRef: 'engram_memory_search',
          input: { query: 'probe', purpose_ref: 'purpose-composition' },
        },
      }),
    );
    const body = legacy as { error?: unknown; result?: { isError?: boolean } };
    expect(body.error !== undefined || body.result?.isError === true).toBe(true);
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('keeps independent connector contexts across concurrent verified requests', async () => {
    // Deterministic overlap: the first projection blocks until the second
    // one enters, so both dispatches are in flight together without any
    // timing dependence, and the peak counter proves they really did.
    let inFlight = 0;
    let peakInFlight = 0;
    let release: () => void = () => {};
    const bothProjections = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app, seen, effects, projections } = await memoryComposition({
      context: verifiedContext({
        scopes: ['mcp:tools:invoke'],
        byInvocationId: {
          'inv-a': { principalId: 'user-a', workspaceId: 'tenant-a' },
          'inv-b': { principalId: 'user-b', workspaceId: 'tenant-b' },
        },
      }),
      projection: async (input) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        if (inFlight === 2) release();
        else await bothProjections;
        inFlight -= 1;
        return projectContext(input);
      },
    });
    const header = (id: string) => ({ 'x-cluster-mesh-invocation-id': id });
    await Promise.all([initializeMounted(app, header('inv-a')), initializeMounted(app, header('inv-b'))]);
    const [callA, callB] = await Promise.all([
      rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-a',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'a', purpose_ref: 'pa' } },
      }, header('inv-a')),
      rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-b',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'b', purpose_ref: 'pb' } },
      }, header('inv-b')),
    ]);
    expect(((await parseBody(callA)) as { result?: { isError?: boolean } }).result?.isError).toBe(false);
    expect(((await parseBody(callB)) as { result?: { isError?: boolean } }).result?.isError).toBe(false);
    expect(peakInFlight).toBe(2);
    expect(effects()).toBe(2);
    expect(projections()).toBe(2);
    expect(seen).toHaveLength(2);
    // Bind every original invocation to everything its runner call
    // observed: the arguments it submitted, the identity it dispatched
    // under, and the trusted context projected for it. No observation may
    // mix facts from two requests.
    const expectedByInvocation: Record<string, { query: string; sub: string; tenant: string }> = {
      'inv-a': { query: 'a', sub: 'user-a', tenant: 'tenant-a' },
      'inv-b': { query: 'b', sub: 'user-b', tenant: 'tenant-b' },
    };
    for (const entry of seen) {
      const context = requireTrustedInvocationContext(entry.connectorContext);
      const invocation = context.session.mcpSessionId;
      const expected = expectedByInvocation[invocation];
      expect(expected).toBeDefined();
      expect(entry.tool).toBe('engram_memory_search');
      expect(entry.args).toEqual({ query: expected.query, purpose_ref: `p${expected.query}` });
      expect(entry.identity).toEqual({
        clientId: expected.sub,
        tenantRef: expected.tenant,
        scopes: ['mcp:tools:invoke'],
        hasBearer: true,
      });
      expect(context).toMatchObject({
        requestId: invocation,
        tenantRef: expected.tenant,
        workspaceRef: expected.tenant,
        principal: { sub: expected.sub, claims: { sub: expected.sub, tid: expected.tenant }, tenantRef: expected.tenant },
      });
    }
    expect([...seen].map((entry) => entry.connectorContext?.session.mcpSessionId).sort()).toEqual(['inv-a', 'inv-b']);
  });

  it('refuses memory dispatch when verified scopes are insufficient and forged headers cannot compensate', async () => {
    const { app, effects, projections } = await memoryComposition({
      context: verifiedContext({ scopes: ['mcp:discover'] }),
    });
    const forged = {
      'x-mcp-client-id': 'user-1',
      'x-mcp-tenant-ref': 'tenant-9',
      'x-mcp-scopes': 'mcp:tools:invoke sub tid admin:*',
    };
    await initializeMounted(app, forged);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }, forged),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'insufficient_scope' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('refuses memory dispatch when the resolver widens scopes beyond the verified grant', async () => {
    // The verified grant is strictly weaker than the memory tool requires
    // (mcp:discover only). The resolver mints the full legitimate scope set
    // and more anyway: resolver-supplied scopes are never authority for a
    // verified memory dispatch, so the minted set cannot compensate for the
    // missing verified grant.
    const { app, effects, projections } = await memoryComposition({
      context: verifiedContext({ scopes: ['mcp:discover'] }),
      resolver: async (identity) => ({
        sub: identity?.clientId ?? 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: identity?.tenantRef ?? null,
        scopes: ['mcp:tools:invoke', 'sub', 'tid', 'admin:*'],
      }),
    });
    const forged = { 'x-mcp-scopes': 'mcp:tools:invoke sub tid admin:*' };
    await initializeMounted(app, forged);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }, forged),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'unverified_scopes' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('admits memory dispatch when the resolver only narrows the verified grant', async () => {
    const { app, effects, projections } = await memoryComposition({
      context: verifiedContext({ scopes: ['mcp:tools:invoke', 'mcp:discover'] }),
      resolver: async (identity) => ({
        sub: identity?.clientId ?? 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: identity?.tenantRef ?? null,
        scopes: ['mcp:tools:invoke'],
      }),
    });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: false } });
    expect(effects()).toBe(1);
    expect(projections()).toBe(1);
  });

  it('refuses memory resource reads on the classic surface', async () => {
    const { app, effects, projections } = await memoryComposition();
    const response = await app.request('/mcp/resources/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: 'mesh', capabilityRef: 'engram_memory_search', input: {} }),
    });
    expect(await response.json()).toMatchObject({ error: { code: 'unsupported_operation' } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('prevents connector projection and runner execution when verification fails on the memory composition', async () => {
    const { app, effects, projections } = await memoryComposition({
      context: verifiedContext({ fail: true, scopes: ['mcp:tools:invoke'] }),
    });
    const response = await rpcMounted(app, {
      jsonrpc: '2.0',
      id: 'init-1',
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '0' } },
    });
    expect(response.status).toBe(401);
    // A rejected tools/call never reaches the plan policy, the host guards,
    // the projection or the runner either.
    const callResponse = await rpcMounted(app, {
      jsonrpc: '2.0',
      id: 'call-1',
      method: 'tools/call',
      params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
    });
    expect(callResponse.status).toBe(401);
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('prevents the connector projection when the host invocation guard refuses an admitted memory dispatch', async () => {
    const { app, effects, projections } = await memoryComposition({
      invocation: { authorize: async () => ({ allowed: false as const, reason: 'host refuses this dispatch' }) },
    });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'invocation_refused' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('refuses an admitted memory dispatch when no connector context is projected', async () => {
    // The host projects no trusted context (no connectorContext hook): the
    // memory adapter requires a host-projected context, so the dispatch
    // fails closed before the runner — an unbound memory call must never
    // reach the runner.
    const { app, effects, projections } = await memoryComposition({ omitConnectorContext: true });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'missing_connector_context' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(0);
  });

  it('refuses an admitted memory dispatch when the connector hook projects no context', async () => {
    // Runtime defense: a broken hook that returns no context is treated
    // exactly like an absent hook — no unbound memory call reaches the
    // runner.
    const { app, effects, projections } = await memoryComposition({
      projection: async () => undefined as never,
    });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'missing_connector_context' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(1);
  });

  it('refuses an admitted memory dispatch when the connector hook projects null', async () => {
    // Runtime defense from untyped JavaScript: a broken hook returning
    // null is treated exactly like an absent hook — no unbound memory
    // call reaches the runner.
    const { app, effects, projections } = await memoryComposition({
      projection: async () => null as never,
    });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'missing_connector_context' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(1);
  });

  it('refuses an admitted memory dispatch when the connector hook projects a non-object', async () => {
    // Same defense for any non-object return: only a projected trusted
    // context object may reach the runner.
    const { app, effects, projections } = await memoryComposition({
      projection: async () => 'not-a-context' as never,
    });
    await initializeMounted(app);
    const called = await parseBody(
      await rpcMounted(app, {
        jsonrpc: '2.0',
        id: 'call-1',
        method: 'tools/call',
        params: { name: 'engram_memory_search', arguments: { query: 'probe', purpose_ref: 'purpose-composition' } },
      }),
    );
    expect(called).toMatchObject({ result: { isError: true, _meta: { errorCode: 'missing_connector_context' } } });
    expect(effects()).toBe(0);
    expect(projections()).toBe(1);
  });

  it('keeps the previously exported helper signatures compatible', async () => {
    // The composition module is a public export
    // (`@sentropic/cluster-mesh/compose/mcp`); the helper arity is
    // unchanged since the pre-branch public surface.
    expect(createMcpNamespaceModule.length).toBe(2);
    expect(createRegistryPolicy.length).toBe(1);
    expect(createGuardedRunner.length).toBe(1);
    const registry = await compiledRegistry();
    const principal = { sub: 'user-1', clientId: 'c-1', tid: 't-1', scopes: ['probe:use'] };
    const policy = createRegistryPolicy(registry);
    // Pre-branch direct authorize calls keep their behavior: the fields
    // the branch added to the input are optional and fail closed — no
    // claim is asserted and no memory verdict is implied, so memory
    // dispatch is refused before plan resolution.
    expect(await policy.authorize({ tool: 'immo_search', principal })).toEqual({ allowed: true });
    expect(await policy.authorize({ tool: 'engram_memory_search', principal })).toMatchObject({
      allowed: false,
      reason: 'unverified_context',
    });
    // A pre-branch policy implementation (pre-branch input shape only)
    // still composes through createGuardedRunner with pre-branch options
    // and a plain three-argument runner.
    let effects = 0;
    const guarded = createGuardedRunner({
      contextResolver: async () => principal,
      invocation: { authorize: async () => ({ allowed: true as const }) },
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' };
        },
      },
      policy: {
        authorize: async ({ tool, principal: caller }) =>
          tool === 'immo_search' && caller.scopes.includes('probe:use')
            ? { allowed: true as const }
            : { allowed: false as const, reason: 'legacy-refused' },
      },
    });
    const result = await guarded.run('immo_search', { surface: 80 }, {
      clientId: 'c-1',
      tenantRef: 't-1',
      scopes: ['probe:use'],
      hasBearer: true,
    });
    expect(result.ok).toBe(true);
    expect(effects).toBe(1);
  });

  it('refuses memory dispatch through a permissive custom policy when unverified', async () => {
    // A pre-branch custom policy that ignores the added optional fields
    // and admits everything must not admit memory dispatch on its own:
    // createGuardedRunner enforces the mesh-verified verdict itself,
    // before the policy runs.
    let policyCalls = 0;
    let effects = 0;
    const principal = { sub: 'user-1', clientId: 'c-1', tid: 't-1', scopes: ['mcp:tools:invoke'] };
    const runner = {
      run: async () => {
        effects += 1;
        return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' as const };
      },
    };
    const invocation = { authorize: async () => ({ allowed: true as const }) };
    const permissive = createGuardedRunner({
      contextResolver: async () => principal,
      invocation,
      runner,
      policy: {
        authorize: async () => {
          policyCalls += 1;
          return { allowed: true as const };
        },
      },
    });
    const identity = { clientId: 'c-1', tenantRef: 't-1', scopes: ['mcp:tools:invoke'], hasBearer: true };
    expect(await permissive.run('engram_memory_search', {}, identity)).toMatchObject({
      ok: false,
      error: { code: 'unverified_context' },
    });
    expect(policyCalls).toBe(0);
    expect(effects).toBe(0);
    // Without any policy the verdict is still enforced by the runner.
    const policyLess = createGuardedRunner({
      contextResolver: async () => principal,
      invocation,
      runner,
    });
    expect(await policyLess.run('engram_memory_search', {}, identity)).toMatchObject({
      ok: false,
      error: { code: 'unverified_context' },
    });
    expect(effects).toBe(0);
  });

  it('refuses scope-widened memory dispatch through a permissive custom policy', async () => {
    // Verified, but the resolved principal carries scopes outside the
    // verified grant: the runner refuses before the permissive policy,
    // exactly like the registry policy does for direct callers.
    let policyCalls = 0;
    let effects = 0;
    const guarded = createGuardedRunner({
      contextResolver: async () => ({
        sub: 'user-1',
        clientId: 'c-1',
        tid: 't-1',
        scopes: ['mcp:tools:invoke', 'admin:*'],
      }),
      invocation: { authorize: async () => ({ allowed: true as const }) },
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' as const };
        },
      },
      policy: {
        authorize: async () => {
          policyCalls += 1;
          return { allowed: true as const };
        },
      },
      contextVerified: true,
      scopeAuthority: ['mcp:discover'],
    });
    const identity = { clientId: 'c-1', tenantRef: 't-1', scopes: ['mcp:tools:invoke'], hasBearer: true };
    expect(await guarded.run('engram_memory_search', {}, identity)).toMatchObject({
      ok: false,
      error: { code: 'unverified_scopes' },
    });
    expect(policyCalls).toBe(0);
    expect(effects).toBe(0);
  });

  it('admits verified memory dispatch within scope bounds through a custom policy', async () => {
    // The runner-side guard refuses only outside the verified bounds: a
    // verified dispatch whose resolved scopes stay within the grant
    // still reaches the policy and the runner.
    let effects = 0;
    const guarded = createGuardedRunner({
      contextResolver: async () => ({
        sub: 'user-1',
        clientId: 'c-1',
        tid: 't-1',
        scopes: ['mcp:tools:invoke'],
      }),
      invocation: { authorize: async () => ({ allowed: true as const }) },
      runner: {
        run: async () => {
          effects += 1;
          return { ok: true, output: {}, auditId: 'a', redactionClass: 'low' as const };
        },
      },
      policy: { authorize: async () => ({ allowed: true as const }) },
      contextVerified: true,
      scopeAuthority: ['mcp:tools:invoke', 'mcp:discover'],
    });
    const result = await guarded.run('engram_memory_search', {}, {
      clientId: 'c-1',
      tenantRef: 't-1',
      scopes: ['mcp:tools:invoke'],
      hasBearer: true,
    });
    expect(result.ok).toBe(true);
    expect(effects).toBe(1);
  });
});
