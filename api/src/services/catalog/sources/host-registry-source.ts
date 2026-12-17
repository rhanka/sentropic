import type { CompiledMcpRegistry } from '@sentropic/cluster-mesh/mcp/registry';
import { authorizeDispatch } from '@sentropic/mcp-platform/transport/dispatch';
import { ARTIFACT_SESSION_CLIENT, artifactCredential, artifactTurnCredential } from '../../artifacts/credentials';
import { invokeHostTool, type HostToolDispatchPort } from '../../artifacts/transport';
import { MEMORY_CATALOG_SOURCE_ID, MEMORY_PROVIDER_ID, memoryOptedIn, type MemoryOptIn } from '../../mcp/cluster-registry';
import type { CatalogSource } from '../source';
import type { ToolEntry } from '../types';
import { isTrustedCatalogContext, revalidateCatalogInvocation, type CatalogRequestContext } from '../request-context';
import type { StandaloneToolHandler } from './standalone-tool-source';

/**
 * The nine fields of `MemoryCatalogCacheKeyV1` (spec 6A §3.3.4):
 * `(tenant_id, principal_id, agent_id, scope_ref, selected_source_id, active_generation,
 * policy_epoch, trust_epoch, read_only)`. A memory view is never reused across a different tuple.
 */
export const MEMORY_CATALOG_CACHE_KEY_FIELDS = [
  'tenant_id', 'principal_id', 'agent_id', 'scope_ref', 'selected_source_id',
  'active_generation', 'policy_epoch', 'trust_epoch', 'read_only',
] as const;

export type MemoryCatalogCacheKeyV1 = {
  readonly [Field in (typeof MEMORY_CATALOG_CACHE_KEY_FIELDS)[number]]: string | boolean;
};

/**
 * Server-owned memory authority of one request. The opt-in is the persisted tenant **and** agent
 * opt-in (BRANCH.md BR24-N3): it comes from a host port because the trusted
 * `CatalogRequestContext` carries no memory field in this row.
 */
export interface MemoryCatalogAuthority extends MemoryOptIn {
  /** The agent whose persisted opt-in was resolved; empty when the caller is not agent-bound. */
  readonly agentId?: string;
  readonly scopeRef: string;
  readonly activeGeneration: string;
  readonly policyEpoch: string;
  readonly trustEpoch: string;
  /** A verified `h2a_context_mandate` claim; row 26 supplies the verdict (BRANCH.md BR24-N2). */
  readonly h2aContextMandateVerified?: boolean;
}
export const memoryCatalogCacheKey = (context: CatalogRequestContext,
  authority: MemoryCatalogAuthority): MemoryCatalogCacheKeyV1 => ({
  tenant_id: context.tenantId,
  principal_id: context.subjectId,
  agent_id: authority.agentId ?? '',
  scope_ref: authority.scopeRef,
  selected_source_id: MEMORY_CATALOG_SOURCE_ID,
  active_generation: authority.activeGeneration,
  policy_epoch: authority.policyEpoch,
  trust_epoch: authority.trustEpoch,
  read_only: context.readOnly,
});

/** Bound on retained memory views: one per security boundary, oldest evicted first. */
const MEMORY_CACHE_ENTRIES = 32;

interface HostRegistryPorts {
  registry(): CompiledMcpRegistry | undefined;
  invoke(name: string, args: Record<string, unknown>, context: CatalogRequestContext): Promise<unknown>;
  /** Persisted tenant+agent memory opt-in and verified facts; absent hides every memory tool. */
  memoryAuthority?(context: CatalogRequestContext): MemoryCatalogAuthority | undefined;
}

/**
 * Request-local projection of the existing immutable compiled plan; no descriptor/view cache.
 * The cached memory projection is `allowedTools`-independent by design: the per-client tool policy
 * is re-applied on every read, so a narrower caller is never served a broader request's view.
 */
export class HostRegistryCatalogSource implements CatalogSource {
  readonly id = 'host-registry';
  readonly kind = 'mcp' as const;
  readonly requiresContext = true;
  /**
   * Memory projections are cached per (nine-field key, verified-claim variant); artifact views are
   * never cached. Both cache inputs are security facts, so no entry outlives its own boundary.
   */
  private readonly memoryViews = new Map<string, readonly ToolEntry[]>();
  constructor(private readonly ports: HostRegistryPorts) {}

  snapshot(context?: CatalogRequestContext): readonly ToolEntry[] {
    if (!isTrustedCatalogContext(context)) return [];
    const registry = this.ports.registry();
    if (!registry) return [];
    const authority = this.ports.memoryAuthority?.(context);
    const claims = authority?.h2aContextMandateVerified === true
      ? ['sub', 'tid', 'h2a_context_mandate'] : ['sub', 'tid'];
    // Product tools share the compiled plan but have a runner only on the generic MCP endpoint.
    const artifacts = this.permitted(this.project(registry, context, claims), context)
      .filter(entry => registry.resolveTool(entry.tool.name)?.providerId === 'sentropic.artifacts');
    // No persisted tenant+agent opt-in means the connector is invisible: not filtered, absent.
    if (authority === undefined || !memoryOptedIn(authority)) return artifacts;
    return [...artifacts, ...this.memoryView(registry, context, authority, claims)];
  }

