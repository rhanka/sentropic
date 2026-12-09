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
import type { VerifiedInvocationContextPort } from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import { MEMORY_PROVIDER_MANIFEST } from '@sentropic/engram/mcp-memory';
import {
  MEMORY_TOOL_NAMES,
  requireTrustedInvocationContext,
  type StpConnectorContext,
} from '@sentropic/mcp-platform/memory';
import { computeManifestDigest } from '@sentropic/mcp-platform/tool-configuration';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { ClusterMeshModules } from '../src/modules/contracts.js';
import { createMcpNamespaceModule } from '../src/compose/mcp.js';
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

async function compiledRegistry() {
  const facade = createMcpRegistry({ modules: kernelModules() });
  facade.register({
    manifest: MANIFEST,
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
    compatibility: { immo: { manifestDigest: computeManifestDigest(MANIFEST) } },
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
} = {}): VerifiedInvocationContextPort =>
  ({
    verify: async (input: unknown) => {
      void input;
      if (options.fail === true) throw new Error('unverified-test');
      return {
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
    },
  }) as unknown as VerifiedInvocationContextPort;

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
      contextResolver: async (identity) => ({
        sub: identity?.clientId ?? 'anonymous',
        clientId: identity?.clientId ?? 'anonymous',
        tid: identity?.tenantRef ?? null,
        scopes: [...(identity?.scopes ?? [])],
      }),
      connectorContext: ({ verified, principal }) => {
        projected = { verified, principal };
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
});
