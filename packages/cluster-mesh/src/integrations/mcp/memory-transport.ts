import '../../modules/topology-guard-mcp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  MEMORY_WIRE_PROFILE_ID_V2, requireTrustedInvocationContext, type StpConnectorContext,
} from '@sentropic/mcp-platform/memory';
import type { McpWireBridgeOptions } from '@sentropic/mcp-platform/transport/bridge';
import type { CompiledMcpRegistry } from '@sentropic/mcp-platform/registry';
import type { ClusterMeshModules } from '../../modules/contracts.js';
import { loadMcpPlatformBridge } from '../../loaders/mcp/bridge.js';
import { loadMcpPlatformToolSchemas } from '../../loaders/mcp/tool-schemas.js';
import { loadMcpPlatformResultCodec } from '../../loaders/mcp/result-codec.js';
import { H2A_MANDATE_HEADER, type H2AMandateTrustRootPort } from '../../runtime/h2a-mandate-verifier.js';
import {
  buildSessionContextBinding, mcpMandateVerificationState, readSessionCallerFromMcpMeta,
  type SessionCallerRefV1, type SessionMandateVerificationV1,
} from '../../memory/session-binding.js';
import type { EngramMemoryBuiltin } from './memory.js';

/** The activation of the session context binding at the hop (row 26, SJ-7c). */
export interface EngramMemorySessionBindingActivation {
  /** The row 20 trust root that verifies mandate carriers. Absent: a present carrier
   * is `unverified` and no binding is built for it, while a call with no carrier at
   * all is a confirmed absence and still gets the unassigned binding. */
  readonly mandateTrustRoot?: H2AMandateTrustRootPort;
  /** The t4 ownership check: may this caller bind this session? This is the session-db
   * noting-caller check of row 27b (#1174) — no real implementation exists at this
   * base, so production activation waits for that row: the check is a required part
   * of the activation, and a refusal or a throw gives no binding. */
  assertSessionOwnership(session: SessionCallerRefV1): Promise<boolean>;
}

export interface EngramMemoryTransportDefinition {
  /** Trusted host attachment resolver; model arguments confer no authority. */
  resolveContext(tool: string, args: unknown, signal: AbortSignal): StpConnectorContext | Promise<StpConnectorContext>;
  limits: McpWireBridgeOptions['limits'];
  formatFailure: McpWireBridgeOptions['formatFailure'];
  /** Session context binding at the hop (row 26, SJ-7c). Absent: the hop attaches no
   * session binding and the tool call behaves exactly as before this row. */
  sessionBinding?: EngramMemorySessionBindingActivation;
}

/** The first value of one header, from an SDK headers record or `Headers` instance. */
const hopHeaderValue = (headers: unknown, name: string): string | undefined => {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) return undefined;
  const value = (headers as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : undefined;
};

/** The session binding at the hop (row 26, SJ-7c): the wire carrier of the tool call,
 * the host's authoritative membership identity and the row 20 mandate verification
 * build the one `session_binding` the runtime projects. Every failure fails closed
 * to no binding — the call itself proceeds unchanged: no activation, no v2 wire
 * profile, no carrier, no workspace identity, an ownership refusal, or a mandate
 * that is not a verified `memory:context:assemble` one attaches nothing. */
const attachMcpSessionBinding = async (
  ctx: StpConnectorContext,
  activation: EngramMemorySessionBindingActivation | undefined,
  callContext: { readonly meta?: Record<string, unknown>; readonly headers?: unknown },
  toolArguments: unknown,
): Promise<StpConnectorContext> => {
  const host = ctx.memory;
  if (activation === undefined || host === undefined || ctx.memoryWireProfileId !== MEMORY_WIRE_PROFILE_ID_V2) return ctx;
  const carrier = readSessionCallerFromMcpMeta(callContext.meta);
  const binding = host.binding;
  if (carrier === undefined || binding.workspace_id === undefined) return ctx;
  try {
    if (!(await activation.assertSessionOwnership(carrier))) return ctx;
    const mandate: SessionMandateVerificationV1 = await mcpMandateVerificationState({
      meta: callContext.meta,
      header: hopHeaderValue(callContext.headers, H2A_MANDATE_HEADER),
      trustRoot: activation.mandateTrustRoot,
      now: host.now,
    });
    const sessionBinding = buildSessionContextBinding({
      call: { transport: 'mcp', meta: callContext.meta, toolArguments },
      identity: { tenantId: binding.tenant_id, workspaceId: binding.workspace_id },
      mandateVerification: mandate,
    });
    if (sessionBinding === undefined) return ctx;
    return { ...ctx, memory: { ...host, binding: { ...binding, session_binding: sessionBinding } } };
  } catch {
    return ctx;
  }
};

/** Same native registration for host-owned stdio and HTTP transports. */
export async function registerEngramMemoryTools(server: Server, options: {
  modules: ClusterMeshModules;
  registry: CompiledMcpRegistry;
  builtin: EngramMemoryBuiltin;
  definition: EngramMemoryTransportDefinition;
}): Promise<void> {
  const runtime = options.builtin.runtime();
  if (!runtime) throw new Error('memory MCP builtin has not been selected and compiled');
  const tools = (await runtime.server.listTools()).tools as Tool[];
  for (const tool of tools) {
    const selected = options.registry.resolveTool(tool.name);
    if (selected?.providerId !== options.builtin.providerId || JSON.stringify(selected.inputSchema) !== JSON.stringify(tool.inputSchema)) {
      throw new Error('memory MCP tool differs from the compiled plan');
    }
  }
  const bridge = await loadMcpPlatformBridge(options.modules);
  const schemas = await loadMcpPlatformToolSchemas(options.modules);
  const codec = await loadMcpPlatformResultCodec(options.modules);
  const { McpError } = await import('@modelcontextprotocol/sdk/types.js');
  bridge.registerMcpWireTools(server, tools, {
    run: async (tool, args, callContext) => {
      let ctx: StpConnectorContext;
      try { ctx = requireTrustedInvocationContext(await options.definition.resolveContext(tool, args, callContext.signal)); }
      catch { throw new McpError(-32603, 'Trusted invocation context unavailable'); }
      try {
        const result = await runtime.server.callTool(tool, args,
          await attachMcpSessionBinding(ctx, options.definition.sessionBinding, callContext, args), {
          idempotencyKey: ctx.memory?.binding.idempotency_key,
          elicitationRef: ctx.memory?.binding.elicitation_ref,
        }, callContext.signal);
        return codec.validateMcpWireResult(result, options.definition.limits);
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === -32603) {
          throw new McpError(-32603, 'Trusted invocation context unavailable');
        }
        throw error;
      }
    },
  }, { ...options.definition, schemas: schemas.compileMcpToolSchemas(tools, options.definition.limits) });
}
