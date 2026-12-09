/**
 * Lot 7 — mesh composition over the compiled plan
 * (`@sentropic/cluster-mesh/compose/mcp`, spec-v8 §3).
 *
 * Preflights the platform leaves (bridge + hono mount) before anything
 * binds, checks bridge/plan coherence (every bridge tool resolves by exact
 * name in the compiled registry), then serves the namespace root through
 * per-request verified servers (the module mounts at `/` under its
 * `/mcp` namespace, so the SDK endpoint answers at `/mcp` — not at the
 * doubled `/mcp/mcp` the old in-namespace `/mcp` route produced).
 * B1: every root request is verified through the mesh
 * verified-invocation context port (401 when unverified); the per-request
 * runner chain uses the verified-derived identity only — client headers are
 * never authority (the bridge forwards the host mount identity only).
 * Authorization chains per call: verified identity → host `contextResolver`
 * → compiled-plan `policy` (`authorizeDispatch`) → host `invocation` guard
 * → host `runner`. A refusal stops before any tool effect. The classic
 * `/invoke` path routes through the same policy-guarded chain with the
 * host-verified principal. The plan policy projects the verified `sub`
 * and `tid` claims into the dispatch principal, and the host
 * `connectorContext` hook projects a trusted `StpConnectorContext` per
 * request (memory composition: the host owns binding, tenant and secrets;
 * the runner receives the projected context as its fourth argument).
 * Per-request servers are required: a shared
 * server cannot bind per-request verified principals, so `stateful` mounts
 * are unsupported here (the platform host-owned mount keeps its own mode).
 */
import '../modules/topology-guard-mcp.js';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { Server as SdkServer } from '@modelcontextprotocol/sdk/server/index.js';
import type {
  VerifiedInvocationContext,
  VerifiedInvocationContextPort,
} from '@sentropic/contracts';
import { authorizeDispatch } from '@sentropic/mcp-platform/transport/dispatch';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
import { loadMcpPlatformBridge } from '../loaders/mcp/bridge.js';
import { loadMcpPlatformHono } from '../loaders/mcp/hono.js';
import type {
  CompiledMcpRegistry,
  CompiledToolResolution,
} from '@sentropic/mcp-platform/registry';
import type {
  BridgeRunner,
  BridgeTool,
  RequestIdentity,
} from '@sentropic/mcp-platform/transport/bridge';
import type {
  McpHonoOptions,
  McpInvocation,
  McpPrincipal,
} from '@sentropic/mcp-platform/hono';
import type { StpConnectorContext } from '@sentropic/mcp-platform/memory';
import type { AppToolResult } from '@sentropic/mcp-platform/transport/bridge';

export interface McpInvocationGuard {
  authorize(input: {
    operation: 'invoke';
    principal: McpPrincipal;
    tool: string;
  }): Promise<{ allowed: true } | { allowed: false; reason: string; status?: 403 | 409 | 503 }>;
}

/**
 * Bridge runner that can receive a host-projected trusted
 * `StpConnectorContext` (memory composition). The fourth argument is
 * optional, so plain `BridgeRunner` implementations remain compatible.
 */
export interface McpConnectorRunner extends BridgeRunner {
  run(
    tool: string,
    args: Parameters<BridgeRunner['run']>[1],
    identity: RequestIdentity | undefined,
    connectorContext?: StpConnectorContext,
  ): Promise<AppToolResult>;
}

export interface McpNamespaceOptions {
  registry: CompiledMcpRegistry;
  tools: readonly BridgeTool[];
  runner: McpConnectorRunner;
  auth: McpHonoOptions['auth'];
  contextResolver(
    identity: RequestIdentity | undefined,
  ): McpPrincipal | Promise<McpPrincipal>;
  invocation: McpInvocationGuard;
  createTransport(): WebStandardStreamableHTTPServerTransport;
  /**
   * Host projection of the trusted connector context for memory tools.
   * The host owns binding, tenant and secrets, so it projects the full
   * `StpConnectorContext` from the verified context and the resolved
   * principal; omit the hook when no integration needs one. The runner
   * receives the result as its fourth argument (undefined when absent).
   */
  connectorContext?(
    input: { verified: VerifiedInvocationContext; principal: McpPrincipal },
  ): StpConnectorContext | Promise<StpConnectorContext>;
  /**
   * Runtime generation id bound into every verified root invocation
   * (mirrors the mesh invocation context contract; host-supplied).
   */
  generationId: string;
}

