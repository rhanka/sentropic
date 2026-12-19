import { authorizeDispatch } from '@sentropic/mcp-platform/transport/dispatch';
import type { HttpRequest, HttpResponse } from '@sentropic/artifacts/http';
import { ArtifactProfileInputError } from '@sentropic/artifacts/mcp-core';
import { ArtifactOperationError } from '@sentropic/artifacts/server/outcome-contract';
import type { CompiledMcpRegistry, RegistryDefinition } from '@sentropic/cluster-mesh/mcp/registry';
import { APP_P1_MANIFEST_DIGEST, MEMORY_CATALOG_SOURCE_ID, MEMORY_CONNECTOR_ID, MEMORY_PROVIDER_ID,
  compileAppMcpRegistry, memoryOptedIn, type AppMcpRegistryOptions, type MemoryOptIn } from '../mcp/cluster-registry';
import type { createArtifactHost } from './composition';
import type { ArtifactHostIdentity } from './authorization';
import { isToolPermitted } from '../mcp/client-policy';

type Host = Pick<ReturnType<typeof createArtifactHost>, 'profile' | 'bind'>;
const refused = (status: number): HttpResponse => ({ status, body: { error: status === 400 ? 'invalid_request' : 'access_denied' } });

/** Host extensions of the one compiled plan; omitted fields keep today's artifacts-only plan. */
export interface ArtifactTransportCompileOptions {
  /** The Engram memory builtin; materialized only when `selection` names its provider. */
  readonly memory?: AppMcpRegistryOptions['memory'];
  readonly registrations?: readonly RegistryDefinition[];
  readonly selection?: readonly string[];
  readonly configurations?: Record<string, Record<string, unknown>>;
  readonly compatibility?: AppMcpRegistryOptions['compatibility'];
  readonly bindings?: AppMcpRegistryOptions['bindings'];
  /**
   * Availability of the artifacts provider inside this plan. `sentropic.artifacts` is gated on
   * `artifactHostEnabled()`; the other providers in the same plan (product, memory) stay
   * discoverable and invokable when the artifact host is off.
   */
  readonly enabled?: () => boolean;
}

/** One startup plan; both transports delegate effects to the same W1 service. */
export function createArtifactTransport(host: Host, options: ArtifactTransportCompileOptions = {}) {
  const { profile } = host;
  const isArtifactsEnabled = options.enabled ?? (() => true);
  const ready = compileAppMcpRegistry({
    artifacts: { profile, app: { profileDigest: profile.profileDigest, selectedCapabilities: profile.selectedCapabilities,
      execute: async () => { throw new Error('Registry compilation cannot execute an artifact'); } },
    createInvocation: () => { throw new Error('Registry compilation cannot bind a credential'); } },
    memory: options.memory,
    registrations: options.registrations,
    selection: [...(options.selection ?? ['sentropic.artifacts'])],
    configurations: options.configurations ?? { 'sentropic.artifacts': {} },
    bindings: options.bindings ?? {},
    compatibility: options.compatibility ?? { 'sentropic.artifacts': {
      manifestDigest: APP_P1_MANIFEST_DIGEST } },
  }).then(result => {
    if (!result.ok) throw new Error(`App registry compilation refused: ${JSON.stringify(result.diagnostics)}`);
    return result.registry;
  });
  // Startup awaits this promise; also mark rejection observed during concurrent module loading.
  void ready.catch(() => undefined);
  return {
    ready,
    async discover(identity: ArtifactHostIdentity, workspaceId: string, scopes: readonly string[]) {
      if (!scopes.includes('mcp:discover')) return [];
      // A disabled artifact host publishes no artifact tool, but the same plan keeps serving its
      // other providers: only this provider's names are withheld.
      if (!isArtifactsEnabled()) return [];
      const registry = await ready;
      try {
        await host.bind(identity, workspaceId);
      } catch (error) {
        // No bindable workspace for this identity: hide the registry tools, keep tools/list answering
        // so the dispatcher can still list host tools (workspaces_list). Any other failure propagates.
        if (error instanceof ArtifactOperationError && error.kind === 'access_denied') return [];
        throw error;
      }
      // This transport owns the artifacts provider only. A plan that also compiles the memory
      // provider must not leak (nor duplicate) its tools here: the dispatcher appends the memory
      // names itself, behind the persisted opt-in.
      return [...registry.tools].filter(([name, tool]) =>
        tool.providerId === 'sentropic.artifacts' && isToolPermitted(identity.clientId, name))
        .map(([name, tool]) => ({ name, inputSchema: tool.inputSchema }));
    },
    async invoke(identity: ArtifactHostIdentity, workspaceId: string, scopes: readonly string[], tool: string, args: unknown) {
      // Per-client read-only allowlist (DEC-116 parity): a restricted client sees and calls reads only.
      if (!isToolPermitted(identity.clientId, tool)) return refused(403);
      const registry = await ready;
      const decision = authorizeDispatch({ registry, toolName: tool,
        principal: { sub: identity.subject, clientId: identity.clientId, scopes: [...scopes],
          claims: ['sub', 'tid'] } });
      if (!decision.allowed) return refused(decision.code === 'unknown_tool' ? 404 : 403);
      // Fail-closed 403/404 stay ahead of this 501 so a disabled host never leaks authority.
      if (!isArtifactsEnabled()) return { status: 501, body: { error: 'artifact_host_disabled' } };
      try {
        profile.validate(tool, args);
        return await (await host.bind(identity, workspaceId)).mcp({ tool, args });
      } catch (error) { return refused(error instanceof ArtifactProfileInputError ? 400 : 403); }
    },
    async http(identity: ArtifactHostIdentity, workspaceId: string, request: Omit<HttpRequest, 'actorId' | 'storageScopeId'>) {
      await ready;
      const capability = profile.capabilityForRoute(request.method, request.path);
      if (!capability) return refused(404);
      if (!isArtifactsEnabled()) return { status: 501, body: { error: 'artifact_host_disabled' } };
      try {
        if (request.method === 'POST') profile.validate(capability, request.body ?? {}, request.idempotencyKey);
        return await (await host.bind(identity, workspaceId)).http(request);
      } catch (error) { return refused(error instanceof ArtifactProfileInputError ? 400 : 403); }
    },
  };
}
export type ArtifactTransport = ReturnType<typeof createArtifactTransport>;

