import type { SpawnOptions } from "node:child_process";
import type { Binding, Root } from "../../../../conversation/adapters/contract.js";
import type { Get } from "../../../../conversation/adapters/opencode/messages.js";
import type { PeerCredentials, PeerCredReader } from "../../../../lane-pilot/caller-cgroup.js";
import type { CaptureEvidence } from "./capture-identity.js";
import type { ResolvedOpenTarget } from "./catalogue-watch.js";

export const captureVersions = {
  gemini: "0.71.1", agy: "1.6.4", muse: "1.5.5-R11585.1", opencode: "1.17.15",
} as const;
export type CaptureTool = keyof typeof captureVersions;
export type LaunchTarget = ResolvedOpenTarget & { pid: number; startedAt: number };

export interface CaptureExecutable {
  path: string;
  digest: string;
  version: string;
  /** Exact interpreter and entry argument for script executables. */
  interpreter?: { path: string; entryIndex: number };
}

export interface MainCaptureSession {
  id: string;
  cwd: string;
  /** Independently observed main selection, never derived from the witness.
   * Gemini observes the main header and project, Agy the main TUI route,
   * Muse the main hook caller, and OpenCode the parentless live TUI route. */
  main: true;
  originAgentSessionId?: string;
  transcript?: { directory: string; path: string; dev: number; ino: number };
}

export interface CaptureActivation {
  executable: CaptureExecutable;
  assetDigest: string;
  node: string;
  provenance: "fixture" | "installed";
  /** Plan version-qualified, child-only argv and environment. This callback
   * never writes settings or staged assets. It receives private paths. */
  overlay(input: { directory: string; entry: string; hookConfig?: string }): Promise<{
    prefix?: readonly string[];
    env?: Readonly<Record<string, string>>;
  }>;
  observe(pid: number, signal: AbortSignal): Promise<MainCaptureSession | null>;
  /** Exact native producer attestation from a kernel-authenticated peer. */
  producer(pid: number, child: number, entry: string, signal: AbortSignal): Promise<boolean>;
  /** Pinned private client with redirects disabled. OpenCode only. */
  get?: Get;
  qualification?: Pick<CaptureEvidence, "capabilities" | "receipts"> & {
    dialect: string;
    pluginIdentity: string;
    pluginVersion: string;
  };
}

export interface CaptureChild {
  readonly pid?: number;
  readonly done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export interface CapturePortsContext {
  /** Canonical, owner-only runtime directory used by all three local processes. */
  directory: string;
  peerCredentials: PeerCredReader;
  targetForRoot(root: Root): Promise<LaunchTarget | null>;
}

export interface RemoteCaptureContext extends CapturePortsContext {
  root: Root;
  target: LaunchTarget;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** The trusted local consent and exclusions check returns the active share revision. */
  authorize(binding: Binding, signal: AbortSignal): Promise<string | null>;
  /** Admit only an authorized serving process for this binding and revision. */
  authorizeReader(peer: PeerCredentials, binding: Binding, revision: string, signal: AbortSignal): Promise<boolean>;
  /** Trusted OS lock for registration/staging, released automatically on process exit. */
  withLock<T>(key: string, operation: () => Promise<T>): Promise<T>;
  /** Absence means capture unavailable. This lookup must never launch or change settings. */
  activation?(tool: CaptureTool): Promise<CaptureActivation | null>;
  assets?: string;
  spawn?(executable: string, argv: readonly string[], options: SpawnOptions): CaptureChild;
}

export type RemoteCaptureResult =
  | { status: "unavailable"; tool: CaptureTool }
  | { status: "exited"; tool: CaptureTool; code: number | null; signal: NodeJS.Signals | null; cleanupError?: string };
