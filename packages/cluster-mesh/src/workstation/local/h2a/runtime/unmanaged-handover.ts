import { scopedMkdtemp } from "./scoped-temp.mjs";
/**
 * Sanctioned MCP central handover for unmanaged (`npm i -g`) installations:
 * quiesce-and-swap (design: tmp/h-cond/central-handover/DESIGN.md, reserves
 * R1-R5 of the design review integrated).
 *
 * Steady state (source speaks handoverProtocol 1):
 *   precheck (physical double pass + isolated trial; source untouched)
 *   -> POST /_h2a-central/handover begin: in-memory admission gate (held work,
 *      never operator-stop.json), drain within drainTimeoutMs else
 *      deferred_busy; STANDBY = durable standby proof + own control CLOSED
 *   -> successor boots from the installed entry and ATOMICALLY replaces the
 *      live source's marker under preclaim (no absent-marker window)
 *   -> successor verified (ping + authenticated status + version)
 *   -> commit: the source writes its signed generation end (point of no
 *      return, R1) and exits; shims rebaseline onto the successor.
 * Any failure before commit rolls back to the source (marker + control).
 *
 * Day-1 bootstrap (source predates this protocol): drain-status polling with a
 * quiet window, verified SIGTERM, then a normal start. That source has no
 * admission barrier and cannot be restored once signalled (R3/R4 residual).
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
// PORT-EDGE: inject (P8b)
import { getH2aEntrypointPath } from "../inject-ports.js";

import { authenticatedHttpRequest, readAuthenticationKey } from "./handover/authenticated-http.js";
import { currentIdentity, ownerLiveness, readMarkerObservation, centralMcpPing } from "./handover/admission.js";
import { generationEnded } from "./handover/generation-end.js";
import { readState, publishState, replaceState } from "./handover/state.js";
import { digest } from "./handover/wire.js";
import { checkCatalogue } from "./handover/catalogue.js";
import { inspectInstalledPayload, npmLayoutOf } from "./handover/unmanaged-install.js";
import { centralMcpMarkerPath, markerDirectory, readCentralClientMarker, type CentralMcpPathsOptions } from "./mcp-central-discovery.js";
import { centralDaemonEnvironment } from "./mcp-central-start.js";
import { centralSettings, isMemoryConfigured } from "./mcp-central-policy.js";
import { BRIDGE_VERSION_RELOAD_HINT, detectBridgeVersionSkew } from "./mcp-version-alignment.js";

export const UNMANAGED_HANDOVER_DEFAULTS = Object.freeze({
  drainTimeoutMs: 10_000,
  standbyTimeoutMs: 5_000,
  // Safety bound only (the source is untouched during the trial); the trial
  // exit is the event. A starved host can need well over 30 s to boot it.
  precheckTimeoutMs: 120_000,
  convergeTimeoutMs: 30_000,
  sourceExitTimeoutMs: 15_000,
  successorStartupBudgetMs: 60_000,
  legacyQuietWindowMs: 200
});

type Identity = ReturnType<typeof currentIdentity>;
type Marker = Record<string, any>;

export type HandoverTrigger = "cli" | "mcp" | "auto";

export interface UnmanagedHandoverHooks {
  /** After the source entered STANDBY, before the successor is spawned. */
  afterStandby?(context: { handoverId: string; source: Marker }): void | Promise<void>;
  /** After the successor published its marker, before verification/commit. */
  afterSuccessorPublished?(context: { handoverId: string; successor: Marker }): void | Promise<void>;
  /** Deterministic successor-status injection (tests): substitute one attempt's status answer, or undefined for the real call. */
  successorStatus?(context: { attempt: number; successor: Marker }): Promise<{ ok: boolean; status: number; body: any } | undefined> | { ok: boolean; status: number; body: any } | undefined;
  /** Day-1 path: after the last quiet drain sample, before SIGTERM. */
  beforeLegacySignal?(context: { handoverId: string; source: Marker }): void | Promise<void>;
}

export interface UnmanagedHandoverOptions {
  paths?: CentralMcpPathsOptions;
  /** Installed entry to hand over to (default: this binary's entry). */
  entry?: string;
  drainTimeoutMs?: number;
  standbyTimeoutMs?: number;
  precheckTimeoutMs?: number;
  convergeTimeoutMs?: number;
  /** Physical + isolated precheck only; the source is never touched. */
  check?: boolean;
  trigger?: HandoverTrigger;
  /** Continue a handover scheduled by the MCP tool (detached coordinator). */
  handoverId?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  hooks?: UnmanagedHandoverHooks;
}

export interface UnmanagedHandoverResult {
  ok: boolean;
  state: string;
  handoverId?: string;
  path?: "steady" | "legacy" | "none";
  reason?: string;
  servedVersion?: string | null;
  installedVersion?: string | null;
  source?: Record<string, unknown>;
  target?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  outcome?: Record<string, unknown>;
  activeHandoverId?: string;
  tracePath?: string;
}

// Referenced timers: the CLI coordinator must stay alive while it waits.
const delay = (ms: number) => new Promise<void>(resolveDelay => { setTimeout(resolveDelay, ms); });
// PORT-EDGE: inject (P8b)
const ownEntry = () => getH2aEntrypointPath();
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

// ---------------------------------------------------------------------------
// Trace (single writer: the coordinator; the MCP tool writes SCHEDULED first)

export function handoverTracePath(stateDirectory: string, handoverId: string): string {
  return join(stateDirectory, `handover-${digest(handoverId).slice(7, 39)}.json`);
}