/**
 * Compiled-plan policy hook: runs after principal resolution, before the
 * host invocation guard. Reasons become stable wire error codes, so they
 * must be kebab-case plan codes (see `createRegistryPolicy`).
 */
export interface GuardedRunnerPolicy {
  authorize(input: { tool: string; principal: McpPrincipal }): Promise<
    { allowed: true } | { allowed: false; reason: string; status?: 403 | 409 | 503 }
  >;
}

export interface GuardedRunnerOptions {
  contextResolver(
    identity: RequestIdentity | undefined,
  ): McpPrincipal | Promise<McpPrincipal>;
  invocation: McpInvocationGuard;
  runner: BridgeRunner;
  policy?: GuardedRunnerPolicy;
}

/** Compiled-plan policy over `authorizeDispatch` (unknown tool/scope/claims). */
export function createRegistryPolicy(registry: CompiledMcpRegistry): GuardedRunnerPolicy {
  return {
    authorize: async ({ tool, principal }) => {
      const decision = authorizeDispatch({
        registry,
        toolName: tool,
        principal: {
          sub: principal.sub,
          clientId: principal.clientId,
          scopes: [...principal.scopes],
          claims: verifiedPrincipalClaims(principal),
        },
      });
      if (decision.allowed) return { allowed: true as const };
      return {
        allowed: false as const,
        reason: decision.code,
        status: (decision.code === 'unknown_tool' ? 409 : 403) as 403 | 409,
      };
    },
  };
}

type GuardedRun = (
  tool: string,
  args: Parameters<BridgeRunner['run']>[1],
  identity: RequestIdentity | undefined,
) => Promise<AppToolResult>;

/** Chain verified identity → context → plan policy → guard → runner; refusals stop before effects. */
export function createGuardedRunner(options: GuardedRunnerOptions): BridgeRunner {
  return {
    run: async (tool, args, identity) => {
      const principal = await options.contextResolver(identity);
      if (options.policy !== undefined) {
        const policy = await options.policy.authorize({ tool, principal });
        if (!policy.allowed) {
          return {
            ok: false,
            auditId: 'namespace-guard',
            redactionClass: 'low',
            error: { code: policy.reason, message: policy.reason, retriable: false },
          };
        }
      }
      const decision = await options.invocation.authorize({ operation: 'invoke', principal, tool });
      if (!decision.allowed) {
        return {
          ok: false,
          auditId: 'namespace-guard',
          redactionClass: 'low',
          error: { code: 'invocation_refused', message: decision.reason, retriable: false },
        };
      }
      return options.runner.run(tool, args, identity);
    },
  };
}

function refused(code: string, message: string): AppToolResult {
  return {
    ok: false,
    auditId: 'namespace-guard',
    redactionClass: 'low',
    error: { code, message, retriable: false },
  };
}

/**
 * Prepare the `/mcp` namespace at composition startup. Missing or
 * incompatible platform leaves, and bridge tools outside the compiled plan,
 * fail startup before any listener binds.
 */