  getHandler(name: string): StandaloneToolHandler | undefined {
    if (!this.ports.registry()?.resolveTool(name)) return undefined;
    return async (args, context) => {
      const entry = this.snapshot(context).find(entry => entry.metadata.name === name);
      if (!entry) throw new Error('catalog_access_denied');
      const current = await revalidateCatalogInvocation(context, name, args, entry.tool.sideEffect);
      if (!this.snapshot(current).some(entry => entry.metadata.name === name)) throw new Error('catalog_access_denied');
      return this.ports.invoke(name, args, current);
    };
  }

  /** The one projection both providers share: exact names, current authority, no private cache. */
  private project(registry: CompiledMcpRegistry, context: CatalogRequestContext,
    claims: readonly string[]): readonly ToolEntry[] {
    return [...registry.tools].flatMap(([name, resolution]) => {
      // Verified claims, never `[]`: the memory tools require `sub` and `tid` (spec 6A §3.3.4).
      if (!authorizeDispatch({ registry, toolName: name,
        principal: { sub: context.subjectId, clientId: 'sentropic-catalog',
          scopes: ['mcp:tools:invoke'], claims: [...claims] } }).allowed) return [];
      const sideEffect = resolution.entry.mutability !== 'read-only' || resolution.entry.mutatesExternalSystem;
      if (context.readOnly && sideEffect) return [];
      const description = `${resolution.providerId}: ${resolution.capabilityName}`;
      const sourceId = resolution.providerId === MEMORY_PROVIDER_ID ? MEMORY_CATALOG_SOURCE_ID : this.id;
      return [{ kind: 'tool' as const, sourceId, metadata: { name, description },
        tool: { name, description, inputSchema: resolution.inputSchema as Record<string, unknown>, sideEffect } }];
    });
  }

  /** The per-client tool policy is request state, never cache state: applied on every read. */
  private permitted(entries: readonly ToolEntry[], context: CatalogRequestContext): readonly ToolEntry[] {
    return entries.filter(entry => context.allowedTools.includes(entry.metadata.name));
  }

  /**
   * One memory projection per (nine-field key, verified-claim variant): a changed field, or a
   * different mandate verdict, yields a new projection, never a reuse (spec 6A §3.3.4).
   */
  private memoryView(registry: CompiledMcpRegistry, context: CatalogRequestContext,
    authority: MemoryCatalogAuthority, claims: readonly string[]): readonly ToolEntry[] {
    const id = `${JSON.stringify(memoryCatalogCacheKey(context, authority))}|${claims.join(',')}`;
    const cached = this.memoryViews.get(id);
    if (cached !== undefined) return this.permitted(cached, context);
    const view = Object.freeze(this.project(registry, context, claims)
      .filter(entry => registry.resolveTool(entry.tool.name)?.providerId === MEMORY_PROVIDER_ID));
    if (this.memoryViews.size >= MEMORY_CACHE_ENTRIES) {
      const oldest = this.memoryViews.keys().next();
      if (!oldest.done) this.memoryViews.delete(oldest.value);
    }
    this.memoryViews.set(id, view);
    return this.permitted(view, context);
  }
}

/**
 * Both HTTP sessions and verified conversation turns reach the tools through the one host transport
 * dispatcher (`G-FENCE`: `ChatPolicyPorts.tools` → `CatalogExecutionSeam` → here → dispatcher).
 */
export function createHostRegistryCatalogSource(ports: {
  registry(): CompiledMcpRegistry | undefined;
  /** Invocation only: discovery and the ready promise stay the dispatcher's own surface. */
  transport(): Promise<Pick<HostToolDispatchPort, 'invoke'>>;
  memoryAuthority?(context: CatalogRequestContext): MemoryCatalogAuthority | undefined;
}): HostRegistryCatalogSource {
  return new HostRegistryCatalogSource({ registry: ports.registry,
    memoryAuthority: ports.memoryAuthority, async invoke(name, args, context) {
    const identity = { subject: context.subjectId, tenantId: context.tenantId,
      clientId: context.sessionKind === 'http' ? ARTIFACT_SESSION_CLIENT : 'sentropic-turn',
      credentialId: context.sessionKind === 'http' ? artifactCredential('session', context.sessionId)
        : artifactTurnCredential(context.sessionId, context.workspaceId) };
    const authority = ports.memoryAuthority?.(context);
    // The opt-in is forwarded so the dispatcher, not this projection, owns the final refusal.
    const optIn: MemoryOptIn | undefined = authority === undefined ? undefined : authority;
    return invokeHostTool(await ports.transport(), identity, context.workspaceId, ['mcp:tools:invoke'],
      name, args, optIn);
  } });
}