class Trace {
  readonly path: string;
  private observed: ReturnType<typeof readState> | undefined;
  constructor(readonly stateDirectory: string, readonly handoverId: string, private readonly historyRoot: string | undefined) {
    this.path = handoverTracePath(stateDirectory, handoverId);
    this.observed = readState(this.path, "unmanagedHandover");
  }
  value(): Record<string, any> | undefined { return this.observed?.value as Record<string, any> | undefined; }
  write(state: string, patch: Record<string, unknown>, detail?: Record<string, unknown>): void {
    const now = Date.now();
    const previous = this.value();
    const next = plain({
      schemaVersion: 1, revision: (previous?.revision ?? 0) + 1, handoverId: this.handoverId, state,
      trigger: patch.trigger ?? previous?.trigger ?? "cli", path: patch.path ?? previous?.path ?? "none",
      coordinator: previous?.coordinator ?? currentIdentity(),
      source: { ...(previous?.source ?? {}), ...((patch.source as object) ?? {}) },
      target: { ...(previous?.target ?? {}), ...((patch.target as object) ?? {}) },
      evidence: { ...(previous?.evidence ?? {}), ...((patch.evidence as object) ?? {}) },
      outcome: { ...(previous?.outcome ?? {}), ...((patch.outcome as object) ?? {}) },
      events: [...(previous?.events ?? []), { at: now, state, ...(detail ?? {}) }].slice(-64),
      createdAt: previous?.createdAt ?? now, updatedAt: now
    });
    this.observed = this.observed ? replaceState(this.path, next, "unmanagedHandover", this.observed)
      : publishState(this.path, next, "unmanagedHandover");
    if (this.historyRoot && ["CONVERGED", "PARTIAL", "ROLLED_BACK", "FAILED", "DEFERRED_BUSY", "ABORTED_PRECHECK", "DEFERRED_PAUSED"].includes(state)) {
      // Durable across reboots (the runtime directory is not): one summary
      // line per terminal outcome under the store root.
      try {
        const directory = join(this.historyRoot, "central-handover");
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        appendFileSync(join(directory, "history.jsonl"), JSON.stringify({ handoverId: this.handoverId, state, at: now,
          trigger: next.trigger, path: next.path, source: next.source, target: next.target, outcome: next.outcome }) + "\n", { mode: 0o600 });
      } catch { /* the runtime trace remains authoritative */ }
    }
  }
}

export function readHandoverTrace(paths: CentralMcpPathsOptions, handoverId?: string): Record<string, unknown> | undefined {
  const stateDirectory = markerDirectory(paths);
  if (handoverId) return readState(handoverTracePath(stateDirectory, handoverId), "unmanagedHandover")?.value as Record<string, unknown> | undefined;
  const lock = readActiveLock(stateDirectory);
  if (lock) return readState(handoverTracePath(stateDirectory, lock.handoverId), "unmanagedHandover")?.value as Record<string, unknown> | undefined;
  return undefined;
}

// ---------------------------------------------------------------------------
// Single-flight: concurrent triggers converge on one handoverId (R5).

interface ActiveLock { handoverId: string; owner: Identity; phase: "scheduled" | "running"; createdAt: number }
const activeLockPath = (stateDirectory: string) => join(stateDirectory, "handover-active.json");

function readActiveLock(stateDirectory: string): ActiveLock | undefined {
  try { return JSON.parse(readFileSync(activeLockPath(stateDirectory), "utf8")) as ActiveLock; }
  catch { return undefined; }
}
function lockAlive(lock: ActiveLock): boolean {
  if (ownerLiveness({ processIdentity: lock.owner }, currentIdentity()) !== "dead") return true;
  // A scheduled lock is owned by the scheduler until the detached coordinator adopts it.
  return lock.phase === "scheduled" && Date.now() - lock.createdAt < 30_000;
}
function writeExclusive(path: string, value: unknown): boolean {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value) + "\n", { mode: 0o600 });
  try { linkSync(temporary, path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
  finally { try { unlinkSync(temporary); } catch { /* already gone */ } }
}

/** Claim (or adopt) the single active handover; returns the active id on conflict. */
export function claimActiveHandover(stateDirectory: string, handoverId: string, phase: ActiveLock["phase"]): { claimed: true } | { claimed: false; activeHandoverId: string } {
  const path = activeLockPath(stateDirectory);
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = readActiveLock(stateDirectory);
    if (existing) {
      if (existing.handoverId === handoverId) {
        const adopted: ActiveLock = { handoverId, owner: currentIdentity(), phase, createdAt: existing.createdAt };
        writeFileSync(`${path}.adopt`, JSON.stringify(adopted) + "\n", { mode: 0o600 });
        // rename is atomic; the id is unchanged so a racing reader converges.
        renameSync(`${path}.adopt`, path);
        return { claimed: true };
      }
      if (lockAlive(existing)) return { claimed: false, activeHandoverId: existing.handoverId };
      try { unlinkSync(path); } catch { /* raced with another cleaner */ }
      continue;
    }
    if (writeExclusive(path, { handoverId, owner: currentIdentity(), phase, createdAt: Date.now() } satisfies ActiveLock)) return { claimed: true };
  }
  const existing = readActiveLock(stateDirectory);
  return { claimed: false, activeHandoverId: existing?.handoverId ?? "unknown" };
}
export function releaseActiveHandover(stateDirectory: string, handoverId: string): void {
  const existing = readActiveLock(stateDirectory);
  if (existing?.handoverId === handoverId) { try { unlinkSync(activeLockPath(stateDirectory)); } catch { /* gone */ } }
}

// ---------------------------------------------------------------------------
// Authenticated control requests

async function control(markerPath: string, marker: Marker, path: string, method: "GET" | "POST", body?: unknown, timeoutMs = 5_000) {
  const response = await authenticatedHttpRequest(markerPath, marker, new URL(path, marker.endpoint), {
    method, headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  let json: any;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 512) }; }
  return { status: response.status as number, ok: Boolean(response.ok), body: json };
}

// ---------------------------------------------------------------------------
// Precheck: physical double pass + isolated trial of the installed entry.

export interface PrecheckEvidence {
  packageVersion: string; entryDigest: string; evidenceDigest: string; prefix: string; entrypoint: string;
  trial: { packageVersion: string; protocol: number; descriptorDigest: string; contractDigest: string; tools: number; elapsedMs: number };
  precheckDigest: string;
}

