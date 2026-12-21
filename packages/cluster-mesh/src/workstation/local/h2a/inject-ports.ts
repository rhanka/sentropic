/**
 * Minimal host-injected registration seams for h2a cycle/external edges that
 * stay outside `@sentropic/cluster-mesh` (P8 wires the concrete providers).
 *
 * Follows the `registerPresenceReader` pattern (`workstation/link/presence-port.ts`).
 * No behaviour is added here; setters simply replace the default slot.
 */

import type { createLocalStore } from "./runtime/local-files/index.js";
import type { H2aRunExecutor } from "./runtime/mcp/agent-launch.js";
import type { FocusBuildManager } from "./runtime/mcp/focus-jobs.js";
import type { FocusVersionStatusProvider } from "./runtime/mcp/focus-renderer-identity.js";
import type { IdentityWorkerGate } from "./runtime/mcp/identity-state.js";
import type { McpServer } from "./runtime/mcp/server.js";
import type { AttachmentParticipant } from "./runtime/handover/participants.js";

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

let registeredMcpServe: McpServeFn = () => {
  throw new Error("runMcpServe is not registered (PORT-EDGE: inject (P8))");
};

export function registerMcpServe(fn: McpServeFn): void {
  registeredMcpServe = fn;
}

export function runMcpServe(flags: Record<string, string>, io: McpServeIo): Promise<number> | number {
  return registeredMcpServe(flags, io);
}

// PORT-EDGE: inject (P8) — captureHostOperatorNotices from h2a src/hosts/operator-notices.ts
export type HostOperatorNoticesReader = () => string[];

let registeredHostOperatorNoticesReader: HostOperatorNoticesReader = () => [];

