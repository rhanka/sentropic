import '../../modules/topology-guard-mcp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  MEMORY_WIRE_PROFILE_ID_V2, requireTrustedInvocationContext, type SessionContextBindingV1, type StpConnectorContext,
} from '@sentropic/mcp-platform/memory';
import type { McpWireBridgeOptions } from '@sentropic/mcp-platform/transport/bridge';
import type { CompiledMcpRegistry } from '@sentropic/mcp-platform/registry';
import type { ClusterMeshModules } from '../../modules/contracts.js';
import { loadMcpPlatformBridge } from '../../loaders/mcp/bridge.js';
import { loadMcpPlatformToolSchemas } from '../../loaders/mcp/tool-schemas.js';
import { loadMcpPlatformResultCodec } from '../../loaders/mcp/result-codec.js';
import type { H2AMandateTrustRootPort } from '../../runtime/h2a-mandate-verifier.js';
import {
  buildSessionContextBinding, mcpMandateVerificationState, readSessionCallerFromMcpMeta, readSessionMandateHeader,
  type SessionCallerRefV1, type SessionMemoryIdentityV1, type SessionMandateVerificationV1,
} from '../../memory/session-binding.js';
import type { EngramMemoryBuiltin } from './memory.js';

/** The brand of the production session-binding activation (R4-2): only
 * `createEngramMemorySessionBindingActivation` sets it, and
 * `registerEngramMemoryTools` refuses a session binding that does not carry
 * it — a literal `{ assertSessionOwnership }` that bypasses the fail-closed
 * factory never registers. The one explicit test seam is importing this
 * brand; production code always takes the factory. */
export const ENGRAM_MEMORY_SESSION_BINDING_ACTIVATION_BRAND: unique symbol = Symbol('sentropic:EngramMemorySessionBindingActivation');

/** The activation of the session context binding at the hop (row 26, SJ-7c). */
export interface EngramMemorySessionBindingActivation {
  /** Marks the activation as the factory's (R4-2): set only by
   * `createEngramMemorySessionBindingActivation`, checked at transport
   * registration. */
  readonly [ENGRAM_MEMORY_SESSION_BINDING_ACTIVATION_BRAND]: 'EngramMemorySessionBindingActivation';
  /** The row 20 trust root that verifies mandate carriers. Absent: a present carrier
   * is `unverified` and no binding is built for it, while a call with no carrier at
   * all is a confirmed absence and still gets the unassigned binding. */
  readonly mandateTrustRoot?: H2AMandateTrustRootPort;
  /** The t4 ownership check: may this caller bind this session? This is the session-db
   * noting-caller check of row 27b (#1174) — the real implementation is the session
   * entries reader that row supplies, and the production activation refuses to build
   * without it (B1, `createEngramMemorySessionBindingActivation`): fail closed, never
   * a silently permissive check. A refusal and a throw give no binding, and the
   * admission compares two non-empty identifiers (R4-1): an empty or missing subject
   * or principal is a refusal, never an accidental equality of two unknowns. The
   * decision is bound to the caller it is about (N3): the check receives the session
   * and the authoritative caller below, never a request-scoped closure. */
  assertSessionOwnership(check: EngramMemorySessionOwnershipCheckV1): Promise<boolean>;
}

/** The input of the t4 ownership check (N3): the session to bind and the
 * authoritative caller of the call as this hop verified it — the authenticated
 * principal and the caller's membership identity, explicit members. */
export interface EngramMemorySessionOwnershipCheckV1 {
  readonly session: SessionCallerRefV1;
  /** The authenticated principal of the call. */
  readonly principalRef: string;
  /** The caller's verified memory identity: authoritative tenant and workspace. */
  readonly identity: SessionMemoryIdentityV1;
}

/** The row 27b session-entries reader (#1174): the neutral session-db noting-caller
 * record cluster-mesh reads, never the engram journal (SJ:246). `getSessionEntry`
 * returns the entry of a session — `subjectRef` names the caller that noted it —
 * or undefined when nobody noted it. */
export interface EngramMemorySessionEntriesReaderV1 {
  getSessionEntry(session: SessionCallerRefV1): Promise<{ readonly subjectRef: string } | undefined>;
}

/** A non-empty identifier: the t4 admission compares two identifiers with
 * content, never two unknowns that happen to be equal (R4-1) — an empty or
 * whitespace subject or principal admits nobody. */
const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length !== 0;