/** Runs inside the isolated trial child (`mcp-central-precheck --unmanaged`). */
export async function runUnmanagedPrecheckTrial(options: { root: string; runtimeBase: string; prefix: string }): Promise<Record<string, unknown>> {
  const { startCentralMcpServer } = await import("./mcp-central.js");
  const started = await startCentralMcpServer({ root: options.root, runtimeBase: options.runtimeBase,
    physicalPrefix: options.prefix, precheck: true, env: process.env });
  if (started.kind !== "started") throw new Error("precheck_not_fresh");
  try {
    const health = await fetch(new URL("/_h2a-central/health", started.endpoint), { signal: AbortSignal.timeout(5_000) });
    if (!health.ok) throw new Error("precheck_health_failed");
    const markerPath = join(options.runtimeBase, "h2a-mcp-central", "marker.json");
    const marker = readCentralClientMarker(markerPath) as Marker;
    const catalogue = await control(markerPath, marker, "/_h2a-central/catalogue", "GET");
    if (!catalogue.ok) throw new Error("precheck_catalogue_failed");
    checkCatalogue(catalogue.body);
    const status = await control(markerPath, marker, "/_h2a-central/status", "GET");
    if (!status.ok || status.body?.protocol !== 2) throw new Error("precheck_protocol_mismatch");
    return { precheckReady: true, unmanaged: true, packageVersion: marker.packageVersion, protocol: status.body.protocol,
      descriptorDigest: catalogue.body.descriptorDigest, contractDigest: catalogue.body.contractDigest,
      tools: Array.isArray(catalogue.body.tools) ? catalogue.body.tools.length : 0, processIdentity: currentIdentity() };
  } finally { await started.stop(); }
}

export async function precheckInstalledEntry(entry: string, timeoutMs: number = UNMANAGED_HANDOVER_DEFAULTS.precheckTimeoutMs): Promise<PrecheckEvidence> {
  const physical = inspectInstalledPayload(entry);
  const directory = scopedMkdtemp("unmanaged-precheck-", process.cwd(), "handover");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: "C.UTF-8", H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0" };
  for (const [name, leaf] of Object.entries({ HOME: "home", XDG_RUNTIME_DIR: "run", XDG_CONFIG_HOME: "config",
    XDG_STATE_HOME: "state", XDG_DATA_HOME: "data", XDG_CACHE_HOME: "cache", TMPDIR: "tmp", H2A_ROOT: "store" })) {
    env[name] = join(directory, leaf); mkdirSync(env[name]!, { mode: 0o700 });
  }
  env.TMP = env.TEMP = env.TMPDIR;
  const started = Date.now();
  let output = "";
  try {
    const child = spawn(process.execPath, [physical.layout.entrypoint, "mcp-central-precheck", "--unmanaged",
      "--root", env.H2A_ROOT!, "--runtime-base", env.XDG_RUNTIME_DIR!, "--prefix", physical.layout.prefix],
      { env, cwd: env.HOME, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); escalation = setTimeout(() => child.kill("SIGKILL"), 500); }, timeoutMs);
    const cap = (bytes: Buffer) => { output += String(bytes); if (Buffer.byteLength(output) > 64 * 1024) child.kill("SIGTERM"); };
    child.stdout.on("data", cap); child.stderr.on("data", cap);
    const code = await new Promise<number | null>((resolveExit, reject) => { child.once("error", reject); child.once("close", resolveExit); })
      .finally(() => { clearTimeout(timer); if (escalation) clearTimeout(escalation); });
    if (code !== 0 || timedOut) throw new Error("aborted_precheck", { cause: { exitCode: code, timedOut, output: output.slice(-2048) } });
    const result = output.split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
      .find(r => r?.precheckReady === true && r.unmanaged === true);
    if (!result || result.packageVersion !== physical.packageVersion || result.protocol !== 2) {
      throw new Error("aborted_precheck", { cause: { reason: "precheck_readiness_mismatch", output: output.slice(-2048) } });
    }
    const trial = { packageVersion: result.packageVersion, protocol: result.protocol, descriptorDigest: result.descriptorDigest,
      contractDigest: result.contractDigest, tools: result.tools, elapsedMs: Date.now() - started };
    const evidence = { packageVersion: physical.packageVersion, entryDigest: physical.entryDigest, evidenceDigest: physical.evidenceDigest,
      prefix: physical.layout.prefix, entrypoint: physical.layout.entrypoint, trial };
    return { ...evidence, precheckDigest: digest(evidence) };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------------------
// Process helpers (verified identity only; never a bare pid)

function liveness(identity: Identity | undefined): "alive" | "dead" | "unknown" {
  return identity ? ownerLiveness({ processIdentity: identity }, currentIdentity()) as "alive" | "dead" | "unknown" : "unknown";
}
function signalVerified(identity: Identity | undefined, signal: NodeJS.Signals): boolean {
  if (liveness(identity) !== "alive") return false;
  try { process.kill(identity!.pid, signal); return true; } catch { return false; }
}
async function waitDead(identity: Identity | undefined, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (liveness(identity) === "dead") return true;
    await delay(25);
  }
  return liveness(identity) === "dead";
}

// ---------------------------------------------------------------------------
// Coordinator

function versionOf(marker: Marker | undefined): string | null { return typeof marker?.packageVersion === "string" ? marker.packageVersion : null; }

