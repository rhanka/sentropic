/**
 * Host-injected registration seams for the h2a edges that stay outside
 * `@sentropic/cluster-mesh` (big-bang lot P8).
 *
 * This module is the single place where every injected edge is listed
 * (`INJECTION_MANIFEST`). The host (h2a, lot P9) calls one `registerX(impl)`
 * per required seam at startup, then `assertInjected()` so a missing registration
 * fails fast at boot instead of at first use. Follows the
 * `registerPresenceReader` pattern (`workstation/link/presence-port.ts`).
 *
 * Defaults:
 * - Action/engine/loader seams throw `InjectionNotRegisteredError` when
 *   used before registration.
 * - Collection seams (`TRACK_READ_TOOL_DESCRIPTORS`, `V2_KEYS`,
 *   `trackRegistryPackageManifest`, the two readers) return empty values
 *   before registration, because copied modules read them at module-load
 *   time. Their `getX()` accessors still throw, and `assertInjected()`
 *   catches a missing registration at boot. The shipped-entry digest
 *   tables (D3) are the exception: every read throws before registration,
 *   because an empty allowlist must refuse a descriptor, never degrade.
 * - The optional Focus artifact checker falls back to the host validator file.
 *
 * Opaque host payload types (`TrustCliDeps`, `ConductorTrustContext`,
 * `ProviderEvidencePort`, `PaneSwitchPort`) stay `Record<string, any>`
 * aliases on purpose: their concrete shapes live in `@sentropic/h2a-runtime`,
 * which this package must not import. P9 registers whole module namespaces
 * (`() => import("@sentropic/h2a-runtime")`), so the module ports below keep
 * an index signature next to their typed members.
 *
 * Lot P8b adds `registerHostPaths`: the verbatim `import.meta.url` asset
 * and entrypoint self-locations (h2a `dist/bin.js`, `focus-kit/`,
 * `fixtures/`, `registry/`, `vendor/`, `focus-app/`) resolve outside the
 * copied tree, so the host registers the real absolute paths at boot
 * instead of copying those trees into this package. Strict getters throw
 * `InjectionNotRegisteredError`; `tryGet*` accessors serve the fail-soft
 * self-location probes that upstream degrades instead of refusing.
 */

import { join } from "node:path";

import type { createLocalStore } from "./runtime/local-files/index.js";
import type { H2aRunExecutor } from "./runtime/mcp/agent-launch.js";
import type { FocusBuildManager } from "./runtime/mcp/focus-jobs.js";
import type { FocusVersionStatusProvider } from "./runtime/mcp/focus-renderer-identity.js";
import type { IdentityWorkerGate } from "./runtime/mcp/identity-state.js";
import type { McpServer } from "./runtime/mcp/server.js";
import type { AttachmentParticipant } from "./runtime/handover/participants.js";

// ---------------------------------------------------------------------------
// Seam registry: ids, manifest, fail-fast helpers
// ---------------------------------------------------------------------------

/** Stable id of one injected seam (its `registerX` function name). */
export type InjectionSeam =
  | "registerMcpServe"
  | "registerHostOperatorNoticesReader"
  | "registerMcpDelegationAttestationsReader"
  | "registerFocusReleaseBundleBuilder"
  | "registerFocusArtifactWriter"
  | "registerFocusArtifactChecker"
  | "registerTrackRegistryManifest"
  | "registerTrackMcp"
  | "registerTrackEngine"
  | "registerFocusThemeValidator"
  | "registerFocusDossierValidator"
  | "registerH2aRuntimeLoader"
  | "registerProviderEvidenceLoader"
  | "registerLaneScopeAdapterLoader"
  | "registerConductorTrustLoader"
  | "registerHumanOutputLoader"
  | "registerPeerPackageResolver"
  | "registerWebjobs"
  | "registerWebjobsAuth"
  | "registerWebjobsProc"
  | "registerHostPaths"
  | "registerShippedEntryDigests";

export interface InjectionManifestEntry {
  /** Seam id (the `registerX` function to call). */
  readonly seam: InjectionSeam;
  /** h2a source that supplies the implementation (rhanka/h2a v0.98.13-rc.17, 0f224e6c4). */
  readonly source: string;
  /** Behaviour before registration. A fallback marks an optional seam. */
  readonly defaultBehavior: "throws" | "empty" | "falls back";
}

/** Every injected edge, in registration order. The P9 checklist. */
export const INJECTION_MANIFEST: readonly InjectionManifestEntry[] = [
  { seam: "registerMcpServe", source: "packages/h2a/src/cli.ts runMcpServe", defaultBehavior: "throws" },
  { seam: "registerHostOperatorNoticesReader", source: "packages/h2a/src/hosts/operator-notices.ts captureHostOperatorNotices", defaultBehavior: "empty" },
  { seam: "registerMcpDelegationAttestationsReader", source: "packages/h2a/src/status-surface.ts readMcpDelegationAttestations", defaultBehavior: "empty" },
  { seam: "registerFocusReleaseBundleBuilder", source: "packages/h2a/src/focus-build.ts buildFocusReleaseBundle", defaultBehavior: "throws" },
  { seam: "registerFocusArtifactWriter", source: "packages/h2a/src/focus-build.ts writeFocusArtifactFile", defaultBehavior: "throws" },
  { seam: "registerFocusArtifactChecker", source: "host checkFocusArtifact", defaultBehavior: "falls back" },
  { seam: "registerTrackRegistryManifest", source: "@sentropic/track/registry/manifest trackRegistryPackageManifest", defaultBehavior: "empty" },
  { seam: "registerTrackMcp", source: "@sentropic/track/mcp TRACK_READ_TOOL_DESCRIPTORS + callTrackReadTool", defaultBehavior: "empty" },
  { seam: "registerTrackEngine", source: "@sentropic/track EventStore + Track", defaultBehavior: "throws" },
  { seam: "registerFocusThemeValidator", source: "@sentropic/focus validateThemeCss + validateThemeId", defaultBehavior: "throws" },
  { seam: "registerFocusDossierValidator", source: "@sentropic/focus/validate validateDecisionDossierDocument", defaultBehavior: "throws" },
  { seam: "registerH2aRuntimeLoader", source: "@sentropic/h2a-runtime (bare)", defaultBehavior: "throws" },
  { seam: "registerProviderEvidenceLoader", source: "@sentropic/h2a-runtime/provider-evidence", defaultBehavior: "throws" },
  { seam: "registerLaneScopeAdapterLoader", source: "@sentropic/h2a-runtime/lane-scope-adapter", defaultBehavior: "throws" },
  { seam: "registerConductorTrustLoader", source: "@sentropic/h2a-runtime/conductor-trust", defaultBehavior: "throws" },
  { seam: "registerHumanOutputLoader", source: "@sentropic/h2a-runtime/human-output getHumanOutputCatalog", defaultBehavior: "throws" },
  { seam: "registerPeerPackageResolver", source: "host createRequire(import.meta.url).resolve bound to the host entry (Track package probe, native-terminal op, Focus runtime dependencies)", defaultBehavior: "throws" },
  { seam: "registerWebjobs", source: "@sentropic/h2a-runtime/subcontractors/webjobs", defaultBehavior: "empty" },
  { seam: "registerWebjobsAuth", source: "@sentropic/h2a-runtime/subcontractors/webjobs-auth", defaultBehavior: "throws" },
  { seam: "registerWebjobsProc", source: "@sentropic/h2a-runtime/subcontractors/webjobs-proc", defaultBehavior: "throws" },
  { seam: "registerHostPaths", source: "packages/h2a package-root assets (dist/bin.js, dist/cm-injections.js worker preload, focus-kit/, fixtures/, registry/, vendor/, focus-app/) via hostPathsFromPackageRoot", defaultBehavior: "throws" },
  { seam: "registerShippedEntryDigests", source: "packages/h2a/src/registry/shipped-entry-digests.ts CURRENT_SHIPPED_ENTRY_DIGESTS + prior-shipped-entry-digests.ts PRIOR_SHIPPED_ENTRY_DIGESTS (D3)", defaultBehavior: "throws" },
];

