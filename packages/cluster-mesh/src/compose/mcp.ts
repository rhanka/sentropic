/**
 * Lot 7 — mesh composition over the compiled plan
 * (`@sentropic/cluster-mesh/compose/mcp`, spec-v8 §3).
 *
 * Preflights the platform leaves (bridge + hono mount) before anything
 * binds, checks bridge/plan coherence (every bridge tool resolves by exact
 * name in the compiled registry), then serves the namespace root through
 * per-request verified servers (the module mounts at `/` under its
 * `/mcp` namespace, so the SDK endpoint answers at `/mcp` — not at the
 * doubled `/mcp/mcp` the old in-namespace `/mcp` route produced; the
 * platform's root JSON-RPC endpoint is shadowed, so legacy intent
 * envelopes never dispatch without the SDK flow and mesh verification).
 * B1: every root request is verified through the mesh
 * verified-invocation context port (401 when unverified); the per-request
 * runner chain uses the verified-derived identity only — client headers are
 * never authority (the bridge forwards the host mount identity only).
 * Authorization chains per call: verified identity → host `contextResolver`
 * → compiled-plan `policy` (`authorizeDispatch`) → host `invocation` guard
 * → host `runner`. A refusal stops before any tool effect. The plan policy
 * asserts the `sub` and `tid` claims only when the resolved principal
 * carries the authoritative values (mesh-verified principal and workspace
 * on the root; host-verified principal on the classic surface) — resolver
 * defaults never assert a claim. Memory tools route through the frozen
 * memory dispatch (`authorizeMemoryDispatch`): they are admitted only on
 * the mesh-verified root pipeline, and the classic `/invoke` surface —
 * which carries no mesh verification — fails them closed with
 * `unverified_context` before any tool effect. A verified memory dispatch
 * is also bounded by the mesh-verified scope grant (`scopeAuthority`):
 * the host resolver may narrow the grant, never widen it — scopes the
 * resolver supplies outside the verified grant fail closed with
 * `unverified_scopes` before plan resolution, so caller-influenced or
 * invented scopes can never compensate for a missing verified grant. The
 * host `connectorContext` hook projects a trusted `StpConnectorContext`
 * for admitted dispatches only (memory composition: the host owns
 * binding, tenant and secrets; the runner receives the projected context
 * as its fourth argument), and an admitted memory dispatch without a
 * projected context is refused (`missing_connector_context`) before the
 * runner runs.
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
import { authorizeDispatch, authorizeMemoryDispatch } from '@sentropic/mcp-platform/transport/dispatch';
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
import { isMemoryToolName, type StpConnectorContext } from '@sentropic/mcp-platform/memory';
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
  /**
   * Host resolver from the verified-derived identity to the dispatch
   * principal. On the verified root, memory dispatch is admitted only
   * when every resolved scope lies within the mesh-verified grant
   * (strict subset check): the resolver may narrow the grant, never
   * widen it. A mixed-namespace mount must therefore not attach
   * host-local scopes outside the verified grant to a principal that
   * also serves memory tools — every memory call would fail closed
   * with `unverified_scopes` even when the grant already covers the
   * required memory scopes.
   */
  contextResolver(
    identity: RequestIdentity | undefined,
  ): McpPrincipal | Promise<McpPrincipal>;
  invocation: McpInvocationGuard;
  createTransport(): WebStandardStreamableHTTPServerTransport;
  /**
   * Host projection of the trusted connector context for memory tools.
   * The host owns binding, tenant and secrets, so it projects the full
   * `StpConnectorContext` from the verified context and the resolved
   * principal; omit the hook when no integration needs one. The hook runs
   * only for dispatches the compiled-plan policy and the host invocation
   * guard admitted, and the runner receives the result as its fourth
   * argument (undefined when absent). An admitted memory dispatch without
   * a projected context is refused (`missing_connector_context`) before
   * the runner runs. The policy and invocation checks run before the
   * projection check by design, so on a mount without this hook an
   * authorization refusal still takes precedence over the missing-context
   * refusal; a null or non-object hook result is refused the same way.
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
 * host invocation guard. The input keeps the pre-branch public signature:
 * the fields the branch added are optional and fail closed when a direct
 * caller omits them — `claims` (authoritative values only, never
 * resolver defaults) asserts no claim, `contextVerified` (the
 * mesh-verified verdict memory dispatch requires, frozen M4 literal-true
 * rule) refuses memory dispatch, and `scopeAuthority` (the mesh-verified
 * scope grant) refuses a verified memory dispatch outside the verified
 * bounds. The composition chain always supplies all three.
 * `createGuardedRunner` enforces the memory verdict and scope bounds
 * itself before delegating, so a policy implementation that ignores the
 * optional fields cannot admit an unverified or scope-widened memory
 * dispatch. Reasons become stable wire error codes, so they must be
 * snake_case codes (see `createRegistryPolicy`: `unverified_context`,
 * `unverified_scopes`).
 */