/**
 * The one host transport seam: artifacts discovery/invocation plus the optional memory
 * connector. `ArtifactTransport` satisfies it unchanged, so every existing caller keeps working
 * and an unconfigured host simply answers no memory tool.
 */
export interface HostToolDispatchPort {
  readonly ready: Promise<CompiledMcpRegistry>;
  discover(identity: ArtifactHostIdentity, workspaceId: string, scopes: readonly string[],
    optIn?: MemoryOptIn): Promise<Array<{ name: string; inputSchema: unknown }>>;
  invoke(identity: ArtifactHostIdentity, workspaceId: string, scopes: readonly string[], tool: string,
    args: unknown, optIn?: MemoryOptIn): Promise<HttpResponse>;
}

/** Verified, server-owned facts of one memory invocation; no request or model JSON may fill them. */
export interface HostMemoryInvocation {
  readonly identity: ArtifactHostIdentity;
  readonly workspaceId: string;
  readonly scopes: readonly string[];
  /** The authoritative tenant, never a workspace id (spec 6A §3.3.2). */
  readonly tenantId: string;
  readonly providerId: string;
  readonly connectorId: string;
  readonly sourceId: string;
  readonly claims: readonly string[];
}

/** The compiled memory dispatch (`CompiledMemoryDispatch` with a `StpConnectorContext`). */
export interface HostMemoryConnector {
  invoke(tool: string, args: unknown, invocation: HostMemoryInvocation & { readonly optIn: Required<MemoryOptIn> })
    : Promise<HttpResponse>;
}

/** A hosted provider runner (`sentropic.h2a`, `sentropic.track`) keyed by its compiled providerId. */
export interface HostProviderRunner {
  invoke(tool: string, args: unknown, invocation: HostMemoryInvocation): Promise<HttpResponse>;
}

export type McpHostTransportDispatcher = HostToolDispatchPort;

/**
 * Forward one host tool invocation. The optional opt-in is appended only when it has a value, so a
 * caller without memory keeps the historical five-argument call shape of the transport contract.
 */
export const invokeHostTool = (port: Pick<HostToolDispatchPort, 'invoke'>, identity: ArtifactHostIdentity,
  workspaceId: string, scopes: readonly string[], tool: string, args: unknown,
  optIn?: MemoryOptIn): Promise<HttpResponse> => optIn === undefined
  ? port.invoke(identity, workspaceId, scopes, tool, args)
  : port.invoke(identity, workspaceId, scopes, tool, args, optIn);