/** Every seam id, in registration order. */
export const INJECTION_SEAMS: readonly InjectionSeam[] = INJECTION_MANIFEST.map((entry) => entry.seam);

/** Thrown when a seam is used (or asserted) before its `registerX` ran. */
export class InjectionNotRegisteredError extends Error {
  readonly injection: InjectionSeam;
  /** Every missing seam, when thrown by `assertInjected()` (P8b, NIT-7). */
  readonly missing?: readonly InjectionSeam[];

  constructor(injection: InjectionSeam, detail?: string, missing?: readonly InjectionSeam[]) {
    super(`${detail ?? injection} is not registered (PORT-EDGE: inject (P8))`);
    this.name = "InjectionNotRegisteredError";
    this.injection = injection;
    if (missing !== undefined) this.missing = missing;
  }
}

const registeredSeams = new Set<InjectionSeam>();

function markRegistered(seam: InjectionSeam): void {
  registeredSeams.add(seam);
}

function requireRegistered<T>(seam: InjectionSeam, value: T | undefined, detail?: string): T {
  if (!registeredSeams.has(seam) || value === undefined) {
    throw new InjectionNotRegisteredError(seam, detail);
  }
  return value;
}

export function isInjectionRegistered(seam: InjectionSeam): boolean {
  return registeredSeams.has(seam);
}

export function listRegisteredInjections(): InjectionSeam[] {
  return INJECTION_SEAMS.filter((seam) => registeredSeams.has(seam));
}

export function listMissingInjections(): InjectionSeam[] {
  return INJECTION_MANIFEST.filter(({ seam, defaultBehavior }) =>
    defaultBehavior !== "falls back" && !registeredSeams.has(seam),
  ).map(({ seam }) => seam);
}

/** Fail fast at boot: throws listing every missing required seam. */
export function assertInjected(): void {
  const missing = listMissingInjections();
  if (missing.length > 0) {
    throw new InjectionNotRegisteredError(
      missing[0]!,
      `missing injected h2a edges (call at startup): ${missing.join(", ")}`,
      missing,
    );
  }
  // N1 (P13): host paths without a worker preload silently break every
  // asynchronous Focus build (the spawned worker starts with an empty
  // registry). `hostPathsFromPackageRoot` derives the default, so a
  // missing value here means the host overrode it away: refuse at boot.
  if (tryGetWorkerPreload() === undefined) {
    throw new InjectionNotRegisteredError("registerHostPaths", "hostPaths.workerPreload");
  }
}

// PORT-EDGE: inject (P8) — runMcpServe from h2a src/cli.ts
export interface McpServeIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd?: () => string;
  env?: NodeJS.ProcessEnv;
  stderrIsTTY?: boolean;
  upgradeManagedRoot?: string;
  signal?: AbortSignal;
  sharedStore?: ReturnType<typeof createLocalStore>;
  participant?: AttachmentParticipant;
  onServer?: (server: McpServer) => void;
  reclaimOnly?: boolean;
  expectedInstance?: string;
  centralAttachment?: boolean;
  lazyAutoOpen?: boolean;
  agentPid?: number;
  agentStartTime?: number;
  runExecutor?: H2aRunExecutor;
  focusBuildManager?: FocusBuildManager;
  focusVersionStatus?: FocusVersionStatusProvider;
  identityWorkerGate?: IdentityWorkerGate;
}

export type McpServeFn = (flags: Record<string, string>, io: McpServeIo) => Promise<number> | number;

const unregisteredMcpServe: McpServeFn = () => {
  throw new InjectionNotRegisteredError("registerMcpServe", "runMcpServe");
};

let registeredMcpServe: McpServeFn = unregisteredMcpServe;

export function registerMcpServe(fn: McpServeFn): void {
  registeredMcpServe = fn;
  markRegistered("registerMcpServe");
}

export function getMcpServe(): McpServeFn {
  return requireRegistered("registerMcpServe", registeredSeams.has("registerMcpServe") ? registeredMcpServe : undefined, "runMcpServe");
}

export function runMcpServe(flags: Record<string, string>, io: McpServeIo): Promise<number> | number {
  return registeredMcpServe(flags, io);
}

// PORT-EDGE: inject (P8) — captureHostOperatorNotices from h2a src/hosts/operator-notices.ts
export type HostOperatorNoticesReader = () => string[];

const emptyHostOperatorNoticesReader: HostOperatorNoticesReader = () => [];

let registeredHostOperatorNoticesReader: HostOperatorNoticesReader = emptyHostOperatorNoticesReader;

export function registerHostOperatorNoticesReader(reader: HostOperatorNoticesReader): void {
  registeredHostOperatorNoticesReader = reader;
  markRegistered("registerHostOperatorNoticesReader");
}

export function getHostOperatorNoticesReader(): HostOperatorNoticesReader {
  return requireRegistered(
    "registerHostOperatorNoticesReader",
    registeredSeams.has("registerHostOperatorNoticesReader") ? registeredHostOperatorNoticesReader : undefined,
    "captureHostOperatorNotices",
  );
}

export function captureHostOperatorNotices(): string[] {
  return registeredHostOperatorNoticesReader();
}

