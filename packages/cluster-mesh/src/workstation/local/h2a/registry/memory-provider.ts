/** Cluster-mesh owns memory composition, storage and all host bindings. */
import { readFile } from "node:fs/promises";
import type { McpRegistryBuiltin } from "../../../../mcp/registry.js";
import { canonicalize } from "../canonical.js";
import type { RegistryEntry } from "./descriptors.js";
import { RegistryError, sha256Hex } from "./descriptors.js";

export const MEMORY_PROVIDER_ID = "sentropic.engram.memory";
export const MEMORY_TOOL_NAMES = ["search", "get", "capture", "request_admission", "withdraw", "forget"].map(name => `engram_memory_${name}`);

/** A qualified mesh builtin supplied by its host, just like mcp/artifacts. */
export interface MemoryProviderRegistration {
  entry: RegistryEntry;
  /**
   * The producer builtin additionally exposes a post-selection runtime
   * handle (`runtime()` in sentropic#844 `packages/cluster-mesh/src/
   * integrations/mcp/memory.ts:13-16`). The mesh host closes it before
   * closing its pool; h2a attachments never own it, so this composition
   * layer only types the handle — it never opens or closes one.
   */
  builtin: McpRegistryBuiltin & { runtime?: () => { close(): Promise<void> } | undefined };
}

export function missingMemoryBuiltin(): never {
  // The published mesh facade takes explicit builtins; it does not discover
  // or construct them from an Engram package or from CLI configuration.
  throw new RegistryError("missing_binding", "installed @sentropic/cluster-mesh does not supply a configured sentropic.engram.memory builtin; install and bind the cluster-mesh memory provider before selecting memory");
}

/**
 * Resolve the memory registration for this host (round 3 seam).
 *
 * A host-supplied registration (qualified operator wiring, tests) wins
 * after a light identity check; the deeper identity/version/surface checks
 * stay in the compile path (`sentropic-daemon.ts`), so a forged registration
 * still refuses atomically before advertisement. Without a supplied
 * registration there is no other acquisition point in the installed mesh
 * generation: the configured builtin is assembled by the mesh host from
 * `EngramMemoryDefinitionOptions` (storage neutral handle, scope binding,
 * host bindings, provenance — sentropic#844 `memory-definition.ts:8-19`),
 * which h2a neither holds nor fabricates (fabricating it was the rejected
 * pilot shortcut). Until sentropic#844 publishes the configured builtin,
 * this refuses with `missing_binding`.
 */
export async function resolveHostMemoryRegistration(
  provided?: MemoryProviderRegistration
): Promise<MemoryProviderRegistration> {
  if (provided?.builtin && provided.builtin.providerId === MEMORY_PROVIDER_ID) return provided;
  return missingMemoryBuiltin();
}

/** The four-field wire descriptor the central projects for each memory tool. */
export interface StaticMemoryTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export interface StaticMemoryOptions {
  /** Raw UTF-8 manifest text; defaults to the installed cluster-mesh contract. */
  readManifest?: () => Promise<string>;
}

async function installedMemoryManifest(): Promise<string> {
  // Relative to this module, never through the package's own name: under dist/
  // the nearest package.json has no name, so Node would look the name up in
  // node_modules and could find another copy, or none.
  return readFile(new URL("../../../../../contracts/memory-mcp.manifest.json", import.meta.url), "utf8");
}

/**
 * Offline static verification of the memory tool surface (no runtime, no DB).
 * Order is fixed: (1) manifest asset path + raw SHA-256, (2) raw-schema JCS
 * SHA-256 of every MEMORY_TOOLS entry against that manifest, and only then
 * (3) projection to fresh four-field normalized wire descriptors, so no
 * extra CapabilityTool metadata leaks into the catalogue contractDigest.
 */
export async function loadVerifiedStaticMemoryTools(entry: RegistryEntry, options: StaticMemoryOptions = {}): Promise<StaticMemoryTool[]> {
  const asset = entry.assets.length === 1 ? entry.assets[0] : undefined;
  if (!asset || asset.path !== entry.mcp?.manifestAsset) {
    throw new RegistryError("invalid_entry", "memory entry must pin exactly one manifest asset named by mcp.manifestAsset");
  }
  let raw: string;
  try {
    raw = await (options.readManifest ?? installedMemoryManifest)();
  } catch (error) {
    throw new RegistryError("invalid_entry", `memory manifest ${asset.path} is unreadable: ${(error as Error).message}`);
  }
  if (typeof raw !== "string") throw new RegistryError("invalid_entry", `memory manifest ${asset.path} is not text`);
  if (sha256Hex(raw) !== asset.sha256) throw new RegistryError("integrity_mismatch", `memory manifest ${asset.path} does not match the pinned sha256`);
  let manifest: { providerId?: unknown; version?: unknown; tools?: Array<{ name?: unknown; inputSchemaSha256?: unknown; outputSchemaSha256?: unknown }> };
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw new RegistryError("invalid_entry", `memory manifest ${asset.path} is not valid JSON`);
  }
  // Lazy: keeps @sentropic/mcp-platform off the CLI/Focus boot import graph.
  const { MEMORY_TOOLS } = await import("@sentropic/mcp-platform/memory");
  if (!manifest || manifest.providerId !== MEMORY_PROVIDER_ID || manifest.version !== entry.entryVersion ||
      !Array.isArray(manifest.tools) || manifest.tools.length !== MEMORY_TOOLS.length) {
    throw new RegistryError("integrity_mismatch", "memory manifest identity, version or tool count does not match the memory contract");
  }
  MEMORY_TOOLS.forEach((tool, index) => {
    const pinned = manifest.tools![index];
    if (pinned?.name !== tool.name || pinned.name !== MEMORY_TOOL_NAMES[index] ||
        pinned.inputSchemaSha256 !== sha256Hex(canonicalize(tool.inputSchema)) ||
        pinned.outputSchemaSha256 !== sha256Hex(canonicalize(tool.outputSchema))) {
      throw new RegistryError("integrity_mismatch", `memory tool ${tool.name} does not match the pinned raw schema digests`);
    }
  });
  return MEMORY_TOOLS.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: { type: "object", ...structuredClone(tool.inputSchema as Record<string, unknown>) },
    outputSchema: { type: "object", ...structuredClone(tool.outputSchema as Record<string, unknown>) }
  }));
}