const claimsFor = (): readonly string[] => ['sub', 'tid'];
const verifiedOptIn: Required<MemoryOptIn> = { tenantEnabled: true, agentEnabled: true };

/** The closed projection the memory and hosted runners receive; never assembled from request JSON. */
const hostInvocation = (identity: ArtifactHostIdentity, workspaceId: string, scopes: readonly string[],
  providerId: string, connectorId: string, sourceId: string): HostMemoryInvocation => ({
  identity, workspaceId, scopes, tenantId: identity.tenantId, providerId, connectorId, sourceId,
  claims: claimsFor(),
});

/**
 * One dispatcher above `ArtifactTransport` (spec 6A §3.3.3). Every permitted call is routed by the
 * `decision.providerId` of the single compiled plan — never by the tool name or the connector the
 * caller claims — and a memory call needs the persisted tenant **and** agent opt-in first.
 */
export function createMcpHostTransportDispatcher(ports: {
  /** The one compiled plan, shared with discovery, dispatch and the catalogue projection. */
  registry: Promise<CompiledMcpRegistry>;
  artifacts: Pick<HostToolDispatchPort, 'discover' | 'invoke'>;
  memory?: HostMemoryConnector;
  providers?: Readonly<Record<string, HostProviderRunner>>;
}): McpHostTransportDispatcher {
  const memoryAvailable = async (): Promise<boolean> => (await ports.registry).providers.has(MEMORY_PROVIDER_ID);
  return {
    ready: ports.registry,
    async discover(identity, workspaceId, scopes, optIn) {
      const published = await ports.artifacts.discover(identity, workspaceId, scopes, optIn);
      if (!scopes.includes('mcp:discover')) return published;
      const registry = await ports.registry;
      // Every hosted provider in the plan is listed here, before the memory branch: a discovery-only
      // caller sees the product tools while `invoke` still enforces `mcp:tools:invoke`.
      const providerTools = [...registry.tools].flatMap(([name, resolution]) => {
        if (resolution.providerId === 'sentropic.artifacts') return [];
        if (!ports.providers?.[resolution.providerId]) return [];
        // Discovery parity with the artifacts transport: the per-client allowlist decides visibility,
        // and `invoke` still enforces `mcp:tools:invoke` through `authorizeDispatch`.
        if (!isToolPermitted(identity.clientId, name)) return [];
        return [{ name, inputSchema: resolution.inputSchema }];
      });
      if (!memoryOptedIn(optIn) || !await memoryAvailable()) return [...published, ...providerTools];
      const memory = [...registry.tools].flatMap(([name, resolution]) => {
        if (resolution.providerId !== MEMORY_PROVIDER_ID) return [];
        if (!isToolPermitted(identity.clientId, name)) return [];
        const decision = authorizeDispatch({ registry, toolName: name, principal: {
          sub: identity.subject, clientId: identity.clientId, scopes: [...scopes], claims: [...claimsFor()] } });
        return decision.allowed ? [{ name, inputSchema: resolution.inputSchema }] : [];
      });
      return [...published, ...providerTools, ...memory];
    },
    async invoke(identity, workspaceId, scopes, tool, args, optIn) {
      if (!isToolPermitted(identity.clientId, tool)) return refused(403);
      const registry = await ports.registry;
      const decision = authorizeDispatch({ registry, toolName: tool, principal: {
        sub: identity.subject, clientId: identity.clientId, scopes: [...scopes], claims: [...claimsFor()] } });
      // An unknown name, a missing scope or a missing verified claim never reaches a provider.
      if (!decision.allowed) return refused(decision.code === 'unknown_tool' ? 404 : 403);
      if (decision.providerId === MEMORY_PROVIDER_ID) {
        if (!memoryOptedIn(optIn)) return refused(403);
        if (!ports.memory) return { status: 503, body: { error: 'memory_unavailable' } };
        return ports.memory.invoke(tool, args, { ...hostInvocation(identity, workspaceId, scopes,
          MEMORY_PROVIDER_ID, MEMORY_CONNECTOR_ID, MEMORY_CATALOG_SOURCE_ID), optIn: verifiedOptIn });
      }
      if (decision.providerId === 'sentropic.artifacts') {
        return invokeHostTool(ports.artifacts, identity, workspaceId, scopes, tool, args, optIn);
      }
      const runner = ports.providers?.[decision.providerId];
      if (!runner) return refused(404);
      return runner.invoke(tool, args, hostInvocation(identity, workspaceId, scopes, decision.providerId,
        decision.providerId, decision.providerId));
    },
  };
}