// PORT-EDGE: inject (P8) — readMcpDelegationAttestations from h2a src/status-surface.ts
export interface McpDelegationAttestationRecord {
  readonly version: 1;
  readonly origin: "mcp:h2a_run";
  readonly workerTmuxSession: string;
  readonly workerPid: number;
  readonly delegatorInstance: string;
  readonly delegatorTmuxSession: string;
  readonly recordedAt: string;
}

export type McpDelegationAttestationsReader = (
  root: string,
  warnings: string[],
) => { values: McpDelegationAttestationRecord[]; known: boolean };

const emptyMcpDelegationAttestationsReader: McpDelegationAttestationsReader = () => ({
  values: [],
  known: false,
});

let registeredMcpDelegationAttestationsReader: McpDelegationAttestationsReader = emptyMcpDelegationAttestationsReader;

export function registerMcpDelegationAttestationsReader(
  reader: McpDelegationAttestationsReader,
): void {
  registeredMcpDelegationAttestationsReader = reader;
  markRegistered("registerMcpDelegationAttestationsReader");
}

export function getMcpDelegationAttestationsReader(): McpDelegationAttestationsReader {
  return requireRegistered(
    "registerMcpDelegationAttestationsReader",
    registeredSeams.has("registerMcpDelegationAttestationsReader") ? registeredMcpDelegationAttestationsReader : undefined,
    "readMcpDelegationAttestations",
  );
}

export function readMcpDelegationAttestations(
  root: string,
  warnings: string[],
): { values: McpDelegationAttestationRecord[]; known: boolean } {
  return registeredMcpDelegationAttestationsReader(root, warnings);
}

// PORT-EDGE: inject (P8) — buildFocusReleaseBundle & writeFocusArtifactFile from h2a src/focus-build.ts
export interface FocusReleaseArtifactBundleLike {
  readonly bindingName: string;
  readonly documentDigest: string;
  readonly documentJson: string;
  readonly manifestJson: string;
  readonly viewsJson?: string;
  readonly compositionJson?: string;
}

/** Structural mirror of `FocusReleaseBundleOptions` (focus-build.ts:88,152). */
export interface FocusReleaseBundleOptionsLike {
  readonly proseLimits?: unknown;
  readonly labels?: unknown;
  readonly renderer?: "svelte" | "vue";
  readonly mode?: "decision" | "report";
  readonly target?: "document" | "artifact";
  readonly themeCss?: string;
  readonly themeId?: string;
  readonly imageBaseDir?: string;
  readonly contractSnapshot?: unknown;
  readonly assetInventory?: unknown;
  readonly includeHtml?: boolean;
  readonly includeArtifact?: boolean;
  readonly previousManifest?: unknown;
  readonly createdAt?: string;
  readonly [key: string]: unknown;
}

export interface FocusReleaseBundleOutcomeLike {
  readonly renderBundle: { readonly build: { readonly rendererSha256: string } };
  readonly html?: string;
  readonly htmlBytes?: number;
  readonly warnings: readonly string[];
  readonly artifact?: FocusReleaseArtifactBundleLike;
}

export type FocusReleaseBundleBuilder = (
  input: unknown,
  options?: FocusReleaseBundleOptionsLike,
) => FocusReleaseBundleOutcomeLike;

const unregisteredFocusReleaseBundleBuilder: FocusReleaseBundleBuilder = () => {
  throw new InjectionNotRegisteredError("registerFocusReleaseBundleBuilder", "buildFocusReleaseBundle");
};

let registeredFocusReleaseBundleBuilder: FocusReleaseBundleBuilder = unregisteredFocusReleaseBundleBuilder;

export function registerFocusReleaseBundleBuilder(builder: FocusReleaseBundleBuilder): void {
  registeredFocusReleaseBundleBuilder = builder;
  markRegistered("registerFocusReleaseBundleBuilder");
}

export function getFocusReleaseBundleBuilder(): FocusReleaseBundleBuilder {
  return requireRegistered(
    "registerFocusReleaseBundleBuilder",
    registeredSeams.has("registerFocusReleaseBundleBuilder") ? registeredFocusReleaseBundleBuilder : undefined,
    "buildFocusReleaseBundle",
  );
}

export function buildFocusReleaseBundle(
  input: unknown,
  options?: FocusReleaseBundleOptionsLike,
): FocusReleaseBundleOutcomeLike {
  return registeredFocusReleaseBundleBuilder(input, options);
}

export type FocusArtifactWriter = (output: string, content: string) => void;

const unregisteredFocusArtifactWriter: FocusArtifactWriter = () => {
  throw new InjectionNotRegisteredError("registerFocusArtifactWriter", "writeFocusArtifactFile");
};

let registeredFocusArtifactWriter: FocusArtifactWriter = unregisteredFocusArtifactWriter;

export function registerFocusArtifactWriter(writer: FocusArtifactWriter): void {
  registeredFocusArtifactWriter = writer;
  markRegistered("registerFocusArtifactWriter");
}

export function getFocusArtifactWriter(): FocusArtifactWriter {
  return requireRegistered(
    "registerFocusArtifactWriter",
    registeredSeams.has("registerFocusArtifactWriter") ? registeredFocusArtifactWriter : undefined,
    "writeFocusArtifactFile",
  );
}

export function writeFocusArtifactFile(output: string, content: string): void {
  registeredFocusArtifactWriter(output, content);
}

// PORT-EDGE: inject (P8) — @sentropic/track/registry/manifest
export interface TrackRegistryPackageManifestPort {
  readonly format?: string;
  readonly entries: readonly any[];
}

const emptyTrackRegistryManifest: TrackRegistryPackageManifestPort = { entries: [] };

let registeredTrackRegistryManifest: TrackRegistryPackageManifestPort = emptyTrackRegistryManifest;

export function registerTrackRegistryManifest(manifest: TrackRegistryPackageManifestPort): void {
  registeredTrackRegistryManifest = manifest;
  markRegistered("registerTrackRegistryManifest");
}

export function getTrackRegistryManifest(): TrackRegistryPackageManifestPort {
  return requireRegistered(
    "registerTrackRegistryManifest",
    registeredSeams.has("registerTrackRegistryManifest") ? registeredTrackRegistryManifest : undefined,
    "trackRegistryPackageManifest",
  );
}

export const trackRegistryPackageManifest: TrackRegistryPackageManifestPort = {
  get format() {
    return registeredTrackRegistryManifest.format;
  },
  get entries() {
    return registeredTrackRegistryManifest.entries;
  },
};

// PORT-EDGE: inject (P8) — @sentropic/track/mcp
export interface TrackReadToolDescriptorPort {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
}

export interface TrackReadToolResultPort {
  readonly text: string;
  readonly hint?: string;
}