export function registerHostOperatorNoticesReader(reader: HostOperatorNoticesReader): void {
  registeredHostOperatorNoticesReader = reader;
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

let registeredMcpDelegationAttestationsReader: McpDelegationAttestationsReader = () => ({
  values: [],
  known: false,
});

export function registerMcpDelegationAttestationsReader(
  reader: McpDelegationAttestationsReader,
): void {
  registeredMcpDelegationAttestationsReader = reader;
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

export interface FocusReleaseBundleOutcomeLike {
  readonly renderBundle: { readonly build: { readonly rendererSha256: string } };
  readonly html?: string;
  readonly htmlBytes?: number;
  readonly warnings: readonly string[];
  readonly artifact?: FocusReleaseArtifactBundleLike;
}

export type FocusReleaseBundleBuilder = (
  input: unknown,
  options?: Record<string, unknown>,
) => FocusReleaseBundleOutcomeLike;

let registeredFocusReleaseBundleBuilder: FocusReleaseBundleBuilder = () => {
  throw new Error("buildFocusReleaseBundle is not registered (PORT-EDGE: inject (P8))");
};

export function registerFocusReleaseBundleBuilder(builder: FocusReleaseBundleBuilder): void {
  registeredFocusReleaseBundleBuilder = builder;
}

export function buildFocusReleaseBundle(
  input: unknown,
  options?: Record<string, unknown>,
): FocusReleaseBundleOutcomeLike {
  return registeredFocusReleaseBundleBuilder(input, options);
}

export type FocusArtifactWriter = (output: string, content: string) => void;

let registeredFocusArtifactWriter: FocusArtifactWriter = () => {
  throw new Error("writeFocusArtifactFile is not registered (PORT-EDGE: inject (P8))");
};

export function registerFocusArtifactWriter(writer: FocusArtifactWriter): void {
  registeredFocusArtifactWriter = writer;
}

export function writeFocusArtifactFile(output: string, content: string): void {
  registeredFocusArtifactWriter(output, content);
}

// PORT-EDGE: inject (P8) — @sentropic/track/registry/manifest
export interface TrackRegistryPackageManifestPort {
  readonly entries: readonly any[];
}

let registeredTrackRegistryManifest: TrackRegistryPackageManifestPort = { entries: [] };

export function registerTrackRegistryManifest(manifest: TrackRegistryPackageManifestPort): void {
  registeredTrackRegistryManifest = manifest;
}

export const trackRegistryPackageManifest: TrackRegistryPackageManifestPort = {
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

export type TrackReadToolCaller = (
  root: any,
  name: string,
  args?: Record<string, unknown>,
) => any;

export interface TrackMcpPort {
  readonly descriptors: readonly TrackReadToolDescriptorPort[];
  readonly callTool: TrackReadToolCaller;
}

let registeredTrackMcp: TrackMcpPort = {
  descriptors: [],
  callTool: () => {
    throw new Error("callTrackReadTool is not registered (PORT-EDGE: inject (P8))");
  },
};

export function registerTrackMcp(port: TrackMcpPort): void {
  registeredTrackMcp = port;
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
    ownKeys() {
      return Reflect.ownKeys(registeredTrackMcp.descriptors);
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(registeredTrackMcp.descriptors, prop);
    },
  },
);

export function callTrackReadTool(
  root: any,
  name: string,
  args?: Record<string, unknown>,
): any {
  return registeredTrackMcp.callTool(root, name, args);
}

// PORT-EDGE: inject (P8) — @sentropic/track engine (EventStore, Track)
export interface TrackEnginePort {
  readonly EventStore: new (eventsPath: string) => any;
  readonly Track: new (store: any, opts?: { by?: string }) => any;
}

let registeredTrackEngine: TrackEnginePort | undefined;

export function registerTrackEngine(port: TrackEnginePort): void {
  registeredTrackEngine = port;
}

export function getTrackEngine(): TrackEnginePort {
  if (!registeredTrackEngine) {
    throw new Error("@sentropic/track engine is not registered (PORT-EDGE: inject (P8))");
  }
  return registeredTrackEngine;
}

// PORT-EDGE: inject (P8) — @sentropic/focus subpaths (theme, artifact, editing, validate)
export interface FocusThemeValidatorPort {
  validateThemeCss(css: string): string;
  validateThemeId(id: string): string;
}

export interface FocusDossierValidatorPort {
  validateDecisionDossierDocument(value: unknown): any;
}

export interface FocusAnchorEntryPort {
  readonly [key: string]: unknown;
}

export interface FocusArtifactCheckPort {
  checkFocusArtifact(artifact: unknown, options?: unknown): any;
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
}

export function getFocusThemeValidator(): FocusThemeValidatorPort {
  if (!registeredFocusThemeValidator) {
    throw new Error("@sentropic/focus theme validator is not registered (PORT-EDGE: inject (P8))");
  }
  return registeredFocusThemeValidator;
}

export function registerFocusDossierValidator(port: FocusDossierValidatorPort): void {
  registeredFocusDossierValidator = port;
}

export function getFocusDossierValidator(): FocusDossierValidatorPort {
  if (!registeredFocusDossierValidator) {
    throw new Error("@sentropic/focus/validate is not registered (PORT-EDGE: inject (P8))");
  }
  return registeredFocusDossierValidator;
}

// PORT-EDGE: inject (P8) — @sentropic/h2a-runtime and its subpaths
export type NativeTrustHost = "muse" | "codex" | "agy" | "claude" | "vibe";
export type TrustCliDeps = Record<string, any>;
export type ConductorTrustContext = Record<string, any>;
export type ProviderEvidencePort = Record<string, any>;
export type LaneScopeRequestPort = Record<string, any>;
export type PaneSwitchPort = Record<string, any>;

export interface H2aRuntimePort {
  readTempAuditRegistry?: (...args: any[]) => any;
  resolveConfigPath?: (...args: any[]) => any;
  writePortfolioPin?: (...args: any[]) => any;
  dedicatedRunWorktree?: (...args: any[]) => any;
  queryLanes?: (...args: any[]) => any;
  OnboardingLaunchError?: new (...args: any[]) => Error;
  [key: string]: any;
}

export interface H2aProviderEvidenceModulePort {
  directProvider?: (root: string, attachmentId: string) => ProviderEvidencePort | undefined;
  [key: string]: any;
}

export interface H2aLaneScopeAdapterModulePort {
  launchLaneInScope: (...args: any[]) => Promise<{ ok: true; child: import("node:child_process").ChildProcess } | { ok: false; reason: string }>;
  [key: string]: any;
}

export interface H2aConductorTrustModulePort {
  [key: string]: any;
}

let registeredH2aRuntime: (() => Promise<H2aRuntimePort>) | undefined;
let registeredProviderEvidence: (() => Promise<H2aProviderEvidenceModulePort>) | undefined;
let registeredLaneScopeAdapter: (() => Promise<H2aLaneScopeAdapterModulePort>) | undefined;
let registeredConductorTrust: (() => Promise<H2aConductorTrustModulePort>) | undefined;

export function registerH2aRuntimeLoader(loader: () => Promise<H2aRuntimePort>): void {
  registeredH2aRuntime = loader;
}

export async function loadH2aRuntime(): Promise<H2aRuntimePort> {
  if (!registeredH2aRuntime) {
    throw new Error("@sentropic/h2a-runtime is not registered (PORT-EDGE: inject (P8))");
  }
  return registeredH2aRuntime();
}

export function registerProviderEvidenceLoader(
  loader: () => Promise<H2aProviderEvidenceModulePort>,
): void {
  registeredProviderEvidence = loader;
}

export async function loadProviderEvidence(): Promise<H2aProviderEvidenceModulePort> {
  if (!registeredProviderEvidence) {
    throw new Error("@sentropic/h2a-runtime/provider-evidence is not registered (PORT-EDGE: inject (P8))");
  }
  return registeredProviderEvidence();
}

export function registerLaneScopeAdapterLoader(
  loader: () => Promise<H2aLaneScopeAdapterModulePort>,
): void {
  registeredLaneScopeAdapter = loader;
}

export async function loadLaneScopeAdapter(): Promise<H2aLaneScopeAdapterModulePort> {
  if (!registeredLaneScopeAdapter) {
    throw new Error("@sentropic/h2a-runtime/lane-scope-adapter is not registered (PORT-EDGE: inject (P8))");
  }
  return registeredLaneScopeAdapter();
}

export function registerConductorTrustLoader(
  loader: () => Promise<H2aConductorTrustModulePort>,
): void {
  registeredConductorTrust = loader;
}

export async function loadConductorTrust(): Promise<H2aConductorTrustModulePort> {
  if (!registeredConductorTrust) {
    throw new Error("@sentropic/h2a-runtime/conductor-trust is not registered (PORT-EDGE: inject (P8))");
  }
  return registeredConductorTrust();
}

// PORT-EDGE: inject (P8) — @sentropic/h2a-runtime/subcontractors/{webjobs,webjobs-auth,webjobs-proc}
export type WebjobCodePort = number;
export type WebjobMutationPort = Record<string, any>;
export type ExternalJobRecordPort = Record<string, any>;
export type ProcessIdentityPort = Record<string, any>;
export type WebjobSignedRequestV1Port = Record<string, any>;

export interface WebjobsPort {
  V2_KEYS: Readonly<Record<string, readonly string[]>>;
  foldWebjobs: (...args: any[]) => any;
  projectWebLanes: (...args: any[]) => any;
  commitWebjob: (...args: any[]) => any;
  jobIdFor: (...args: any[]) => any;
  scopedKeyFor: (...args: any[]) => any;
}

export interface WebjobsAuthPort {
  deriveWebjobSigner: (...args: any[]) => any;
  enrolledKeyIds: (...args: any[]) => any;
  signWebjobRequest: (...args: any[]) => any;
  verifyWebjobRequest: (...args: any[]) => any;
  webjobGrantAdmits: (...args: any[]) => any;
}

export interface WebjobsProcPort {
  isProcessAlive: (...args: any[]) => boolean;
  sweepExpiredWebjobs: (...args: any[]) => any;
  readProcessIdentity: (...args: any[]) => any;
}

let registeredWebjobs: WebjobsPort = {
  V2_KEYS: {},
  foldWebjobs: () => {
    throw new Error("foldWebjobs is not registered (PORT-EDGE: inject (P8))");
  },
  projectWebLanes: () => {
    throw new Error("projectWebLanes is not registered (PORT-EDGE: inject (P8))");
  },
  commitWebjob: () => {
    throw new Error("commitWebjob is not registered (PORT-EDGE: inject (P8))");
  },
  jobIdFor: () => {
    throw new Error("jobIdFor is not registered (PORT-EDGE: inject (P8))");
  },
  scopedKeyFor: () => {
    throw new Error("scopedKeyFor is not registered (PORT-EDGE: inject (P8))");
  },
};

let registeredWebjobsAuth: WebjobsAuthPort = {
  deriveWebjobSigner: () => {
    throw new Error("deriveWebjobSigner is not registered (PORT-EDGE: inject (P8))");
  },
  enrolledKeyIds: () => {
    throw new Error("enrolledKeyIds is not registered (PORT-EDGE: inject (P8))");
  },
  signWebjobRequest: () => {
    throw new Error("signWebjobRequest is not registered (PORT-EDGE: inject (P8))");
  },
  verifyWebjobRequest: () => {
    throw new Error("verifyWebjobRequest is not registered (PORT-EDGE: inject (P8))");
  },
  webjobGrantAdmits: () => {
    throw new Error("webjobGrantAdmits is not registered (PORT-EDGE: inject (P8))");
  },
};

let registeredWebjobsProc: WebjobsProcPort = {
  isProcessAlive: () => {
    throw new Error("isProcessAlive is not registered (PORT-EDGE: inject (P8))");
  },
  sweepExpiredWebjobs: () => {
    throw new Error("sweepExpiredWebjobs is not registered (PORT-EDGE: inject (P8))");
  },
  readProcessIdentity: () => {
    throw new Error("readProcessIdentity is not registered (PORT-EDGE: inject (P8))");
  },
};

export function registerWebjobs(port: WebjobsPort): void {
  registeredWebjobs = port;
}

export function registerWebjobsAuth(port: WebjobsAuthPort): void {
  registeredWebjobsAuth = port;
}

export function registerWebjobsProc(port: WebjobsProcPort): void {
  registeredWebjobsProc = port;
}

export const V2_KEYS: Readonly<Record<string, readonly string[]>> = new Proxy(
  {} as Record<string, readonly string[]>,
  {
    get(_target, prop, receiver) {
      return Reflect.get(registeredWebjobs.V2_KEYS, prop, receiver);
    },
    ownKeys() {
      return Reflect.ownKeys(registeredWebjobs.V2_KEYS);
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(registeredWebjobs.V2_KEYS, prop);
    },
  },
);

export const foldWebjobs: WebjobsPort["foldWebjobs"] = (...args) =>
  registeredWebjobs.foldWebjobs(...args);
export const projectWebLanes: WebjobsPort["projectWebLanes"] = (...args) =>
  registeredWebjobs.projectWebLanes(...args);
export const commitWebjob: WebjobsPort["commitWebjob"] = (...args) =>
  registeredWebjobs.commitWebjob(...args);
export const jobIdFor: WebjobsPort["jobIdFor"] = (...args) =>
  registeredWebjobs.jobIdFor(...args);
export const scopedKeyFor: WebjobsPort["scopedKeyFor"] = (...args) =>
  registeredWebjobs.scopedKeyFor(...args);

export const deriveWebjobSigner: WebjobsAuthPort["deriveWebjobSigner"] = (...args) =>
  registeredWebjobsAuth.deriveWebjobSigner(...args);
export const enrolledKeyIds: WebjobsAuthPort["enrolledKeyIds"] = (...args) =>
  registeredWebjobsAuth.enrolledKeyIds(...args);
export const signWebjobRequest: WebjobsAuthPort["signWebjobRequest"] = (...args) =>
  registeredWebjobsAuth.signWebjobRequest(...args);
export const verifyWebjobRequest: WebjobsAuthPort["verifyWebjobRequest"] = (...args) =>
  registeredWebjobsAuth.verifyWebjobRequest(...args);
export const webjobGrantAdmits: WebjobsAuthPort["webjobGrantAdmits"] = (...args) =>
  registeredWebjobsAuth.webjobGrantAdmits(...args);

export const isProcessAlive: WebjobsProcPort["isProcessAlive"] = (...args) =>
  registeredWebjobsProc.isProcessAlive(...args);
export const sweepExpiredWebjobs: WebjobsProcPort["sweepExpiredWebjobs"] = (...args) =>
  registeredWebjobsProc.sweepExpiredWebjobs(...args);
export const readProcessIdentity: WebjobsProcPort["readProcessIdentity"] = (...args) =>
  registeredWebjobsProc.readProcessIdentity(...args);