export interface GuardedRunnerPolicy {
  authorize(input: {
    tool: string;
    principal: McpPrincipal;
    claims?: string[];
    contextVerified?: boolean;
    scopeAuthority?: readonly string[];
  }): Promise<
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
  /**
   * Mesh-verified verdict for memory dispatch: `true` only on a chain the
   * caller established through the mesh verified-invocation context port.
   * Anything else — including the default — fails memory dispatch closed
   * with `unverified_context` before plan resolution. Enforced by
   * `createGuardedRunner` itself, before any policy runs — including
   * with a custom or absent policy.
   */
  contextVerified?: boolean;
  /**
   * Authoritative claim facts behind the `sub` and `tid` plan claims: the
   * mesh-verified principal and workspace on the root, the host-verified
   * principal on the classic surface. A claim is asserted only when the
   * resolved principal carries the authoritative value; absent authority
   * asserts no claim, so claim-gated tools fail closed.
   */
  claimAuthority?: { readonly sub: string; readonly tid: string | null };
  /**
   * Mesh-verified scope grant bounding memory dispatch (the root pipeline's
   * authority, from the verified context): a memory dispatch is admitted
   * only within these scopes — the host resolver may narrow the grant,
   * never widen it. Omitted on chains that carry no memory verdict (the
   * classic surface, direct stdio use); a verified memory dispatch
   * without verified scope bounds fails closed with `unverified_scopes`.
   * Enforced by `createGuardedRunner` itself, before any policy runs.
   */
  scopeAuthority?: readonly string[];
}

/**
 * Compiled-plan policy over `authorizeDispatch` (unknown
 * tool/scope/claims). Memory tools go through `authorizeMemoryDispatch`,
 * which additionally requires the literal-true mesh-verified verdict —
 * the frozen M4 rule — before plan resolution, and a verified memory
 * dispatch is bounded by the mesh-verified scope grant: scopes the host
 * resolver supplies outside the verified grant fail closed with
 * `unverified_scopes` before plan resolution.
 */
export function createRegistryPolicy(registry: CompiledMcpRegistry): GuardedRunnerPolicy {
  return {
    authorize: async ({ tool, principal, claims, contextVerified, scopeAuthority }) => {
      if (isMemoryToolName(tool) && contextVerified === true && !withinVerifiedScopes(principal.scopes, scopeAuthority)) {
        return { allowed: false as const, reason: 'unverified_scopes', status: 403 as const };
      }
      const dispatchPrincipal = {
        sub: principal.sub,
        clientId: principal.clientId,
        scopes: [...principal.scopes],
        // Absent claims assert nothing (fail closed, pre-branch behavior);
        // the composition chain always passes provenance-checked claims.
        claims: [...(claims ?? [])],
      };
      const decision = isMemoryToolName(tool)
        ? authorizeMemoryDispatch({
            registry,
            toolName: tool,
            principal: dispatchPrincipal,
            contextVerified,
          })
        : authorizeDispatch({ registry, toolName: tool, principal: dispatchPrincipal });
      if (decision.allowed) return { allowed: true as const };
      return {
        allowed: false as const,
        reason: decision.code,
        status: (decision.code === 'unknown_tool' ? 409 : 403) as 403 | 409,
      };
    },
  };
}

/**
 * Memory dispatch is bounded by the mesh-verified scope grant: every
 * scope the resolved principal carries must come from the verified
 * context, so the host resolver may narrow the grant but never widen it.
 * A verified memory dispatch without verified scope bounds fails closed.
 */
function withinVerifiedScopes(
  scopes: readonly string[],
  authority: readonly string[] | undefined,
): boolean {
  if (authority === undefined) return false;
  const verified = new Set(authority);
  return scopes.every((scope) => verified.has(scope));
}

