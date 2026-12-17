import { createClusterMeshModules, type ClusterMeshModules } from '@sentropic/cluster-mesh';
import { createArtifactsBuiltin, type ArtifactsDefinitionOptions } from '@sentropic/cluster-mesh/mcp/artifacts';
import { createMcpRegistry, computeManifestDigest, type CompileRegistryInput, type CompileRegistryResult,
  type McpRegistryBuiltin, type RegistryDefinition } from '@sentropic/cluster-mesh/mcp/registry';
import { createArtifactsManifest } from '@sentropic/artifacts/mcp-core';
import { MCP_SCOPES } from '@sentropic/mcp-auth';

// W0-close.d #702, published-tuple-2026-10-26.json profile.compiledDigest.
const APP_P1_PROFILE_DIGEST = '9d21623107192b42e683d4712c69093ed19f1498e406d199c4fe3153394cba11';
// Qualified artifacts 0.2.31 APP-P1 manifest; byte-stable tool definitions, compatible root projection,
// four-tool host selection. Provider identity is part of the canonical manifest, so the 0.2.31 patch moves
// the digest from the qualified 0.2.30 value 9ce4558f6c9755d84bc3321ae3d1d7eac8819819f1aec58bec8a62f711d6e2b7
// and nothing else (same four tools, scopes, profile digest and canonical payload).
export const APP_P1_MANIFEST_DIGEST = '64c3ee7a9b9319ab66c926cdba57814677489e7fde4e1a3a5b14798ee7fbc0b0';

/**
 * Engram memory provider identity compiled into the same plan as the artifacts provider
 * (spec 6A §3.3.3). These are the contract facts of `@sentropic/mcp-platform/memory`; they are
 * mirrored here because the api test alias table maps the bare `@sentropic/mcp-platform`
 * specifier to `packages/mcp-platform/src/index.ts` and rewrites every unlisted subpath into
 * `src/index.ts/<subpath>` (BRANCH.md BR24-N1). The row's test pins the six names literally.
 */
export const MEMORY_PROVIDER_ID = 'sentropic.engram.memory' as const;
/** The additive CLI5 product provider, compiled into the same plan as the artifacts provider. */
export const PRODUCT_PROVIDER_ID = 'sentropic.product' as const;
/** The Wire connector id of the memory provider (canonical REST alias = the provider id). */
export const MEMORY_CONNECTOR_ID = 'engram-memory' as const;
/** The one catalogue source id memory tools project (spec 6A §3.3.4). */
export const MEMORY_CATALOG_SOURCE_ID = 'mcp:engram-memory' as const;
export const MEMORY_TOOL_NAMES = [
  'engram_memory_search',
  'engram_memory_get',
  'engram_memory_capture',
  'engram_memory_request_admission',
  'engram_memory_withdraw',
  'engram_memory_forget',
] as const;
export const MUTATING_MEMORY_TOOL_NAMES = [
  'engram_memory_capture',
  'engram_memory_request_admission',
  'engram_memory_withdraw',
  'engram_memory_forget',
] as const;
export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number];
export const isMemoryToolName = (value: unknown): value is MemoryToolName =>
  typeof value === 'string' && (MEMORY_TOOL_NAMES as readonly string[]).includes(value);

/**
 * Persisted tenant **and** agent memory opt-in (spec 6A §3.3.4). Anything but two literal `true`
 * hides every memory tool: a half opt-in never discloses the connector.
 */
export interface MemoryOptIn {
  readonly tenantEnabled?: boolean;
  readonly agentEnabled?: boolean;
}

export const memoryOptedIn = (optIn?: MemoryOptIn): boolean =>
  optIn?.tenantEnabled === true && optIn?.agentEnabled === true;

export interface AppMcpRegistryOptions extends CompileRegistryInput {
  /** W1.b's profile and application; invocation binding is trusted host code. */
  artifacts: ArtifactsDefinitionOptions;
  /**
   * The Engram memory builtin. `createMcpRegistry` materializes a builtin only when
   * `selection` names its provider, so omitting it from the selection loads nothing and
   * exposes zero `engram_memory_*` tools (spec 6A §3.3.3). The builtin itself is supplied by the
   * host: `@sentropic/cluster-mesh/mcp/memory` is not reachable from the api test graph for the
   * reason BRANCH.md BR24-N1 records.
   */
  memory?: McpRegistryBuiltin;
  /** Existing local providers retain their manifests and approved compatibility receipts. */
  registrations?: readonly RegistryDefinition[];
  selection: string[];
  configurations: Record<string, Record<string, unknown>>;
  /** Defaults to the installed mesh registry; also supports isolated host qualification. */
  modules?: ClusterMeshModules;
}

/**
 * Compile once at startup, before mounting routes. Refusal returns no partial plan.
 * W4 consumes registry.tools / resolveTool directly, preserving exact public names.
 * One plan owns every selected provider: the artifacts application and the memory
 * connector are never compiled twice.
 * Compilation neither establishes request authority nor invokes the W1 application.
 */
export async function compileAppMcpRegistry(options: AppMcpRegistryOptions): Promise<CompileRegistryResult> {
  if (!Array.isArray(options.selection)) throw new Error('App registry requires an explicit selection');
  const supplied = options.artifacts;
  if (supplied.profile?.profileDigest !== APP_P1_PROFILE_DIGEST) {
    throw new Error('App artifacts registry requires the frozen APP-P1 profile');
  }
  if (supplied.invocationScope !== undefined && supplied.invocationScope !== MCP_SCOPES.TOOLS_INVOKE) {
    throw new Error('App artifacts invocation scope must match the product MCP scope');
  }
  if (supplied.app.profileDigest !== supplied.profile.profileDigest ||
    JSON.stringify(supplied.app.selectedCapabilities) !== JSON.stringify(supplied.profile.selectedCapabilities)) {
    throw new Error('artifacts app/profile mismatch');
  }
  const definition = { ...supplied, invocationScope: MCP_SCOPES.TOOLS_INVOKE };
  if (computeManifestDigest(createArtifactsManifest(definition)) !== APP_P1_MANIFEST_DIGEST) {
    throw new Error('App artifacts registry requires the pinned APP-P1 manifest');
  }
  const modules = options.modules ?? createClusterMeshModules();
  const builtins: McpRegistryBuiltin[] = [createArtifactsBuiltin({ modules, definition })];
  if (options.memory) builtins.push(options.memory);
  const registry = createMcpRegistry({ modules, builtins });
  for (const registration of options.registrations ?? []) registry.register(registration);
  registry.select(options.selection);
  for (const [id, values] of Object.entries(options.configurations)) registry.configure(id, values);
  return registry.compile({
    bindings: options.bindings,
    compatibility: options.compatibility,
    codeMode: options.codeMode,
  });
}