export async function runUnmanagedHandover(options: UnmanagedHandoverOptions = {}): Promise<UnmanagedHandoverResult> {
  try {
    if (isMemoryConfigured(options.env ?? process.env)) {
      return { ok: false, state: "FAILED", path: "none", reason: "memory_central_deployment_managed" };
    }
  } catch {
    return { ok: false, state: "FAILED", path: "none", reason: "memory_central_config_invalid" };
  }
  const paths = options.paths ?? {};
  const log = options.log ?? (() => {});
  const trigger: HandoverTrigger = options.trigger ?? "cli";
  const drainTimeoutMs = Math.min(120_000, options.drainTimeoutMs ?? UNMANAGED_HANDOVER_DEFAULTS.drainTimeoutMs);
  const standbyTimeoutMs = options.standbyTimeoutMs ?? UNMANAGED_HANDOVER_DEFAULTS.standbyTimeoutMs;
  const convergeTimeoutMs = options.convergeTimeoutMs ?? UNMANAGED_HANDOVER_DEFAULTS.convergeTimeoutMs;
  const entry = options.entry ?? ownEntry();
  const markerPath = centralMcpMarkerPath(paths);
  const stateDirectory = dirname(markerPath);

  let marker: Marker | undefined;
  try { marker = readCentralClientMarker(markerPath) as Marker; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (!marker) {
    return { ok: true, state: "NOT_RUNNING", path: "none", reason: "central_not_running",
      installedVersion: (() => { try { return inspectInstalledPayload(entry).packageVersion; } catch { return null; } })() };
  }
  if (marker.schemaVersion !== 2 || marker.protocol !== 2) return { ok: false, state: "FAILED", reason: "legacy_requires_cold_upgrade" };
  const layout = npmLayoutOf(entry);
  if (!layout) return { ok: false, state: "FAILED", reason: "installation_layout_unsupported", servedVersion: versionOf(marker) };
  if (digest({ canonicalPrefix: layout.prefix, uid: process.getuid!() }) !== marker.prefixId) {
    return { ok: false, state: "FAILED", reason: "installation_prefix_mismatch", servedVersion: versionOf(marker) };
  }
  const paused = (() => { try { return readState(join(marker.stateDirectory, "operator-stop.json"), "pause")?.value.paused === true; } catch { return false; } })();

  const handoverId = options.handoverId ?? randomUUID();
  const trace = options.check ? undefined : new Trace(marker.stateDirectory, handoverId, marker.root);
  const scheduled = trace?.value();
  const source = { generation: marker.generation, pid: marker.pid, packageVersion: versionOf(marker), processIdentity: marker.processIdentity };
  const finish = (state: string, result: Omit<UnmanagedHandoverResult, "state" | "handoverId">, detail?: Record<string, unknown>): UnmanagedHandoverResult => {
    trace?.write(state, { trigger, path: result.path ?? "none", source: result.source, target: result.target, evidence: result.evidence, outcome: result.outcome }, detail);
    if (!options.check && trace) releaseActiveHandover(marker!.stateDirectory, handoverId);
    return { handoverId, state, ...result, ...(trace ? { tracePath: trace.path } : {}) };
  };

  if (!options.check) {
    const claim = claimActiveHandover(marker.stateDirectory, handoverId, "running");
    if (!claim.claimed) return { ok: false, state: "IN_PROGRESS", handoverId, activeHandoverId: claim.activeHandoverId, reason: "handover_in_progress" };
  }
  if (paused) return finish("DEFERRED_PAUSED", { ok: false, reason: "deferred_paused", path: "none", source });

  // 1. Physical + isolated precheck. The source is not contacted for writes.
  let precheck: PrecheckEvidence;
  try {
    log(`precheck: installed entry ${layout.entrypoint}`);
    precheck = await precheckInstalledEntry(layout.entrypoint, options.precheckTimeoutMs);
  } catch (error) {
    const reason = (error as Error).message === "aborted_precheck" ? String(((error as Error).cause as any)?.reason ?? "precheck_failed") : (error as Error).message;
    return finish("ABORTED_PRECHECK", { ok: false, reason, path: "none", source, servedVersion: versionOf(marker),
      outcome: { impactMs: 0, cause: plain((error as Error).cause ?? null) } });
  }
  if (scheduled?.evidence?.evidenceDigest && scheduled.evidence.evidenceDigest !== precheck.evidenceDigest) {
    return finish("ABORTED_PRECHECK", { ok: false, reason: "legacy_installation_changed", path: "none", source,
      evidence: { evidenceDigest: precheck.evidenceDigest }, outcome: { impactMs: 0 } });
  }
  const evidence = { precheckDigest: precheck.precheckDigest, evidenceDigest: precheck.evidenceDigest, entryDigest: precheck.entryDigest,
    trial: precheck.trial };
  const target = { packageVersion: precheck.packageVersion, entryDigest: precheck.entryDigest, entrypoint: precheck.entrypoint };

  // 2. Source protocol and drift.
  // The protocol is read from an answered status only. A status that cannot
  // be read (a starved source) is never evidence of a legacy source: falling
  // back would SIGTERM a central that could have been swapped with rollback.
  let sourceStatus: any, statusError = "source_status_unavailable";
  for (const budget of [5_000, 10_000, 15_000, 20_000]) {
    try {
      const status = await control(markerPath, marker, "/_h2a-central/status", "GET", undefined, budget);
      if (status.ok && status.body && typeof status.body === "object") { sourceStatus = status.body; break; }
      statusError = `source_status_http_${status.status}`;
    } catch (error) { statusError = `source_status_unavailable:${(error as Error).message}`; }
    if (ownerLiveness(marker, currentIdentity()) === "dead") break;
    await delay(250);
  }
  if (!sourceStatus) {
    const current = (() => { try { return readCentralClientMarker(markerPath) as Marker; } catch { return undefined; } })();
    if (current?.generation !== marker.generation) {
      return finish("ABORTED_PRECHECK", { ok: false, reason: "source_changed", path: "none", source, evidence, outcome: { impactMs: 0 } });
    }
    return finish("ABORTED_PRECHECK", { ok: false, reason: statusError, path: "none", source, evidence, outcome: { impactMs: 0 } });
  }
  const steady = sourceStatus.handoverProtocol === 1;
  const servedDigest = typeof sourceStatus?.entryDigest === "string" ? sourceStatus.entryDigest : null;
  if (versionOf(marker) === precheck.packageVersion && servedDigest && servedDigest === precheck.entryDigest) {
    return finish("ALREADY_CURRENT", { ok: true, reason: "already_current", path: "none", source, target, evidence,
      servedVersion: versionOf(marker), installedVersion: precheck.packageVersion });
  }
  if (options.check) {
    return { ok: true, state: "CHECKED", path: steady ? "steady" : "legacy", servedVersion: versionOf(marker),
      installedVersion: precheck.packageVersion, source, target, evidence,
      outcome: { wouldHandover: true, sourceProtocol: steady ? "handover/1" : "legacy", attachments: sourceStatus?.attachments ?? null } };
  }
  trace!.write("PRECHECKED", { trigger, path: steady ? "steady" : "legacy", source, target, evidence });
  const attachmentsBefore = Number.isSafeInteger(sourceStatus?.attachments) ? sourceStatus.attachments as number : null;
  const startedAt = Date.now();
  try {
    if (steady) return await steadySwap();
    return await legacySwap();
  } catch (error) {
    return finish("FAILED", { ok: false, reason: (error as Error).message, path: steady ? "steady" : "legacy", source, target, evidence });
  }

  async function launchSuccessor(handoverFrom?: { handoverId: string; sourceGeneration: string }) {
    const { launchCentral } = await import("./handover/launch.js");
    return launchCentral({ directory: markerDirectory(paths), root: marker!.root, installation: undefined,
      physicalPrefix: layout!.prefix, fallbackEntry: layout!.entrypoint,
      environment: { ...centralDaemonEnvironment(options.env ?? process.env), H2A_MCP_CENTRAL: "1",
        ...((options.env ?? process.env).H2A_MCP_CENTRAL_ENDPOINT ? { H2A_MCP_CENTRAL_ENDPOINT: (options.env ?? process.env).H2A_MCP_CENTRAL_ENDPOINT } : {}) },
      // The source holds STANDBY for its live coordinator: a successor that
      // boots slowly on a loaded host is waited for (bounded) rather than
      // rolled back after the shim-autostart 10 s budget.
      kind: "controller", startupBudgetMs: UNMANAGED_HANDOVER_DEFAULTS.successorStartupBudgetMs,
      ...(handoverFrom ? { handoverFrom } : {}) }) as Promise<{ reused: boolean; marker: Marker; spawnedPid?: number }>;
  }

  async function converge(successor: Marker, phase: Record<string, unknown>): Promise<UnmanagedHandoverResult> {
    const successorPath = markerPath;
    const deadline = Date.now() + convergeTimeoutMs;
    let attachments = 0, status: any;
    while (Date.now() < deadline) {
      try {
        const response = await control(successorPath, successor, "/_h2a-central/status", "GET", undefined, 3_000);
        status = response.body; attachments = Number(status?.attachments ?? 0);
      } catch { /* successor busy: retry within the bound */ }
      if (attachmentsBefore === null || attachments >= attachmentsBefore) break;
      await delay(200);
    }
    const pause = (() => { try { return readState(join(marker!.stateDirectory, "operator-stop.json"), "pause")?.value.paused === true; } catch { return false; } })();
    const outcome = { ...phase, attachmentsBefore, reattached: attachments, reattachMs: Date.now() - startedAt,
      servedVersion: versionOf(successor), paused: pause, totalMs: Date.now() - startedAt };
    const converged = attachmentsBefore === null || attachments >= attachmentsBefore;
    return finish(converged ? "CONVERGED" : "PARTIAL", { ok: converged && versionOf(successor) === precheck.packageVersion && !pause,
      path: phase.path as "steady" | "legacy", source, evidence, servedVersion: versionOf(successor), installedVersion: precheck.packageVersion,
      target: { ...target, generation: successor.generation, pid: successor.pid }, outcome });
  }

  async function steadySwap(): Promise<UnmanagedHandoverResult> {
    // The scheduled payload must still be the precheck-verified one.
    const physical = inspectInstalledPayload(layout!.entrypoint);
    if (physical.evidenceDigest !== precheck.evidenceDigest) {
      return finish("ABORTED_PRECHECK", { ok: false, reason: "legacy_installation_changed", path: "steady", source, target, evidence, outcome: { impactMs: 0 } });
    }
    trace!.write("QUIESCING", { path: "steady" }, { drainTimeoutMs });
    const beginBody = { op: "begin", handoverId, drainTimeoutMs, standbyTimeoutMs, coordinator: { pid: process.pid, startTime: currentIdentity().startTime } };
    let begin: { ok: boolean; status: number; body: any };
    try {
      begin = await control(markerPath, marker!, "/_h2a-central/handover", "POST", beginBody, drainTimeoutMs + 30_000);
    } catch (error) {
      // A lost answer under load: begin is idempotent per handoverId (the
      // source answers its current state for the same id), so replaying it
      // reads the real outcome instead of guessing; the flow continues on it.
      begin = await control(markerPath, marker!, "/_h2a-central/handover", "POST", beginBody, drainTimeoutMs + 30_000)
        .catch(() => ({ ok: false, status: 0, body: { error: (error as Error).message } }));
    }
    if (begin.body?.state === "deferred_busy") {
      return finish("DEFERRED_BUSY", { ok: false, reason: "deferred_busy", path: "steady", source, target, evidence,
        outcome: { drain: begin.body.drain, drainMs: begin.body.drainMs, impactMs: begin.body.drainMs } });
    }
    if (!begin.ok || begin.body?.state !== "STANDBY") {
      const reason = String(begin.body?.error ?? `handover_begin_http_${begin.status}`);
      return finish(reason === "deferred_paused" ? "DEFERRED_PAUSED" : "ROLLED_BACK", { ok: false, reason, path: "steady", source, target, evidence,
        outcome: { begin: begin.body } });
    }
    const standbyAt = Date.now();
    trace!.write("STANDBY", { outcome: { drainMs: begin.body.drainMs, drain: begin.body.drain, attachmentsAtStandby: begin.body.attachments } });
    const rollback = async (reason: string, successor?: Marker): Promise<UnmanagedHandoverResult> => {
      if (successor && successor.generation !== marker!.generation) {
        signalVerified(successor.processIdentity, "SIGKILL");
        await waitDead(successor.processIdentity, 5_000);
      }
      const slot = readState(join(marker!.stateDirectory, "startup-reservation.json"), "startupReservation")?.value as any;
      if (slot?.candidateIdentity && slot.candidateIdentity.pid !== marker!.pid && slot.state !== "READY") {
        signalVerified(slot.candidateIdentity, "SIGKILL");
        await waitDead(slot.candidateIdentity, 5_000);
      }
      let restore = await control(markerPath, marker!, "/_h2a-central/handover", "POST", { op: "rollback", handoverId, reason }, 45_000).catch(error => ({ ok: false, status: 0, body: { error: (error as Error).message } }));
      for (let i = 0; !restore.ok && i < 10 && ["successor_alive", "The operation was aborted", "authority_lock_unavailable"].includes(String(restore.body?.error)); i++) {
        await delay(200);
        restore = await control(markerPath, marker!, "/_h2a-central/handover", "POST", { op: "rollback", handoverId, reason }, 45_000).catch(error => ({ ok: false, status: 0, body: { error: (error as Error).message } }));
      }
      return finish(restore.ok ? "ROLLED_BACK" : "FAILED", { ok: false, reason, path: "steady", source, target, evidence,
        outcome: { rollback: restore.body, swapWindowMs: Date.now() - standbyAt } });
    };
    await options.hooks?.afterStandby?.({ handoverId, source: marker! });
    trace!.write("STARTING_SUCCESSOR", {});
    let launched;
    try { launched = await launchSuccessor({ handoverId, sourceGeneration: marker!.generation }); }
    catch (error) { return rollback(`successor_start_failed:${(error as Error).message}`); }
    const successor = launched.marker;
    if (launched.reused || successor.generation === marker!.generation) return rollback("successor_not_published");
    await options.hooks?.afterSuccessorPublished?.({ handoverId, successor });
    // A freshly booted successor may answer slowly under load: bounded retries
    // (about 10 s) before declaring it unresponsive and rolling back.
    let successorStatus: { ok: boolean; status: number; body: any } | undefined, lastError = "successor_unresponsive";
    for (let attempt = 0; attempt < 8 && !successorStatus; attempt++) {
      if (attempt) await delay(250);
      if (liveness(successor.processIdentity as Identity) === "dead") { lastError = "successor_exited"; break; }
      const ping = await centralMcpPing(successor.endpoint, 1_500).catch(() => ({ kind: "dead" as const }));
      if (ping.kind !== "generation" || ping.generation !== successor.generation) { lastError = "successor_unresponsive"; continue; }
      try {
        const injected = await options.hooks?.successorStatus?.({ attempt, successor });
        const response = injected ?? await control(markerPath, successor, "/_h2a-central/status", "GET", undefined, 3_000);
        if (response.ok) successorStatus = response;
        else lastError = `successor_status_http_${response.status}`;
      }
      catch (error) { lastError = `successor_status_failed:${(error as Error).message}`; }
    }
    if (!successorStatus) return rollback(lastError, successor);
    if (successorStatus.body?.protocol !== 2 || versionOf(successor) !== precheck.packageVersion) {
      return rollback("successor_version_mismatch", successor);
    }
    const commit = await control(markerPath, marker!, "/_h2a-central/handover", "POST",
      { op: "commit", handoverId, successorGeneration: successor.generation }, 10_000)
      .catch(error => ({ ok: false, status: 0, body: { error: (error as Error).message } }));
    let committed = commit.ok && commit.body?.state === "COMMITTED";
    if (!committed) {
      // A lost commit acknowledgement is resolved by the durable proof only.
      try { committed = generationEnded(marker!, readAuthenticationKey(markerPath, successor)); } catch { committed = false; }
    }
    if (!committed) return rollback(`commit_refused:${String(commit.body?.error ?? commit.status)}`, successor);
    const swapWindowMs = Date.now() - standbyAt;
    trace!.write("COMMITTED", { target: { generation: successor.generation, pid: successor.pid } }, { swapWindowMs });
    const sourceExited = await waitDead(marker!.processIdentity as Identity, UNMANAGED_HANDOVER_DEFAULTS.sourceExitTimeoutMs);
    return converge(successor, { path: "steady", drainMs: begin.body.drainMs, swapWindowMs, sourceExited,
      heldDuringSwap: commit.body?.gate?.heldTotal ?? null });
  }

  async function legacySwap(): Promise<UnmanagedHandoverResult> {
    // Day-1: no admission barrier on the source (R3). Require a quiet window:
    // two complete drain samples with the same revision >= quietWindowMs apart.
    trace!.write("QUIESCING", { path: "legacy" }, { drainTimeoutMs });
    const sample = async () => {
      const payload = {};
      const step = { protocolVersion: 1, mode: "cold-stop", upgradeId: `unmanaged-${handoverId}`, handoverId, transactionEpoch: 1,
        expectedGeneration: marker!.generation, expectedPublicationEpoch: marker!.publicationEpoch, inventoryRevision: 1,
        stepId: randomUUID(), payloadDigest: digest(payload) };
      const response = await control(markerPath, marker!, "/_h2a-central/admin/drain-status", "POST", { step, payload, coordinator: currentIdentity() });
      if (!response.ok) throw new Error(`legacy_drain_unavailable:${String(response.body?.error ?? response.status)}`);
      return response.body as { revision: number; complete: boolean } & Record<string, number>;
    };
    const deadline = Date.now() + drainTimeoutMs;
    let previous: { revision: number; complete: boolean; at: number } | undefined;
    let quietAt: number | undefined;
    for (;;) {
      const drain = await sample();
      const at = Date.now();
      if (drain.complete && previous?.complete && previous.revision === drain.revision && at - previous.at >= UNMANAGED_HANDOVER_DEFAULTS.legacyQuietWindowMs) {
        quietAt = at; break;
      }
      if (!drain.complete || !previous || previous.revision !== drain.revision) previous = { revision: drain.revision, complete: drain.complete, at };
      if (at >= deadline) {
        return finish("DEFERRED_BUSY", { ok: false, reason: "deferred_busy", path: "legacy", source, target, evidence, outcome: { drain, impactMs: 0 } });
      }
      await delay(50);
    }
    if (liveness(marker!.processIdentity as Identity) !== "alive") return finish("FAILED", { ok: false, reason: "source_liveness_unverified", path: "legacy", source, target, evidence });
    await options.hooks?.beforeLegacySignal?.({ handoverId, source: marker! });
    const signalledAt = Date.now();
    if (!signalVerified(marker!.processIdentity as Identity, "SIGTERM")) return finish("FAILED", { ok: false, reason: "source_signal_failed", path: "legacy", source, target, evidence });
    trace!.write("COMMITTED", {}, { quietToSignalMs: signalledAt - quietAt!, note: "legacy source cannot be restored once signalled" });
    const exited = await waitDead(marker!.processIdentity as Identity, UNMANAGED_HANDOVER_DEFAULTS.sourceExitTimeoutMs);
    if (!exited) return finish("FAILED", { ok: false, reason: "source_exit_timeout", path: "legacy", source, target, evidence });
    const ended = (() => { try { return generationEnded(marker!, readAuthenticationKey(markerPath, marker!)); } catch { return false; } })();
    trace!.write("STARTING_SUCCESSOR", {}, { sourceGenerationEnded: ended });
    let launched;
    try { launched = await launchSuccessor(); }
    catch (error) {
      return finish("FAILED", { ok: false, reason: `successor_start_failed:${(error as Error).message}`, path: "legacy", source, target, evidence,
        outcome: { residual: "shim ensure() keeps retrying the installed entry; the legacy source is not restorable" } });
    }
    const successor = launched.marker;
    if (versionOf(successor) !== precheck.packageVersion) {
      return finish("FAILED", { ok: false, reason: "successor_version_mismatch", path: "legacy", source, target: { ...target, generation: successor.generation }, evidence });
    }
    return converge(successor, { path: "legacy", quietToSignalMs: signalledAt - quietAt!, sourceGenerationEnded: ended, reusedSuccessor: launched.reused });
  }
}

// ---------------------------------------------------------------------------
// Owner CLI: `h2a central handover`

/**
 * Exit 0: converged, already current, not running or check passed; 2: deferred
 * (busy/paused/in progress), rolled back or aborted with the running central
 * still serving; 3: failed; 1: usage.
 */
export async function runCentralHandoverCli(flags: Record<string, string>,
  streams: { stdout: { write(chunk: string): unknown }; stderr: { write(chunk: string): unknown } }): Promise<number> {
  const known = new Set(["runtime-base", "drain-timeout-ms", "check", "json", "execute-detached", "trigger"]);
  const unknown = Object.keys(flags).filter(key => !known.has(key));
  if (unknown.length) { streams.stderr.write(`h2a central handover: unknown flag --${unknown[0]}\n`); return 1; }
  const drain = flags["drain-timeout-ms"];
  if (drain !== undefined && !/^[0-9]+$/.test(drain)) { streams.stderr.write("h2a central handover: --drain-timeout-ms must be an integer\n"); return 1; }
  const trigger = flags.trigger ?? "cli";
  if (!["cli", "mcp", "auto"].includes(trigger)) { streams.stderr.write("h2a central handover: --trigger must be cli, mcp or auto\n"); return 1; }
  const detached = flags["execute-detached"];
  if (detached === "true") { streams.stderr.write("h2a central handover: --execute-detached requires a handover id\n"); return 1; }
  const json = flags.json === "true" || detached !== undefined;
  const result = await runUnmanagedHandover({
    paths: flags["runtime-base"] ? { runtimeBase: flags["runtime-base"] } : {},
    check: flags.check === "true",
    trigger: trigger as HandoverTrigger,
    ...(drain !== undefined ? { drainTimeoutMs: Number(drain) } : {}),
    ...(detached ? { handoverId: detached } : {}),
    ...(json ? {} : { log: (line: string) => streams.stderr.write(`h2a central handover: ${line}\n`) })
  });
  if (json) streams.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else {
    streams.stdout.write(`${result.state}${result.reason ? ` (${result.reason})` : ""}: served ${result.servedVersion ?? "?"} -> installed ${result.installedVersion ?? "?"}${result.handoverId ? ` [handover ${result.handoverId}]` : ""}\n`);
    if (result.tracePath) streams.stdout.write(`trace: ${result.tracePath}\n`);
  }
  if (result.ok) return 0;
  return result.state === "FAILED" ? 3 : 2;
}

// ---------------------------------------------------------------------------
// Detached coordinator (MCP execute / auto-handover)

export function spawnDetachedCoordinator(request: { entry: string; runtimeBase?: string; stateDirectory: string; trigger: HandoverTrigger;
  handoverId?: string; drainTimeoutMs?: number; env?: NodeJS.ProcessEnv }): { pid: number | undefined; logPath: string } {
  const handoverId = request.handoverId ?? randomUUID();
  const logPath = join(request.stateDirectory, `handover-${digest(handoverId).slice(7, 39)}.log`);
  const log = openSync(logPath, "a", 0o600);
  try {
    const child = spawn(process.execPath, [request.entry, "central", "handover", "--execute-detached", handoverId, "--trigger", request.trigger, "--json",
      ...(request.runtimeBase ? ["--runtime-base", request.runtimeBase] : []),
      ...(request.drainTimeoutMs ? ["--drain-timeout-ms", String(request.drainTimeoutMs)] : [])],
      { detached: true, cwd: (request.env ?? process.env).HOME ?? "/", env: { ...centralDaemonEnvironment(request.env ?? process.env), H2A_MCP_CENTRAL: "1" },
        stdio: ["ignore", log, log] });
    child.unref();
    try { writeSync(log, `h2a central handover: detached coordinator pid=${child.pid} handover=${handoverId} trigger=${request.trigger}\n`); } catch { /* log only */ }
    return { pid: child.pid, logPath };
  } finally { closeSync(log); }
}

// ---------------------------------------------------------------------------
// MCP tools: h2a_central_status, h2a_central_handover

export interface CentralToolContext {
  /** Caller identity readiness as reported by the attachment's controller. */
  identity: { state: string; instance?: string };
  /** Registered roles of an instance (registry lookup). */
  rolesOf(instance: string): readonly string[] | undefined;
  env?: NodeJS.ProcessEnv;
  paths?: CentralMcpPathsOptions;
}

export async function centralStatusReport(paths: CentralMcpPathsOptions = {}, entry = ownEntry()): Promise<Record<string, unknown>> {
  const { centralOperator } = await import("./mcp-central-operator.js");
  const base = await centralOperator("status", paths) as Record<string, unknown>;
  let marker: Marker | undefined;
  try { marker = readCentralClientMarker(centralMcpMarkerPath(paths)) as Marker; } catch { marker = undefined; }
  let installed: { packageVersion: string; entryDigest: string } | undefined;
  let installation = "unsupported";
  const layout = npmLayoutOf(entry);
  if (layout) {
    installation = "npm-global";
    try { const { fingerprint } = await import("./handover/unmanaged-install.js"); installed = fingerprint(layout); } catch { installed = undefined; }
  }
  const servedVersion = (typeof base.servedVersion === "string" ? base.servedVersion : null) ?? versionOf(marker);
  const installedVersion = (typeof base.installedVersion === "string" ? base.installedVersion : null) ?? installed?.packageVersion ?? null;
  const sensor = typeof base.driftDetected === "boolean";
  const driftDetected = sensor ? base.driftDetected as boolean
    : Boolean(servedVersion && installedVersion && servedVersion !== installedVersion);
  const bridgeVersionDrift = detectBridgeVersionSkew(base.transports, installedVersion ?? servedVersion);
  return { ...base, servedVersion, installedVersion, entryDigest: base.entryDigest ?? null,
    installedEntryDigest: base.installedEntryDigest ?? installed?.entryDigest ?? null, driftDetected,
    driftSource: sensor ? "central-sensor" : "local-observation", installation: base.installation ?? installation,
    handoverProtocol: base.handoverProtocol ?? null, bridgeVersionDrift,
    ...(bridgeVersionDrift.length > 0 ? { bridgeVersionHint: BRIDGE_VERSION_RELOAD_HINT } : {}) };
}

function executeAllowed(context: CentralToolContext): { ok: true; instance: string; roles: readonly string[] } | { ok: false; error: string } {
  const policy = (() => { try { return centralSettings(context.env ?? process.env).handoverExecute ?? "control"; } catch { return "control"; } })();
  const allowed = policy === "conductor" ? ["CONTROL", "CONDUCTOR"] : ["CONTROL"];
  if (context.identity.state === "identity_pending" || context.identity.state === "identity_failed") return { ok: false, error: context.identity.state };
  if (context.identity.state !== "identity_ready" || !context.identity.instance) return { ok: false, error: "handover_identity_required" };
  const roles = context.rolesOf(context.identity.instance) ?? [];
  if (!roles.some(role => allowed.includes(role))) return { ok: false, error: "handover_role_required" };
  return { ok: true, instance: context.identity.instance, roles };
}

export async function centralHandoverTool(args: Record<string, unknown> | undefined, context: CentralToolContext): Promise<Record<string, unknown>> {
  const mode = args?.mode ?? "check";
  const paths = context.paths ?? {};
  if (mode === "status") {
    const trace = readHandoverTrace(paths, typeof args?.handoverId === "string" ? args.handoverId : undefined);
    return { mode, trace: trace ?? null, ...(await centralStatusReport(paths)) };
  }
  const drainTimeoutMs = Number.isSafeInteger(args?.drainTimeoutMs) && Number(args!.drainTimeoutMs) >= 50 ? Number(args!.drainTimeoutMs) : undefined;
  if (mode === "check") {
    const result = await runUnmanagedHandover({ paths, check: true, trigger: "mcp", env: context.env, ...(drainTimeoutMs ? { drainTimeoutMs } : {}) });
    return { mode, ...result };
  }
  if (mode !== "execute") return { error: "h2a_central_handover: mode must be check, execute or status" };
  const guard = executeAllowed(context);
  if (!guard.ok) {
    return { error: guard.error, mode, retryable: guard.error === "identity_pending",
      policy: "execute is restricted to the owner CLI and to callers registered with an allowed role (h2a.central.handoverExecute)" };
  }
  // Check first (physical + isolated trial) so a broken payload never quiesces.
  const checked = await runUnmanagedHandover({ paths, check: true, trigger: "mcp", env: context.env });
  if (checked.state !== "CHECKED") return { mode, ...checked };
  const markerPath = centralMcpMarkerPath(paths);
  const marker = readCentralClientMarker(markerPath) as Marker;
  const handoverId = randomUUID();
  const claim = claimActiveHandover(marker.stateDirectory, handoverId, "scheduled");
  if (!claim.claimed) return { mode, state: "IN_PROGRESS", handoverId: claim.activeHandoverId, activeHandoverId: claim.activeHandoverId };
  const trace = new Trace(marker.stateDirectory, handoverId, marker.root);
  trace.write("SCHEDULED", { trigger: "mcp", path: checked.path, source: checked.source, target: checked.target, evidence: checked.evidence },
    { requestedBy: guard.instance });
  // The MCP call returns now: draining inline would hold activeCalls=1 on
  // the very source being quiesced (self-deadlock). The coordinator runs
  // detached from the installed entry.
  const spawned = spawnDetachedCoordinator({ entry: String((checked.target as any)?.entrypoint ?? ownEntry()), runtimeBase: paths.runtimeBase,
    stateDirectory: marker.stateDirectory, trigger: "mcp", handoverId, ...(drainTimeoutMs ? { drainTimeoutMs } : {}), env: context.env });
  return { mode, state: "handover_scheduled", handoverId, coordinatorPid: spawned.pid ?? null, logPath: spawned.logPath,
    servedVersion: checked.servedVersion, installedVersion: checked.installedVersion,
    next: "h2a_central_handover({ mode: \"status\", handoverId }) until state is CONVERGED, ROLLED_BACK or DEFERRED_BUSY" };
}