/** Chain verified identity → context → plan policy → guard → runner; refusals stop before effects. */
export function createGuardedRunner(options: GuardedRunnerOptions): BridgeRunner {
  return {
    run: async (tool, args, identity) => {
      const principal = await options.contextResolver(identity);
      // Memory dispatch is bounded here, not only in the policy: a
      // custom or pre-branch policy that ignores the added optional
      // fields must never admit an unverified or scope-widened memory
      // call. The registry policy keeps the same checks for direct
      // authorize callers.
      if (isMemoryToolName(tool)) {
        if (options.contextVerified !== true) {
          return refused('unverified_context', 'unverified_context');
        }
        if (!withinVerifiedScopes(principal.scopes, options.scopeAuthority)) {
          return refused('unverified_scopes', 'unverified_scopes');
        }
      }
      if (options.policy !== undefined) {
        const policy = await options.policy.authorize({
          tool,
          principal,
          claims: verifiedClaims(principal, options.claimAuthority),
          contextVerified: options.contextVerified === true,
          scopeAuthority: options.scopeAuthority,
        });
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
  return {
    namespace: '/mcp',
    enabled: true,
    createRouter: ({ context }): Hono => {
      const platformApp = hono.createMcpPlatformHono({
        auth: options.auth,
        connector: {
          invoke: async (request: McpInvocation) => {
            // Classic surface: the host-verified principal is the claim
            // authority, but this surface carries no mesh verification, so
            // the chain runs without a memory verdict — memory tools fail
            // closed here before any tool effect.
            const guardedRunner = createGuardedRunner({
              contextResolver: options.contextResolver,
              invocation: options.invocation,
              runner: options.runner,
              policy,
              claimAuthority: { sub: request.principal.sub, tid: request.principal.tid },
            });
            return guardedRunner.run(
              request.capabilityRef,
              request.input as Parameters<BridgeRunner['run']>[1],
              toRequestIdentity(request.principal),
            );
          },
          readResource: async () =>
            refused('unsupported_operation', 'Resource reads are not served by this namespace'),
        },
      });
      // The composition owns the namespace root: register the per-request
      // verified SDK server before mounting the platform app, so it answers
      // the bare `/mcp` prefix. This shadows the platform's own root
      // JSON-RPC endpoint: previous root clients must adopt the SDK flow,
      // and the doubled `/mcp/mcp` route no longer exists. The
      // connector-intent surface keeps `/invoke` (memory tools fail closed
      // there).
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
        const requestRunner = createGuardedRunner({
          contextResolver: async () => principal,
          invocation: options.invocation,
          runner: {
            run: async (tool, args) => {
              // Admitted dispatch: project the trusted connector context
              // from the verified facts and the resolved principal only —
              // caller input is never part of the projection. Memory
              // dispatch fails closed without a projected context: the
              // memory adapter requires a host-projected context, so an
              // unbound memory call must never reach the runner.
              const connectorContext =
                options.connectorContext === undefined
                  ? undefined
                  : await options.connectorContext({ verified, principal });
              if (
                isMemoryToolName(tool) &&
                (connectorContext == null || typeof connectorContext !== 'object')
              ) {
                return refused('missing_connector_context', 'Memory dispatch requires a projected connector context');
              }
              return options.runner.run(tool, args, toRequestIdentity(principal), connectorContext);
            },
          },
          policy,
          claimAuthority: { sub: verified.principal.principalId, tid: verified.workspace.workspaceId },
          contextVerified: true,
          scopeAuthority: [...verified.scopes],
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
 * Assert the plan claims (`sub`, `tid`) only when the resolved principal
 * carries the authoritative values — the mesh-verified principal and
 * workspace on the root, the host-verified principal on the classic
 * surface. Resolver defaults and invented values never assert a claim, so
 * claim-gated tools fail closed with `insufficient_claims`.
 */
function verifiedClaims(
  principal: McpPrincipal,
  authority: { readonly sub: string; readonly tid: string | null } | undefined,
): string[] {
  if (authority === undefined) return [];
  const claims: string[] = [];
  if (principal.sub !== '' && principal.sub === authority.sub) claims.push('sub');
  if (
    authority.tid !== null &&
    principal.tid !== null &&
    principal.tid !== '' &&
    principal.tid === authority.tid
  ) {
    claims.push('tid');
  }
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