export async function createMcpNamespaceModule(
  modules: ClusterMeshModules,
  options: McpNamespaceOptions,
): Promise<ClusterMeshHonoNamespaceModule> {
  const [bridge, hono] = await Promise.all([
    loadMcpPlatformBridge(modules),
    loadMcpPlatformHono(modules),
  ]);
  for (const tool of options.tools) {
    const resolution: CompiledToolResolution | undefined = options.registry.resolveTool(tool.name);
    if (resolution === undefined) {
      throw new Error(`Bridge tool '${tool.name}' is not in the compiled plan`);
    }
  }
  const policy = createRegistryPolicy(options.registry);
  const guardedRunner = createGuardedRunner({
    contextResolver: options.contextResolver,
    invocation: options.invocation,
    runner: options.runner,
    policy,
  });
  const guardedRun: GuardedRun = (tool, args, identity) => guardedRunner.run(tool, args, identity);
  return {
    namespace: '/mcp',
    enabled: true,
    createRouter: ({ context }): Hono => {
      const platformApp = hono.createMcpPlatformHono({
        auth: options.auth,
        connector: {
          invoke: async (request: McpInvocation) =>
            guardedRun(
              request.capabilityRef,
              request.input as Parameters<BridgeRunner['run']>[1],
              toRequestIdentity(request.principal),
            ),
          readResource: async () =>
            refused('unsupported_operation', 'Resource reads are not served by this namespace'),
        },
      });
      // The composition owns the namespace root: register the per-request
      // verified SDK server before mounting the platform app, so it answers
      // the bare `/mcp` prefix (the platform's own root JSON-RPC endpoint
      // stays reachable only where nothing shadows it; the connector-intent
      // surface keeps `/invoke`).
      const router = new Hono();
      router.all('/', async (c) => {
        const verified = await verifyMcpInvocation(context, options.generationId, c);
        if (verified === null) {
          return c.json(
            {
              error: {
                code: 'unverified_invocation',
                message: 'Invocation context could not be verified.',
              },
            },
            401,
          );
        }
        const principal = await options.contextResolver(identityFromVerified(verified));
        const connectorContext =
          options.connectorContext === undefined
            ? undefined
            : await options.connectorContext({ verified, principal });
        const requestRunner = createGuardedRunner({
          contextResolver: async () => principal,
          invocation: options.invocation,
          runner: {
            run: (tool, args) =>
              options.runner.run(tool, args, toRequestIdentity(principal), connectorContext),
          },
          policy,
        });
        const server = new SdkServer(
          { name: '@sentropic/cluster-mesh/mcp', version: '0.18.0' },
          { capabilities: { tools: {} } },
        );
        bridge.registerBridgeTools(server, options.tools, requestRunner);
        const transport = options.createTransport();
        await server.connect(transport);
        return transport.handleRequest(c.req.raw);
      });
      router.route('/', platformApp);
      return router;
    },
  };
}

/** Derive the runner identity from the verified context (never client headers). */
function identityFromVerified(verified: VerifiedInvocationContext): RequestIdentity {
  return {
    clientId: verified.principal.principalId,
    tenantRef: verified.workspace.workspaceId,
    scopes: [...verified.scopes],
    hasBearer: true,
  };
}

/**
 * Project the plan-relevant claims from the resolved principal: `sub` when
 * set, `tid` when set. Fail-closed: memory tools require both, so an absent
 * claim is simply not asserted and the compiled plan refuses the dispatch.
 */
function verifiedPrincipalClaims(principal: McpPrincipal): string[] {
  const claims: string[] = [];
  if (principal.sub !== '') claims.push('sub');
  if (principal.tid !== null && principal.tid !== '') claims.push('tid');
  return claims;
}

/** Derive the runner identity from a host-verified principal (never client headers). */
function toRequestIdentity(principal: McpPrincipal): RequestIdentity {
  return {
    clientId: principal.clientId,
    ...(principal.tid === null ? {} : { tenantRef: principal.tid }),
    scopes: [...principal.scopes],
    hasBearer: true,
  };
}

async function verifyMcpInvocation(
  context: VerifiedInvocationContextPort,
  generationId: string,
  c: {
    req: {
      method: string;
      path: string;
      header(name: string): string | undefined;
    };
  },
): Promise<VerifiedInvocationContext | null> {
  const invocationId = c.req.header('x-cluster-mesh-invocation-id') ?? randomUUID();
  const evidence = c.req.header('x-cluster-mesh-evidence');
  try {
    return await context.verify({
      invocationId,
      correlationId: c.req.header('x-correlation-id') ?? invocationId,
      generationId,
      method: c.req.method,
      path: c.req.path,
      ...(evidence === undefined ? {} : { authorizationEvidenceRef: evidence }),
    });
  } catch {
    return null;
  }
}