export type TrackReadToolCaller = (
  source: string | Record<string, unknown>,
  name: string,
  args: Record<string, unknown>,
) => TrackReadToolResultPort;

export interface TrackMcpPort {
  readonly descriptors: readonly TrackReadToolDescriptorPort[];
  readonly callTool: TrackReadToolCaller;
}

const unregisteredTrackMcp: TrackMcpPort = {
  descriptors: [],
  callTool: () => {
    throw new InjectionNotRegisteredError("registerTrackMcp", "callTrackReadTool");
  },
};

let registeredTrackMcp: TrackMcpPort = unregisteredTrackMcp;

export function registerTrackMcp(port: TrackMcpPort): void {
  registeredTrackMcp = port;
  markRegistered("registerTrackMcp");
}

export function getTrackMcp(): TrackMcpPort {
  return requireRegistered("registerTrackMcp", registeredSeams.has("registerTrackMcp") ? registeredTrackMcp : undefined);
}

export function getTrackReadToolDescriptors(): readonly TrackReadToolDescriptorPort[] {
  return registeredTrackMcp.descriptors;
}

export const TRACK_READ_TOOL_DESCRIPTORS: readonly TrackReadToolDescriptorPort[] = new Proxy(
  [] as TrackReadToolDescriptorPort[],
  {
    get(_target, prop, receiver) {
      return Reflect.get(registeredTrackMcp.descriptors, prop, receiver);
    },
    has(_target, prop) {
      return Reflect.has(registeredTrackMcp.descriptors, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(registeredTrackMcp.descriptors);
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(registeredTrackMcp.descriptors, prop);
    },
  },
);

export function callTrackReadTool(
  source: string | Record<string, unknown>,
  name: string,
  args: Record<string, unknown> = {},
): TrackReadToolResultPort {
  return registeredTrackMcp.callTool(source, name, args);
}

// PORT-EDGE: inject (P8) — @sentropic/track engine (EventStore, Track)
export interface TrackEnginePort {
  readonly EventStore: new (eventsPath: string) => any;
  readonly Track: new (store: any, opts?: { by?: string }) => any;
}

let registeredTrackEngine: TrackEnginePort | undefined;

export function registerTrackEngine(port: TrackEnginePort): void {
  registeredTrackEngine = port;
  markRegistered("registerTrackEngine");
}

export function getTrackEngine(): TrackEnginePort {
  return requireRegistered("registerTrackEngine", registeredTrackEngine, "@sentropic/track engine");
}

// PORT-EDGE: inject (P8) — @sentropic/focus subpaths (theme, artifact, editing, validate)
export interface FocusThemeValidatorPort {
  validateThemeCss(css: string): string;
  validateThemeId(id: string): string;
}

export interface FocusDossierValidatorPort {
  validateDecisionDossierDocument(value: unknown, options?: unknown): any;
}

export interface FocusAnchorEntryPort {
  readonly [key: string]: unknown;
}

export interface FocusArtifactCheckPort {
  checkFocusArtifact(artifact: unknown, options?: {
    readonly imageBaseDir?: string;
    readonly previousManifest?: unknown;
  }): { readonly warnings?: readonly string[] } & (
    | {
        readonly ok: true;
        readonly documentType: "decision" | "report";
        readonly schemaId: string;
        readonly bindingName: string;
        readonly documentDigest: string;
        readonly bytes: number;
        readonly anchors: readonly FocusAnchorEntryPort[];
        readonly retiredRefs: readonly string[];
        readonly revisionSeq: number;
      }
    | { readonly ok: false; readonly issues: readonly { path: string; code: string; message: string }[] }
  );
}

let registeredFocusArtifactChecker: FocusArtifactCheckPort["checkFocusArtifact"] | undefined;

export function registerFocusArtifactChecker(checker: FocusArtifactCheckPort["checkFocusArtifact"]): void {
  registeredFocusArtifactChecker = checker;
  markRegistered("registerFocusArtifactChecker");
}

export function getFocusArtifactChecker(): FocusArtifactCheckPort["checkFocusArtifact"] | undefined {
  return registeredFocusArtifactChecker;
}

export type FocusEditingSnapshotPort = Record<string, any>;
export type FocusEditReceiptPort = Record<string, any>;
export type FocusReturnPort = Record<string, any>;
export type FocusProductionPort = Record<string, any>;
export type FocusReturnLineagePort = Record<string, any>;

let registeredFocusThemeValidator: FocusThemeValidatorPort | undefined;
let registeredFocusDossierValidator: FocusDossierValidatorPort | undefined;

export function registerFocusThemeValidator(port: FocusThemeValidatorPort): void {
  registeredFocusThemeValidator = port;
  markRegistered("registerFocusThemeValidator");
}

export function getFocusThemeValidator(): FocusThemeValidatorPort {
  return requireRegistered(
    "registerFocusThemeValidator",
    registeredFocusThemeValidator,
    "@sentropic/focus theme validator",
  );
}

export function registerFocusDossierValidator(port: FocusDossierValidatorPort): void {
  registeredFocusDossierValidator = port;
  markRegistered("registerFocusDossierValidator");
}

export function getFocusDossierValidator(): FocusDossierValidatorPort {
  return requireRegistered("registerFocusDossierValidator", registeredFocusDossierValidator, "@sentropic/focus/validate");
}

// PORT-EDGE: inject (P8) — @sentropic/h2a-runtime and its subpaths
export type NativeTrustHost = "muse" | "codex" | "agy" | "claude" | "vibe";
/** Opaque: `TrustCliDeps` in h2a-runtime `trust-cli.ts:81`. */
export type TrustCliDeps = Record<string, any>;
/** Opaque: `ConductorTrustContext` in h2a-runtime `trust-cli.ts:879`. */
export type ConductorTrustContext = Record<string, any>;
/** Opaque: `ProviderEvidence` in h2a-runtime `provider-evidence.ts:79`. */
export type ProviderEvidencePort = Record<string, any>;
/** Opaque pane-switch proof carried by `writePortfolioPin`. */
export type PaneSwitchPort = Record<string, any>;

/** Structural mirror of `LaneScopeRequest` (lane-scope-adapter.ts:7). */
export interface LaneScopeRequestPort {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runId: string;
  readonly incarnation: string;
  readonly centralCgroup?: string;
  readonly stdio?: unknown;
  readonly budget?: unknown;
  readonly [key: string]: unknown;
}

/** Structural mirror of `LaneScopePlacement` (lane-scope-adapter.ts:10). */
export type LaneScopePlacementPort =
  | {
      readonly ok: true;
      readonly child: import("node:child_process").ChildProcess;
      readonly unit?: string;
      readonly slice?: string;
      readonly cgroupPath?: string;
      readonly invocationId?: string;
    }
  | { readonly ok: false; readonly code?: string; readonly reason: string };

export { registryWorker } from "./registry-worker-port.js";

export interface H2aRuntimePort {
  resolveConfigPath?: (env?: NodeJS.ProcessEnv) => string;
  resolveRegistryPath?: (env?: NodeJS.ProcessEnv) => string;
  readTempAuditRegistry?: (...args: any[]) => any;
  /** Host reads and decodes off-thread, cancelling work when the signal aborts. */
  readTempAuditRegistryAsync?: (path: string, signal: AbortSignal) => Promise<{
    state: string; entries?: unknown[]; unreadable?: unknown[];
  }>;
  writePortfolioPin?: (args: Record<string, unknown>) => any;
  dedicatedRunWorktree?: (workspace: string) => { lane: string; main: string };
  queryLanes?: (workspace?: string) => any;
  OnboardingLaunchError?: new (...args: any[]) => Error;
  [key: string]: any;
}

export interface H2aProviderEvidenceModulePort {
  directProvider?: (root: string, attachmentId: string) => ProviderEvidencePort | undefined;
  providerLaunch?: (...args: any[]) => any;
  wellFormed?: (launch: Record<string, any>, proof: Record<string, any>) => any;
  readPinnedProviderRuns?: (root: string) => any;
  [key: string]: any;
}

export interface H2aLaneScopeAdapterModulePort {
  launchLaneInScope: (request: LaneScopeRequestPort, deps?: unknown) => Promise<LaneScopePlacementPort>;
  LANE_SCOPE_SLICE?: string;
  resolveLaneScopeBudget?: (env?: NodeJS.ProcessEnv) => any;
  readLaneCentralCgroup?: (deps?: unknown) => string;
  buildLaneScopeSpec?: (request: LaneScopeRequestPort, deps?: unknown) => any;
  [key: string]: any;
}

export interface H2aConductorTrustModulePort {
  resolveConductorTrustContextSync: (...args: any[]) => any;
  enforceTrustPolicySync: (...args: any[]) => any;
  checkConductorTargetScopeSync: (...args: any[]) => any;
  readTrustLedgerSync: (...args: any[]) => any;
  trustGrantState: (...args: any[]) => any;
  captureTrustGrantTarget: (...args: any[]) => any;
  revokeConductorFolderTrustSync: (...args: any[]) => any;
  conductorFolderTrustSync: (...args: any[]) => boolean;
  approveConductorFolderTrustSync: (...args: any[]) => any;
  assertOwnerTerminalAccess: (...args: any[]) => void;
  [key: string]: any;
}

export type H2aRuntimeLoader = () => Promise<H2aRuntimePort>;
export type ProviderEvidenceLoader = () => Promise<H2aProviderEvidenceModulePort>;
export type LaneScopeAdapterLoader = () => Promise<H2aLaneScopeAdapterModulePort>;
export type ConductorTrustLoader = () => Promise<H2aConductorTrustModulePort>;

let registeredH2aRuntime: H2aRuntimeLoader | undefined;
let registeredProviderEvidence: ProviderEvidenceLoader | undefined;
let registeredLaneScopeAdapter: LaneScopeAdapterLoader | undefined;
let registeredConductorTrust: ConductorTrustLoader | undefined;

export function registerH2aRuntimeLoader(loader: H2aRuntimeLoader): void {
  registeredH2aRuntime = loader;
  markRegistered("registerH2aRuntimeLoader");
}

export function getH2aRuntimeLoader(): H2aRuntimeLoader {
  return requireRegistered("registerH2aRuntimeLoader", registeredH2aRuntime, "@sentropic/h2a-runtime");
}

export async function loadH2aRuntime(): Promise<H2aRuntimePort> {
  return getH2aRuntimeLoader()();
}

export function registerProviderEvidenceLoader(loader: ProviderEvidenceLoader): void {
  registeredProviderEvidence = loader;
  markRegistered("registerProviderEvidenceLoader");
}

export function getProviderEvidenceLoader(): ProviderEvidenceLoader {
  return requireRegistered(
    "registerProviderEvidenceLoader",
    registeredProviderEvidence,
    "@sentropic/h2a-runtime/provider-evidence",
  );
}

let registeredProviderEvidenceModule: H2aProviderEvidenceModulePort | undefined;

/**
 * D5 (P13): register the provider-evidence module itself, already
 * loaded by the host, so `createMcpServer` reads `directProvider`
 * synchronously — upstream loaded the peer synchronously, and a
 * session opened in the same tick as server creation must already
 * carry provider proof. Also satisfies the async loader seam.
 */
export function registerProviderEvidence(port: H2aProviderEvidenceModulePort): void {
  registeredProviderEvidenceModule = port;
  if (registeredProviderEvidence === undefined) {
    registeredProviderEvidence = async () => port;
  }
  markRegistered("registerProviderEvidenceLoader");
}

/** Synchronous provider-evidence module, once registered or loaded. */
export function tryGetProviderEvidenceSync(): H2aProviderEvidenceModulePort | undefined {
  return registeredProviderEvidenceModule;
}

export async function loadProviderEvidence(): Promise<H2aProviderEvidenceModulePort> {
  if (registeredProviderEvidenceModule !== undefined) return registeredProviderEvidenceModule;
  const loaded = await getProviderEvidenceLoader()();
  // A resolved load makes later synchronous reads (D5) see the module.
  registeredProviderEvidenceModule = loaded;
  return loaded;
}

export function registerLaneScopeAdapterLoader(loader: LaneScopeAdapterLoader): void {
  registeredLaneScopeAdapter = loader;
  markRegistered("registerLaneScopeAdapterLoader");
}

export function getLaneScopeAdapterLoader(): LaneScopeAdapterLoader {
  return requireRegistered(
    "registerLaneScopeAdapterLoader",
    registeredLaneScopeAdapter,
    "@sentropic/h2a-runtime/lane-scope-adapter",
  );
}

export async function loadLaneScopeAdapter(): Promise<H2aLaneScopeAdapterModulePort> {
  return getLaneScopeAdapterLoader()();
}

export function registerConductorTrustLoader(loader: ConductorTrustLoader): void {
  registeredConductorTrust = loader;
  markRegistered("registerConductorTrustLoader");
}

export function getConductorTrustLoader(): ConductorTrustLoader {
  return requireRegistered(
    "registerConductorTrustLoader",
    registeredConductorTrust,
    "@sentropic/h2a-runtime/conductor-trust",
  );
}

export async function loadConductorTrust(): Promise<H2aConductorTrustModulePort> {
  return getConductorTrustLoader()();
}

// PORT-EDGE: inject (P13/F2) — @sentropic/h2a-runtime/human-output
export interface H2aHumanOutputModulePort {
  getHumanOutputCatalog?: (locale?: string) => unknown;
  [key: string]: any;
}

export type HumanOutputLoader = () => Promise<H2aHumanOutputModulePort>;

let registeredHumanOutput: HumanOutputLoader | undefined;

export function registerHumanOutputLoader(loader: HumanOutputLoader): void {
  registeredHumanOutput = loader;
  markRegistered("registerHumanOutputLoader");
}

export function getHumanOutputLoader(): HumanOutputLoader {
  return requireRegistered(
    "registerHumanOutputLoader",
    registeredHumanOutput,
    "@sentropic/h2a-runtime/human-output",
  );
}

export async function loadHumanOutput(): Promise<H2aHumanOutputModulePort> {
  return getHumanOutputLoader()();
}

// PORT-EDGE: inject (P13/F2) — peer package resolution from the host.
// Resolution must run in the host's module scope: under a strict-
// isolation install this package cannot see the host's peer packages
// (`@sentropic/track`, `@sentropic/h2a-runtime`) by name. The host
// registers its own `createRequire(import.meta.url).resolve`.
export type PeerPackageResolver = (specifier: string) => string;

let registeredPeerPackageResolver: PeerPackageResolver | undefined;

export function registerPeerPackageResolver(resolver: PeerPackageResolver): void {
  registeredPeerPackageResolver = resolver;
  markRegistered("registerPeerPackageResolver");
}

/** Resolve a peer specifier via the host; resolver errors propagate. */
export function resolvePeerPackage(specifier: string): string {
  const resolver = requireRegistered(
    "registerPeerPackageResolver",
    registeredPeerPackageResolver,
    "peerPackageResolver",
  );
  return resolver(specifier);
}

/** Fail-soft peer probe for upstream degrade paths (peer optional). */
export function tryResolvePeerPackage(specifier: string): string | undefined {
  if (!registeredSeams.has("registerPeerPackageResolver") || registeredPeerPackageResolver === undefined) {
    return undefined;
  }
  try {
    return registeredPeerPackageResolver(specifier);
  } catch {
    return undefined;
  }
}

// PORT-EDGE: inject (P8) — @sentropic/h2a-runtime/subcontractors/{webjobs,webjobs-auth,webjobs-proc}
export type WebjobCodePort = number;
export type WebjobMutationPort = Record<string, any>;
export type ExternalJobRecordPort = Record<string, any>;
export type ProcessIdentityPort = Record<string, any>;
export type WebjobSignedRequestV1Port = Record<string, any>;

export interface WebjobSignerPort {
  readonly agentUuid: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
}

export interface WebjobsPort {
  V2_KEYS: Readonly<Record<string, readonly string[]>>;
  foldWebjobs: (root: string, options?: any) => any;
  projectWebLanes: (view: any, nowMs: number) => any;
  commitWebjob: (root: string, mutation: any, deps?: any) => { code: WebjobCodePort; jobId?: string; state?: any; deduped?: boolean };
  jobIdFor: (scopedKey: string) => string;
  scopedKeyFor: (signerUuid: string, key: string) => string;
}

export interface WebjobsAuthPort {
  deriveWebjobSigner: (pem: string) => WebjobSignerPort;
  enrolledKeyIds: (enrollments: readonly any[]) => ReadonlyMap<string, string>;
  signWebjobRequest: (input: any) => any;
  verifyWebjobRequest: (request: any, publicKeyPem: string) => boolean;
  webjobGrantAdmits: (input: any) => any;
}

export interface WebjobsProcPort {
  isProcessAlive: (proc: any) => boolean;
  sweepExpiredWebjobs: (root: string, options?: any) => { code: WebjobCodePort; stale: number };
  readProcessIdentity: (pid: number, options?: { procRoot?: string }) => any;
}

function unregisteredWebjobFn(name: string): () => never {
  return () => {
    throw new InjectionNotRegisteredError("registerWebjobs", name);
  };
}

const unregisteredWebjobs: WebjobsPort = {
  V2_KEYS: {},
  foldWebjobs: unregisteredWebjobFn("foldWebjobs"),
  projectWebLanes: unregisteredWebjobFn("projectWebLanes"),
  commitWebjob: unregisteredWebjobFn("commitWebjob"),
  jobIdFor: unregisteredWebjobFn("jobIdFor"),
  scopedKeyFor: unregisteredWebjobFn("scopedKeyFor"),
};

const unregisteredWebjobsAuth: WebjobsAuthPort = {
  deriveWebjobSigner: () => {
    throw new InjectionNotRegisteredError("registerWebjobsAuth", "deriveWebjobSigner");
  },
  enrolledKeyIds: () => {
    throw new InjectionNotRegisteredError("registerWebjobsAuth", "enrolledKeyIds");
  },
  signWebjobRequest: () => {
    throw new InjectionNotRegisteredError("registerWebjobsAuth", "signWebjobRequest");
  },
  verifyWebjobRequest: () => {
    throw new InjectionNotRegisteredError("registerWebjobsAuth", "verifyWebjobRequest");
  },
  webjobGrantAdmits: () => {
    throw new InjectionNotRegisteredError("registerWebjobsAuth", "webjobGrantAdmits");
  },
};

const unregisteredWebjobsProc: WebjobsProcPort = {
  isProcessAlive: () => {
    throw new InjectionNotRegisteredError("registerWebjobsProc", "isProcessAlive");
  },
  sweepExpiredWebjobs: () => {
    throw new InjectionNotRegisteredError("registerWebjobsProc", "sweepExpiredWebjobs");
  },
  readProcessIdentity: () => {
    throw new InjectionNotRegisteredError("registerWebjobsProc", "readProcessIdentity");
  },
};

let registeredWebjobs: WebjobsPort = unregisteredWebjobs;
let registeredWebjobsAuth: WebjobsAuthPort = unregisteredWebjobsAuth;
let registeredWebjobsProc: WebjobsProcPort = unregisteredWebjobsProc;

export function registerWebjobs(port: WebjobsPort): void {
  registeredWebjobs = port;
  markRegistered("registerWebjobs");
}

export function getWebjobs(): WebjobsPort {
  return requireRegistered("registerWebjobs", registeredSeams.has("registerWebjobs") ? registeredWebjobs : undefined);
}

export function registerWebjobsAuth(port: WebjobsAuthPort): void {
  registeredWebjobsAuth = port;
  markRegistered("registerWebjobsAuth");
}

export function getWebjobsAuth(): WebjobsAuthPort {
  return requireRegistered("registerWebjobsAuth", registeredSeams.has("registerWebjobsAuth") ? registeredWebjobsAuth : undefined);
}

export function registerWebjobsProc(port: WebjobsProcPort): void {
  registeredWebjobsProc = port;
  markRegistered("registerWebjobsProc");
}

export function getWebjobsProc(): WebjobsProcPort {
  return requireRegistered("registerWebjobsProc", registeredSeams.has("registerWebjobsProc") ? registeredWebjobsProc : undefined);
}

export const V2_KEYS: Readonly<Record<string, readonly string[]>> = new Proxy(
  {} as Record<string, readonly string[]>,
  {
    get(_target, prop, receiver) {
      return Reflect.get(registeredWebjobs.V2_KEYS, prop, receiver);
    },
    has(_target, prop) {
      return Reflect.has(registeredWebjobs.V2_KEYS, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(registeredWebjobs.V2_KEYS);
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(registeredWebjobs.V2_KEYS, prop);
    },
  },
);

export const foldWebjobs: WebjobsPort["foldWebjobs"] = (root, options) =>
  registeredWebjobs.foldWebjobs(root, options);
export const projectWebLanes: WebjobsPort["projectWebLanes"] = (view, nowMs) =>
  registeredWebjobs.projectWebLanes(view, nowMs);
export const commitWebjob: WebjobsPort["commitWebjob"] = (root, mutation, deps) =>
  registeredWebjobs.commitWebjob(root, mutation, deps);
export const jobIdFor: WebjobsPort["jobIdFor"] = (scopedKey) => registeredWebjobs.jobIdFor(scopedKey);
export const scopedKeyFor: WebjobsPort["scopedKeyFor"] = (signerUuid, key) =>
  registeredWebjobs.scopedKeyFor(signerUuid, key);

export const deriveWebjobSigner: WebjobsAuthPort["deriveWebjobSigner"] = (pem) =>
  registeredWebjobsAuth.deriveWebjobSigner(pem);
export const enrolledKeyIds: WebjobsAuthPort["enrolledKeyIds"] = (enrollments) =>
  registeredWebjobsAuth.enrolledKeyIds(enrollments);
export const signWebjobRequest: WebjobsAuthPort["signWebjobRequest"] = (input) =>
  registeredWebjobsAuth.signWebjobRequest(input);
export const verifyWebjobRequest: WebjobsAuthPort["verifyWebjobRequest"] = (request, publicKeyPem) =>
  registeredWebjobsAuth.verifyWebjobRequest(request, publicKeyPem);
export const webjobGrantAdmits: WebjobsAuthPort["webjobGrantAdmits"] = (input) =>
  registeredWebjobsAuth.webjobGrantAdmits(input);

export const isProcessAlive: WebjobsProcPort["isProcessAlive"] = (proc) =>
  registeredWebjobsProc.isProcessAlive(proc);
export const sweepExpiredWebjobs: WebjobsProcPort["sweepExpiredWebjobs"] = (root, options) =>
  registeredWebjobsProc.sweepExpiredWebjobs(root, options);
export const readProcessIdentity: WebjobsProcPort["readProcessIdentity"] = (pid, options) =>
  registeredWebjobsProc.readProcessIdentity(pid, options);

// PORT-EDGE: inject (P8b) — h2a package-root asset & entrypoint paths.
// The copied tree carries none of these payloads: the host registers the
// real absolute locations once at boot (normally via
// `registerHostPaths(hostPathsFromPackageRoot(root))`, with per-field
// overrides for managed-image layouts whose entrypoint lives elsewhere).
export interface HostPathsPort {
  /** h2a package root (`packages/h2a/`): packed-asset + version base. */
  readonly packageRoot: string;
  /** Executable h2a entrypoint (`<root>/dist/bin.js`). */
  readonly entrypoint: string;
  /** Focus kit directory (`<root>/focus-kit/`, incl. `validator.mjs`). */
  readonly focusKitDir: string;
  /** Capture table (`<root>/fixtures/capture-qualification.json`). */
  readonly captureQualificationPath: string;
  /** Packed entries (`<root>/registry/entries.v1.json`). */
  readonly registryEntriesPath: string;
  /** DS snapshot (`<root>/vendor/design-system-elements/`). */
  readonly designSystemElementsVendorDir: string;
  /** Inline derivatives (`<root>/vendor/ui-render-inline/`). */
  readonly uiRenderInlineDir: string;
  /** Packaged Focus web app (`<root>/focus-app/`). */
  readonly focusAppDir: string;
  /**
   * Absolute path of a host module imported first in every spawned
   * Focus build worker (`node --import <url>`), so the worker process
   * registers the same injection seams as the host (D2): the worker is
   * a fresh Node process whose module registry starts empty. Optional
   * in the type for per-field overrides, but `assertInjected()` refuses
   * host paths without it (N1): `hostPathsFromPackageRoot` derives
   * `<root>/dist/cm-injections.js`, the host composition root.
   */
  readonly workerPreload?: string;
}

/** Derives every host path from the h2a package root (upstream layout). */
export function hostPathsFromPackageRoot(packageRoot: string): HostPathsPort {
  return {
    packageRoot,
    entrypoint: join(packageRoot, "dist", "bin.js"),
    // N1 (P13): the Focus worker preload defaults to the host composition
    // root (`src/cm-injections.ts` -> `dist/cm-injections.js`), which
    // registers every seam the worker uses. Same `dist/` layout
    // assumption as `entrypoint`; hosts with another layout override it.
    workerPreload: join(packageRoot, "dist", "cm-injections.js"),
    focusKitDir: join(packageRoot, "focus-kit"),
    captureQualificationPath: join(packageRoot, "fixtures", "capture-qualification.json"),
    registryEntriesPath: join(packageRoot, "registry", "entries.v1.json"),
    designSystemElementsVendorDir: join(packageRoot, "vendor", "design-system-elements"),
    uiRenderInlineDir: join(packageRoot, "vendor", "ui-render-inline"),
    focusAppDir: join(packageRoot, "focus-app"),
  };
}

let registeredHostPaths: HostPathsPort | undefined;
const hostPathsListeners = new Set<() => void>();

/**
 * Subscribe to host-path registration (F6, P13): copied modules that
 * captured host assets eagerly at upstream import time (the registry
 * manifest) reload them here, so their exports are current at any read
 * after registration even when the module evaluated first. Listeners
 * run synchronously inside `registerHostPaths`; a failing asset load
 * therefore fails registration loudly. Returns an unsubscribe.
 */
export function onHostPathsRegistered(listener: () => void): () => void {
  hostPathsListeners.add(listener);
  return () => {
    hostPathsListeners.delete(listener);
  };
}

export function registerHostPaths(port: HostPathsPort): void {
  registeredHostPaths = port;
  markRegistered("registerHostPaths");
  for (const listener of [...hostPathsListeners]) listener();
}

export function getHostPaths(): HostPathsPort {
  return requireRegistered("registerHostPaths", registeredHostPaths, "hostPaths");
}

/** Fail-soft probe for upstream self-locations that degrade, not refuse. */
export function tryGetHostPaths(): HostPathsPort | undefined {
  return registeredSeams.has("registerHostPaths") ? registeredHostPaths : undefined;
}

function requireHostPath(field: keyof HostPathsPort): string {
  const value = getHostPaths()[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new InjectionNotRegisteredError("registerHostPaths", `hostPaths.${field}`);
  }
  return value;
}

export function getH2aEntrypointPath(): string {
  return requireHostPath("entrypoint");
}

export function tryGetH2aEntrypointPath(): string | undefined {
  const value = tryGetHostPaths()?.entrypoint;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Fail-soft read of the optional Focus-worker preload module path. */
export function tryGetWorkerPreload(): string | undefined {
  const value = tryGetHostPaths()?.workerPreload;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function tryGetH2aPackageRoot(): string | undefined {
  const value = tryGetHostPaths()?.packageRoot;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function getFocusKitDir(): string {
  return requireHostPath("focusKitDir");
}

export function getCaptureQualificationPath(): string {
  return requireHostPath("captureQualificationPath");
}

export function getRegistryEntriesPath(): string {
  return requireHostPath("registryEntriesPath");
}

/** Base for packed `manifestAsset` paths (`registry/manifest.h2a.json`). */
export function getPackedAssetsRoot(): string {
  return requireHostPath("packageRoot");
}

export function getDesignSystemElementsVendorDir(): string {
  return requireHostPath("designSystemElementsVendorDir");
}

export function getUiRenderInlineDir(): string {
  return requireHostPath("uiRenderInlineDir");
}

export function getFocusAppDir(): string {
  return requireHostPath("focusAppDir");
}

// PORT-EDGE: inject (D3) — shipped registry-entry digest tables.
// Both tables name h2a's own published versions and descriptor digests,
// so h2a's generator and release script own them; this package previously
// hardcoded a copy that matched no published h2a, which made every
// bridge-lock auto-upgrade refuse. The host registers the current table
// (`CURRENT_SHIPPED_ENTRY_DIGESTS`, keyed by entry id) and the prior
// table (`PRIOR_SHIPPED_ENTRY_DIGESTS`, keyed by digest) once at startup.
// Unlike the other collection seams there is no empty default: every
// read before registration throws `InjectionNotRegisteredError`, so
// `registry/bridge-lock.ts` verification refuses closed and can never
// accept a descriptor against a missing allowlist.
export interface ShippedEntryDigestRecord {
  readonly id: string;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly digest: string;
}

export interface PriorShippedEntryDescriptor {
  readonly id: string;
  readonly packageName: string;
  readonly packageVersion: string;
}

export interface ShippedEntryDigestsPort {
  readonly current: ReadonlyMap<string, ShippedEntryDigestRecord>;
  readonly prior: ReadonlyMap<string, PriorShippedEntryDescriptor>;
}

let registeredShippedEntryDigests: ShippedEntryDigestsPort | undefined;

export function registerShippedEntryDigests(port: ShippedEntryDigestsPort): void {
  registeredShippedEntryDigests = port;
  markRegistered("registerShippedEntryDigests");
}

export function getShippedEntryDigests(): ShippedEntryDigestsPort {
  return requireRegistered("registerShippedEntryDigests", registeredShippedEntryDigests, "shippedEntryDigests");
}

export function getCurrentShippedEntryDigests(): ReadonlyMap<string, ShippedEntryDigestRecord> {
  return getShippedEntryDigests().current;
}

export function getPriorShippedEntryDigests(): ReadonlyMap<string, PriorShippedEntryDescriptor> {
  return getShippedEntryDigests().prior;
}

function liveDigestMap<K, V>(resolve: () => ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  return new Proxy(new Map<K, V>(), {
    get(_target, prop) {
      const map = resolve();
      const value = Reflect.get(map, prop, map);
      return typeof value === "function" ? value.bind(map) : value;
    },
    has(_target, prop) {
      return Reflect.has(resolve(), prop);
    },
  }) as ReadonlyMap<K, V>;
}

/**
 * Live views over the registered tables, under the upstream constant
 * names (`registry/bridge-lock.ts` re-exports both). Creating a view
 * never resolves the registration, so module evaluation stays safe;
 * the first actual read before registration throws.
 */
export const CURRENT_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, ShippedEntryDigestRecord> =
  liveDigestMap(getCurrentShippedEntryDigests);
export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> =
  liveDigestMap(getPriorShippedEntryDigests);

/**
 * Restore every seam to its unregistered default. Test isolation only:
 * production hosts register once at startup and never reset. Note
 * (T11): modules that snapshot seam values at import (tool
 * descriptors, Track names, `V2_FLAG_VERB`) keep their copies — after
 * a reset they must be re-imported (fresh process or cache-busted
 * import), or the process runs half-old/half-empty.
 */
export function resetInjectionsForTesting(): void {
  registeredSeams.clear();
  registeredMcpServe = unregisteredMcpServe;
  registeredHostOperatorNoticesReader = emptyHostOperatorNoticesReader;
  registeredMcpDelegationAttestationsReader = emptyMcpDelegationAttestationsReader;
  registeredFocusReleaseBundleBuilder = unregisteredFocusReleaseBundleBuilder;
  registeredFocusArtifactWriter = unregisteredFocusArtifactWriter;
  registeredFocusArtifactChecker = undefined;
  registeredTrackRegistryManifest = emptyTrackRegistryManifest;
  registeredTrackMcp = unregisteredTrackMcp;
  registeredTrackEngine = undefined;
  registeredFocusThemeValidator = undefined;
  registeredFocusDossierValidator = undefined;
  registeredH2aRuntime = undefined;
  registeredProviderEvidence = undefined;
  registeredProviderEvidenceModule = undefined;
  registeredHumanOutput = undefined;
  registeredPeerPackageResolver = undefined;
  registeredLaneScopeAdapter = undefined;
  registeredConductorTrust = undefined;
  registeredWebjobs = unregisteredWebjobs;
  registeredWebjobsAuth = unregisteredWebjobsAuth;
  registeredWebjobsProc = unregisteredWebjobsProc;
  registeredHostPaths = undefined;
  registeredShippedEntryDigests = undefined;
}