/** The production activation of the session binding (B1): the session-entries
 * reader is a required input, an enforced dependency rather than a documented
 * hope. Without it no caller-noted session can be established, and the
 * activation is refused with an explicit error — fail closed, never a silently
 * permissive activation. The ownership check it wires admits only the caller
 * whose session entry named it — the entry and the principal must both be
 * non-empty identifiers before they are compared — and a reader that throws is
 * refused by the attach; the cross-caller case stays t4, held open until the
 * row 27b session-db lands and supplies this reader. */
export function createEngramMemorySessionBindingActivation(input: {
  readonly sessionEntries: EngramMemorySessionEntriesReaderV1;
  readonly mandateTrustRoot?: H2AMandateTrustRootPort;
}): EngramMemorySessionBindingActivation {
  if (input === null || typeof input !== 'object' || typeof input.sessionEntries?.getSessionEntry !== 'function') {
    throw new Error('session binding activation requires the session-entries reader (the row 27b session-db noting-caller record): without it the ownership check cannot run, and the activation fails closed');
  }
  const { sessionEntries, mandateTrustRoot } = input;
  return {
    [ENGRAM_MEMORY_SESSION_BINDING_ACTIVATION_BRAND]: 'EngramMemorySessionBindingActivation',
    ...(mandateTrustRoot === undefined ? {} : { mandateTrustRoot }),
    assertSessionOwnership: async (check) => {
      // Fail closed on every unknown: no entry, an entry that is not a
      // record, an empty or malformed subject or principal, an entry that
      // names another caller, or a reader that throws (the attach refuses
      // on the throw). An accidental equality of two unknowns — an
      // untyped adapter's `undefined === undefined`, or `'' === ''` —
      // admits nobody (R4-1).
      const entry = await sessionEntries.getSessionEntry(check.session);
      if (entry === null || typeof entry !== 'object') return false;
      return isIdentifier(entry.subjectRef) && isIdentifier(check.principalRef) && entry.subjectRef === check.principalRef;
    },
  };
}

/** The registration guard of the brand (R4-2): true only for an activation the
 * factory built — a structural literal that happens to satisfy the interface
 * carries no brand and is refused. */
const isEngramMemorySessionBindingActivation = (value: unknown): value is EngramMemorySessionBindingActivation =>
  typeof value === 'object' && value !== null
  && (value as Record<symbol, unknown>)[ENGRAM_MEMORY_SESSION_BINDING_ACTIVATION_BRAND] === 'EngramMemorySessionBindingActivation';

export interface EngramMemoryTransportDefinition {
  /** Trusted host attachment resolver; model arguments confer no authority. */
  resolveContext(tool: string, args: unknown, signal: AbortSignal): StpConnectorContext | Promise<StpConnectorContext>;
  limits: McpWireBridgeOptions['limits'];
  formatFailure: McpWireBridgeOptions['formatFailure'];
  /** Session context binding at the hop (row 26, SJ-7c). Absent: the hop attaches no
   * session binding and the tool call behaves exactly as before this row. The activation
   * must be the factory's branded one: transport registration refuses any unbranded
   * literal (R4-2). */
  sessionBinding?: EngramMemorySessionBindingActivation;
}

/** The session binding at the hop (row 26, SJ-7c): the wire carrier of the tool call,
 * the host's authoritative membership identity and the row 20 mandate verification
 * build the one `session_binding` the runtime projects. With the activation present
 * this attach owns `session_binding` on the context (N1), and the ownership is
 * total over the member's shape (R3-1): every refusal returns a context with no
 * session binding member at all — one that arrived pre-attached, one explicitly
 * set to `undefined`, or one inherited from a prototype never survives a refusal,
 * and the member is omitted, never set to `undefined`: a present-but-undefined
 * key fails the closed-record validation. Success attaches the freshly built
 * binding, never a value that was already there. With no activation the hop owns
 * the member not at all: it attaches nothing, consults no ownership, and a
 * binding that arrived pre-attached rides through unchanged, exactly as before
 * this row — the activation alone, never the call, is what makes the hop own the
 * member. The call itself always proceeds unchanged: no activation, no v2 wire
 * profile, no carrier, no workspace identity, an ownership refusal, or a mandate
 * that is not a verified `memory:context:assemble` one attaches nothing. */
const attachMcpSessionBinding = async (
  ctx: StpConnectorContext,
  activation: EngramMemorySessionBindingActivation | undefined,
  callContext: { readonly meta?: Record<string, unknown>; readonly headers?: unknown },
  toolArguments: unknown,
): Promise<StpConnectorContext> => {
  // No activation supplied: the hop attaches nothing and the call behaves
  // exactly as before this row.
  if (activation === undefined) return ctx;
  const host = ctx.memory;
  const refused = (): StpConnectorContext => {
    // Member presence, never the value (R3-1): an own member set to `undefined`
    // and one inherited from a prototype are both present. The strip rebuilds
    // the binding record from its own members, so after a refusal the member is
    // absent outright, not undefined.
    if (host === undefined || !('session_binding' in host.binding)) return ctx;
    const { session_binding: _preExisting, ...binding } = host.binding;
    return { ...ctx, memory: { ...host, binding } };
  };
  if (host === undefined || ctx.memoryWireProfileId !== MEMORY_WIRE_PROFILE_ID_V2) return refused();
  const binding = host.binding;
  const carrier = readSessionCallerFromMcpMeta(callContext.meta);
  if (carrier === undefined || binding.workspace_id === undefined) return refused();
  const identity: SessionMemoryIdentityV1 = { tenantId: binding.tenant_id, workspaceId: binding.workspace_id };
  try {
    if (!(await activation.assertSessionOwnership({ session: carrier, principalRef: ctx.principal.sub, identity }))) return refused();
    const mandate: SessionMandateVerificationV1 = await mcpMandateVerificationState({
      meta: callContext.meta,
      header: readSessionMandateHeader(callContext.headers),
      trustRoot: activation.mandateTrustRoot,
      now: host.now,
    });
    const sessionBinding = buildSessionContextBinding({
      call: { transport: 'mcp', meta: callContext.meta, toolArguments },
      identity,
      mandateVerification: mandate,
    });
    if (sessionBinding === undefined) return refused();
    return { ...ctx, memory: { ...host, binding: { ...binding, session_binding: sessionBinding } } };
  } catch {
    return refused();
  }
};

/** One tool call a host makes in its own process, below any MCP transport. */
export interface EngramMemoryToolCall {
  readonly tool: string;
  readonly args: unknown;
  readonly signal: AbortSignal;
  /** The workspace the trusted context must name. */
  readonly scope: { readonly tenantId: string; readonly workspaceId: string };
  /** The binding the service built from the verified session of this very call. */
  readonly session: SessionContextBindingV1;
  /** Trusted host attachment resolver; model arguments confer no authority. */
  resolveContext(): unknown;
}

/** The in-process road to the governed tools: the host's trusted context, the
 * session binding of the call and the producer server, answered with the
 * published envelope. The call owns `session_binding` as the hop does: one that
 * arrives pre-attached never survives, and only the v2 profile carries it. */
export async function callEngramMemoryTool(builtin: EngramMemoryBuiltin, call: EngramMemoryToolCall): Promise<Record<string, unknown>> {
  const runtime = builtin.runtime();
  if (!runtime) throw new Error('memory MCP builtin has not been selected and compiled');
  const ctx = requireTrustedInvocationContext(await call.resolveContext() as StpConnectorContext | undefined);
  const host = ctx.memory;
  if (host === undefined || host.binding.tenant_id !== call.scope.tenantId || host.binding.workspace_id !== call.scope.workspaceId) {
    throw new Error('the trusted context names another scope than the memory service');
  }
  const { session_binding: _preAttached, ...own } = host.binding;
  const binding = ctx.memoryWireProfileId === MEMORY_WIRE_PROFILE_ID_V2 ? { ...own, session_binding: call.session } : own;
  const { structuredContent } = await runtime.server.callTool(call.tool, call.args, { ...ctx, memory: { ...host, binding } },
    { idempotencyKey: binding.idempotency_key, elicitationRef: binding.elicitation_ref }, call.signal);
  if (structuredContent === null || typeof structuredContent !== 'object' || typeof (structuredContent as { ok?: unknown }).ok !== 'boolean') {
    throw new Error('the memory tool answered without its published envelope');
  }
  return structuredContent as Record<string, unknown>;
}

/** Same native registration for host-owned stdio and HTTP transports. */
export async function registerEngramMemoryTools(server: Server, options: {
  modules: ClusterMeshModules;
  registry: CompiledMcpRegistry;
  builtin: EngramMemoryBuiltin;
  definition: EngramMemoryTransportDefinition;
}): Promise<void> {
  const runtime = options.builtin.runtime();
  if (!runtime) throw new Error('memory MCP builtin has not been selected and compiled');
  // The production road to a session binding is the factory and its fail-closed
  // session-entries check (R4-1): an unbranded activation literal that bypassed
  // the factory never registers (R4-2).
  if (options.definition.sessionBinding !== undefined && !isEngramMemorySessionBindingActivation(options.definition.sessionBinding)) {
    throw new Error('session binding activation is unbranded: build it with createEngramMemorySessionBindingActivation, the one fail-closed road to a session binding at this hop');
  }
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
