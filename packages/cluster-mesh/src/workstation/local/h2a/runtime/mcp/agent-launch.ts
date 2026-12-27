import { canonicalWorkPath, isSystemTempPath, NO_HOST_TEMP_POLICY, pathWithin, scopedLaunchEnv, scopedTempPathInBase, workspaceRoot } from "../scoped-temp.mjs";
import { digest as argumentsDigest } from "../handover/wire.js";
import {
  MutationLockUnavailableError,
  mutationLockAsync,
  withWriterMutation,
  withWriterMutationAsync,
  writerDirectory
} from "../handover/mutation.js";
import { LockTimeoutError, withLocksAsync } from "../local-files/locks.js";
import { currentIdentity, observeProcess } from "../handover/admission.js";
import { interactiveTerminalReceipt, stoppedReceiptFacts } from "../handover/launch-receipt.js";
// PORT-EDGE: inject (P8)
import type { LaneScopeRequestPort as LaneScopeRequest } from "../../inject-ports.js";
// PORT-EDGE: inject (P8b)
import { getH2aEntrypointPath } from "../../inject-ports.js";
import { spawn, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isOsTemporaryPath, trustedDirectory } from "../path-safety.js";
import { WORKSPACE_OUTSIDE_STARTUP_CODE, workspaceOutsideStartupMessage } from "./workspace-scope.js";
import { assertAgyClaudeBuildAllowed, isAgyClaudeModel, normalizeAgyEffort, resolveAgyModel, resolveLaunchModelAlias } from "../agy-claude.js";
import { issueCallerWorkspaceAttestation, MCP_AGY_LAUNCH_BUDGET_MS } from "../onboarding-core.js";
import { VIBE_GATE_TIMEOUT_CODE } from "../vibe-gate.js";

const PRECREATE_ONBOARDING_CODES = new Set([
  "cli-workspace-not-trusted",
  "agy-workspace-untrusted",
  "cli-first-run-wizard",
  "cli-hooks-review-required",
  "cli-trust-config-unreadable",
  "cli-trust-audit-mismatch",
  "cli-trust-unsupported-cwd",
  "cli-trust-refused",
  "cli-trust-expired", "cli-trust-stale", "cli-trust-revoked", "trust-policy-disabled",
  "trust-profile-denied", "trust-conductor-denied", "trust-path-denied",
  "agy-auth-required",
  "cli-auth-required",
  "cli-permission-prompt-required",
  "cli-update-modal-blocking",
  "cli-start-lock-unavailable",
  "cli-start-lock-timeout",
  "cli-start-lock-invalid-config",
  "cli-memory-scope-unavailable",
  "cli-memory-slice-missing",
  "cli-memory-slice-insufficient",
  "cli-memory-slice-unbounded",
  "cli-memory-slice-unreadable",
]);

const HOST_MODAL_CODES = new Set([
  "agy-auth-required",
  "cli-auth-required",
  "cli-workspace-not-trusted",
  "cli-first-run-wizard",
  "cli-hooks-review-required",
  "cli-permission-prompt-required",
  "cli-update-modal-blocking",
]);

export const H2A_RUN_PROFILES = ["claude", "codex", "agy", "muse", "vibe"] as const;
export type H2aRunProfile = (typeof H2A_RUN_PROFILES)[number];
export const H2A_RUN_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type H2aRunEffort = (typeof H2A_RUN_EFFORTS)[number] | "max";
export const H2A_RUN_GATEWAYS = ["auto", "required", "off"] as const;
export type H2aRunGateway = (typeof H2A_RUN_GATEWAYS)[number];
export const H2A_RUN_API_VERSION = "h2a.run/v1";
/** A headless Vibe build needs an hour of real work, not a smoke-test budget. */
export const H2A_RUN_DEFAULT_MAX_DURATION_MS = 60 * 60_000;
/** Hard ceiling: the runtime refuses anything longer. */
export const H2A_RUN_MAX_DURATION_MS = 180 * 60_000;
/** Idle watchdog default and common ceiling, shared with the runtime validator. */
export const H2A_RUN_DEFAULT_IDLE_MS = 120_000;
export const H2A_RUN_MAX_IDLE_MS = 899_999;

export type H2aRunRequest = {
  /** Private participant seam, never accepted from MCP arguments. */
  launchAuthority?: { token: string; launchId: string; onSpawn(identity: unknown, launcherOnly?: boolean): void };
  /** Per-request abort signal forwarded to bookkeeping locks; never from arguments. */
  signal?: AbortSignal;
  profile: H2aRunProfile;
  name: string;
  workspace: string;
  prompt: string;
  background: true;
  gateway: H2aRunGateway;
  headless: boolean;
  h2aSidecar: boolean;
  idleTimeoutMs?: number;
  /** Headless Vibe total budget; independent of the idle stall watchdog. */
  maxDurationMs?: number;
  /** Headless Vibe completion marker required on the final line (default "DONE"). */
  completionMarker?: string;
  /** Headless Vibe bounded resume attempts when exit 0 lacks marker (default 4, max 10). */
  maxResumes?: number;
  /** Claude-under-gateway only: opt into bare mode; omitted keeps native tools. */
  bare?: boolean;
  agent?: string;
  model?: string;
  effort?: H2aRunEffort;
  role?: "review" | "challenge" | "build";
  allowClaudeBuild?: boolean;
  outputFile?: string;
  /** Server-attested launch provenance; never supplied by the MCP caller. */
  delegation?: H2aRunDelegation;
  /** Server-attested caller workspace; never supplied by the MCP caller. */
  callerWorkspace?: string;
};

export type H2aRunDelegation = {
  origin: "mcp:h2a_run";
  delegatorInstance: string;
  delegatorTmuxSession: string;
};

export type H2aRunExecutor = (request: H2aRunRequest) => unknown;

const ALLOWED_KEYS = new Set([
  "profile",
  "name",
  "workspace",
  "prompt",
  "background",
  "gateway",
  "headless",
  "h2aSidecar",
  "idleTimeoutMs",
  "maxDurationMs",
  "completionMarker",
  "maxResumes",
  "bare",
  "agent",
  "model",
  "effort",
  "role", "allowClaudeBuild", "outputFile",
]);
const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MAX_PROMPT_BYTES = 65_536;
const STRUCTURED_LAUNCH_PHASE_PREFIX = "[h2a] h2a.run.phase/v1 ";

function retrySafeAfterTimeout(stderr: string, launchId: string): boolean {
  let preCreation = false;
  let creationAttempted = false;
  for (const line of stderr.split("\n")) {
    if (!line.startsWith(STRUCTURED_LAUNCH_PHASE_PREFIX)) continue;
    try {
      const phase = JSON.parse(
        line.slice(STRUCTURED_LAUNCH_PHASE_PREFIX.length),
      ) as { launchId?: unknown; phase?: unknown };
      if (phase.launchId !== launchId) continue;
      if (phase.phase === "pre-creation") preCreation = true;
      if (phase.phase === "creation-attempted") creationAttempted = true;
    } catch {
      // Malformed or non-runtime stderr is never evidence that retry is safe.
    }
  }
  return preCreation && !creationAttempted;
}

function isPreCreateNativeFailure(
  failure: Record<string, unknown>,
  launchId: string,
  stderr: string,
): boolean {
  const host = failure.host as Record<string, unknown> | undefined;
  const recovery = failure.recovery as Record<string, unknown> | undefined;
  const prompt = failure.prompt as Record<string, unknown> | undefined;
  const capability = failure.code === "native-host-capability-mismatch" && failure.phase === "host-selection" &&
    Array.isArray(failure.missingCapabilities) && failure.missingCapabilities.length === 1 &&
    failure.missingCapabilities[0] === "launchFence" &&
    typeof host?.socketPath === "string" && isAbsolute(host.socketPath) &&
    typeof host.generation === "string" && host.generation.length > 0 &&
    typeof host.hostPid === "number" && Number.isSafeInteger(host.hostPid) && host.hostPid > 0 &&
    recovery?.action === "select-compatible-generation" && recovery.automaticRetry === false;
  const collision = failure.code === "native-name-collision" && failure.phase === "admission" &&
    typeof failure.id === "string" && failure.id.length > 0 &&
    typeof failure.socketPath === "string" && isAbsolute(failure.socketPath);
  const unknownInventory = failure.code === "native-inventory-unknown" && failure.phase === "admission" &&
    Array.isArray(failure.hosts) && failure.hosts.length > 0 &&
    failure.hosts.every(value => value && typeof value.socketPath === "string" && isAbsolute(value.socketPath)) &&
    failure.hosts.some(value => typeof value.reason === "string" && value.reason.length > 0);
  const preCreateOnboarding =
    (failure.phase === "onboarding" || failure.phase === "start-queue" || failure.phase === "memory-slice") &&
    typeof failure.code === "string" &&
    PRECREATE_ONBOARDING_CODES.has(failure.code);
  if (!(failure.kind === "h2a.run.failure" && failure.version === 1 &&
    failure.state === "not-started" && (capability || collision || unknownInventory || preCreateOnboarding) &&
    failure.launchId === launchId &&
    failure.creationAttempted === false && failure.retrySafe === true &&
    prompt?.delivered !== true)) return false;
  // A refusal before sidecar creation cannot certify the whole launch if its
  // agent was already created. Never let a component's envelope erase that.
  for (const line of stderr.split("\n")) {
    if (!line.startsWith(STRUCTURED_LAUNCH_PHASE_PREFIX)) continue;
    try {
      const phase = JSON.parse(line.slice(STRUCTURED_LAUNCH_PHASE_PREFIX.length));
      if (phase.launchId === launchId && phase.phase === "creation-attempted") return false;
    } catch { return false; }
  }
  return true;
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function requiredString(
  args: Record<string, unknown>,
  field: string,
): string {
  const value = args[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`h2a_run: '${field}' must be a non-empty string`);
  }
  return value;
}

export function validateH2aRunRequest(
  args: Record<string, unknown> | undefined,
  workspaceRoot: string,
): H2aRunRequest {
  if (!args) throw new Error("h2a_run: missing arguments");
  const unknown = Object.keys(args).filter((key) => !ALLOWED_KEYS.has(key));
  // Muse accepts no passthrough launch arguments or isolation policy.
  const museIsolationField = /^(?:args|argv|extraargs|(?:disable|no)?(?:sandbox|(?:outer)?isolation)|sandboxnetwork|disableapproval|yolo)$/i;
  if (args.profile === "muse" && unknown.some(key => museIsolationField.test(key.replace(/[-_]/g, "")))) {
    throw Object.assign(new Error("h2a_run: Muse isolation settings are owned by the h2a supervisor"), {
      code: "muse-sandbox-violation",
    });
  }
  if (unknown.length > 0) {
    throw new Error(`h2a_run: unknown field(s): ${unknown.join(", ")}`);
  }

  const profile = requiredString(args, "profile");
  if (!(H2A_RUN_PROFILES as readonly string[]).includes(profile)) {
    throw new Error("h2a_run: 'profile' must be claude|codex|agy|muse|vibe");
  }
  const name = requiredString(args, "name");
  if (!SAFE_NAME.test(name)) {
    throw new Error(
      "h2a_run: 'name' must be 1-64 letters, digits, '_' or '-'",
    );
  }
  const prompt = requiredString(args, "prompt");
  if (prompt.trim().length === 0 || prompt.includes("\0")) {
    throw new Error("h2a_run: 'prompt' must contain non-NUL text");
  }
  if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
    throw new Error(`h2a_run: 'prompt' exceeds ${MAX_PROMPT_BYTES} UTF-8 bytes`);
  }
  // The MCP surface only launches detached: omitting the flag means true, any other value is refused.
  if (args.background !== undefined && args.background !== true) {
    throw new Error("h2a_run: 'background' must be true on the MCP surface");
  }

  const rawWorkspace = requiredString(args, "workspace");
  if (!isAbsolute(rawWorkspace)) {
    throw new Error("h2a_run: 'workspace' must be absolute");
  }
  if (isSystemTempPath(rawWorkspace)) {
    throw new Error(`h2a_run: durable agent workspaces may not be under the OS temporary directory (/tmp is refused). ${NO_HOST_TEMP_POLICY}`);
  }
  let workspace: string;
  let root: string;
  try {
    workspace = realpathSync(rawWorkspace);
    root = realpathSync(workspaceRoot);
  } catch {
    throw new Error("h2a_run: workspace and MCP workspace root must exist");
  }
  if (!statSync(workspace).isDirectory()) {
    throw new Error("h2a_run: 'workspace' must be a directory");
  }
  if (!isWithin(root, workspace)) {
    throw Object.assign(
      new Error(workspaceOutsideStartupMessage("h2a_run: workspace", workspace, root)),
      { code: WORKSPACE_OUTSIDE_STARTUP_CODE },
    );
  }
  if (isOsTemporaryPath(workspace)) {
    throw new Error(`h2a_run: durable agent workspaces may not be under the OS temporary directory. ${NO_HOST_TEMP_POLICY}`);
  }

  const gateway = args.gateway ?? "auto";
  if (
    typeof gateway !== "string" ||
    !(H2A_RUN_GATEWAYS as readonly string[]).includes(gateway)
  ) {
    throw new Error("h2a_run: 'gateway' must be auto|required|off");
  }
  if (profile === "codex" && gateway === "required") {
    throw new Error(
      "h2a_run: gateway 'required' is unsupported for codex (llm-mesh is Anthropic-compatible)",
    );
  }
  if (profile === "agy" && gateway === "required") {
    throw new Error(
      "h2a_run: gateway 'required' is unsupported for agy (AGY uses its direct provider)",
    );
  }
  if (profile === "muse" && gateway === "required") {
    throw new Error(
      "h2a_run: gateway 'required' is unsupported for muse (muse talks to the Meta provider, not the Anthropic-compatible llm-mesh)",
    );
  }
  if (profile === "vibe" && gateway === "required") {
    // Vibe talks to the Mistral provider directly with its own plan-billed
    // credential (the mistral-vibe account transport mirrors it in the mesh),
    // not to the Anthropic-compatible llm-mesh gateway.
    throw new Error(
      "h2a_run: gateway 'required' is unsupported for vibe (vibe talks to the Mistral provider directly, not the Anthropic-compatible llm-mesh)",
    );
  }
  // Vibe only turns headless for an explicit build role. Without a role the
  // caller asked for a plain detached session and keeps the interactive
  // default: the implicit switch made a re-attachable CLI resume impossible.
  const headless = args.headless ?? (profile === "vibe" && args.role === "build");
  if (typeof headless !== "boolean") {
    throw new Error("h2a_run: 'headless' must be boolean");
  }
  if (profile === "vibe" && headless && args.role !== undefined && args.role !== "build" && args.role !== "review") {
    throw new Error("h2a_run: headless Vibe is reserved for delegated builds and reviews");
  }
  const h2aSidecar = args.h2aSidecar ?? !headless;
  if (typeof h2aSidecar !== "boolean") {
    throw new Error("h2a_run: 'h2aSidecar' must be boolean");
  }
  if (headless && h2aSidecar) {
    throw new Error("h2a_run: headless sessions cannot keep an h2a sidecar");
  }
  const idleTimeoutMs = args.idleTimeoutMs;
  if (idleTimeoutMs !== undefined && (profile !== "vibe" || !headless || typeof idleTimeoutMs !== "number" ||
      !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1_000 || idleTimeoutMs > H2A_RUN_MAX_IDLE_MS)) {
    throw new Error(`h2a_run: 'idleTimeoutMs' requires headless Vibe and an integer between 1000 and ${H2A_RUN_MAX_IDLE_MS}`);
  }
  const maxDurationMs = args.maxDurationMs;
  if (maxDurationMs !== undefined && (profile !== "vibe" || !headless || typeof maxDurationMs !== "number" ||
      !Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1)) {
    throw new Error("h2a_run: 'maxDurationMs' requires headless Vibe and a positive integer number of milliseconds");
  }
  if (typeof maxDurationMs === "number" && maxDurationMs > H2A_RUN_MAX_DURATION_MS) {
    throw new Error(`h2a_run: 'maxDurationMs' ${maxDurationMs} exceeds the ${H2A_RUN_MAX_DURATION_MS} ms (180 minute) ceiling`);
  }
  const completionMarker = args.completionMarker;
  if (completionMarker !== undefined && (profile !== "vibe" || !headless || typeof completionMarker !== "string" ||
      completionMarker.length === 0 || completionMarker.length > 128 || /[\0\r\n]/.test(completionMarker) ||
      completionMarker.trim() !== completionMarker)) {
    throw new Error("h2a_run: 'completionMarker' requires headless Vibe and a trimmed non-empty string (<= 128 chars, no newlines)");
  }
  const maxResumes = args.maxResumes;
  if (maxResumes !== undefined && (profile !== "vibe" || !headless || typeof maxResumes !== "number" ||
      !Number.isSafeInteger(maxResumes) || maxResumes < 0 || maxResumes > 10)) {
    throw new Error("h2a_run: 'maxResumes' requires headless Vibe and an integer between 0 and 10");
  }
  const bare = args.bare;
  if (bare !== undefined && typeof bare !== "boolean") {
    throw new Error("h2a_run: 'bare' must be boolean");
  }

  const rawModel = args.model;
  if (rawModel !== undefined && (typeof rawModel !== "string" || !SAFE_MODEL.test(rawModel))) {
    throw new Error("h2a_run: invalid 'model' token");
  }
  let model = rawModel as string | undefined;
  const agent = args.agent;
  if (agent !== undefined && (typeof agent !== "string" || !SAFE_MODEL.test(agent))) {
    throw new Error("h2a_run: invalid 'agent' token");
  }
  if (agent !== undefined && profile !== "agy") {
    throw new Error("h2a_run: 'agent' is supported only for profile agy");
  }
  let effort = args.effort;
  if (profile === "agy") {
    if (effort !== undefined && typeof effort !== "string") throw new Error("h2a_run: invalid AGY effort");
    const rawEffort = effort as string | undefined;
    effort = normalizeAgyEffort(rawEffort, model);
    model = resolveAgyModel(model, rawEffort ?? (effort as string | undefined));
  } else if (profile !== "vibe" || !headless) {
    model = resolveLaunchModelAlias(model);
  }
  if (
    effort !== undefined &&
    (typeof effort !== "string" ||
      (!(H2A_RUN_EFFORTS as readonly string[]).includes(effort) &&
        !(effort === "max" && (profile === "claude" || profile === "codex" || profile === "muse"))))
  ) {
    throw new Error("h2a_run: 'effort' must be low|medium|high|xhigh (Claude, Codex and Muse also accept max)");
  }
  const { role, allowClaudeBuild, outputFile } = args;
  if (allowClaudeBuild !== undefined && typeof allowClaudeBuild !== "boolean") throw new Error("h2a_run: 'allowClaudeBuild' must be boolean");
  if (role !== undefined && typeof role !== "string") throw new Error("h2a_run: invalid agy run role");
  assertAgyClaudeBuildAllowed({ profile, model: model as string | undefined, role: role as string | undefined, allowClaudeBuild: allowClaudeBuild as boolean | undefined });
  if (outputFile !== undefined && (typeof outputFile !== "string" || !isAbsolute(outputFile) || outputFile.includes("\0") || !headless || profile !== "agy" || !isAgyClaudeModel(model as string | undefined))) {
    throw new Error("h2a_run: outputFile must be an absolute path for an AGY Claude headless run");
  }

  return {
    profile: profile as H2aRunProfile,
    name,
    workspace,
    prompt,
    background: true,
    gateway: gateway as H2aRunGateway,
    headless,
    h2aSidecar,
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
    ...(completionMarker !== undefined ? { completionMarker } : {}),
    ...(maxResumes !== undefined ? { maxResumes } : {}),
    ...(bare !== undefined ? { bare } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort: effort as H2aRunEffort } : {}),
    ...(role !== undefined ? { role: role as H2aRunRequest["role"] } : {}),
    ...(allowClaudeBuild !== undefined ? { allowClaudeBuild: allowClaudeBuild as boolean } : {}),
    ...(outputFile !== undefined ? { outputFile: outputFile as string } : {}),
  };
}

/**
 * The caller omits `maxDurationMs` on most launches, so the request has to
 * carry the limit that will actually apply: the runtime default for a headless
 * build. Omitting it would leave a poll unable to report the real budget.
 */
function withEffectiveDuration(request: H2aRunRequest): H2aRunRequest {
  if (request.profile !== "vibe" || !request.headless || request.maxDurationMs !== undefined) return request;
  return { ...request, maxDurationMs: H2A_RUN_DEFAULT_MAX_DURATION_MS };
}

/**
 * The limits block of a headless Vibe run. The launcher publishes it on the
 * `launching` receipt already, so a poll answered while the runtime is still
 * starting reports the same budget as the started receipt and the final
 * result.json instead of an absent field.
 */
export function vibeRunLimits(request: H2aRunRequest): Record<string, number> | undefined {
  if (request.profile !== "vibe" || !request.headless) return undefined;
  const effective = withEffectiveDuration(request);
  return {
    maxDurationMs: effective.maxDurationMs!,
    effectiveMaxDurationMs: effective.maxDurationMs!,
    idleTimeoutMs: request.idleTimeoutMs ?? H2A_RUN_DEFAULT_IDLE_MS,
  };
}

export type H2aRunInvocation = {
  command: string;
  args: string[];
  cwd: string;
  input: string;
};

// PORT-EDGE: inject (P8b): default bin is the registered host entrypoint.
export function buildH2aRunInvocation(
  request: H2aRunRequest,
  bin = getH2aEntrypointPath(),
): H2aRunInvocation {
  return {
    command: process.execPath,
    args: [
      bin,
      "run",
      request.profile,
      request.workspace,
      "--no-attach",
      "--background",
      "--json",
      "--name",
      request.name,
      "--prompt-stdin",
      request.h2aSidecar ? "--h2a" : "--no-h2a",
      ...(request.gateway === "required"
        ? ["--gw"]
        : request.gateway === "off"
          ? ["--no-gw"]
          : []),
      ...(request.bare === true
        ? ["--bare"]
        : request.bare === false
          ? ["--no-bare"]
          : []),
      ...(request.agent ? ["--agent", request.agent] : []),
      ...(request.model ? ["--model", request.model] : []),
      ...(request.effort ? ["--effort", request.effort] : []),
      ...(request.headless ? ["--headless"] : request.profile === "vibe" ? ["--interactive"] : []),
      ...(request.role ? ["--role", request.role] : []),
      ...(request.allowClaudeBuild ? ["--allow-claude-build"] : []),
      ...(request.outputFile ? ["--output-file", request.outputFile] : []),
      ...(request.profile === "agy" ? ["--launch-budget-ms", String(MCP_AGY_LAUNCH_BUDGET_MS)] : []),
      ...(request.profile === "vibe" && request.headless && request.maxDurationMs !== undefined
        ? ["--max-duration-ms", String(request.maxDurationMs)] : []),
      ...(request.profile === "vibe" && request.headless && request.completionMarker !== undefined
        ? ["--completion-marker", request.completionMarker] : []),
      ...(request.profile === "vibe" && request.headless && request.maxResumes !== undefined
        ? ["--max-resumes", String(request.maxResumes)] : []),
    ],
    cwd: request.workspace,
    input: request.prompt,
  };
}

function contractResult(value: unknown, request: H2aRunRequest): unknown {
  if (!value || typeof value !== "object") {
    throw new Error("incompatible h2a runtime: launch output is not an object");
  }
  const result = value as Record<string, unknown>;
  if (result.kind === "h2a.run.completion" && request.profile === "agy" && request.headless &&
      result.version === 1 && result.state === "done" && result.exitCode === 0 &&
      result.modelSource === (request.model ? "launch-argument" : undefined) &&
      result.model === resolveAgyModel(request.model, request.effort) &&
      (result.effectiveModel === "unknown" || result.effectiveModel === result.model)) return result;
  if (result.kind === "h2a.run.completion" && request.profile === "muse" && request.headless &&
      result.version === 1 && result.state === "done" && result.exitCode === 0 &&
      result.modelSource === (request.model ? "launch-argument" : undefined) &&
      result.model === request.model &&
      (result.effectiveModel === "unknown" || result.effectiveModel === result.model)) return result;
  const session = result.session as Record<string, unknown> | undefined;
  const expectedMode = request.headless ? "headless" : "interactive";
  // Owner decision (2026-09): a launch is direct unless the gateway is asked for
  // EXPLICITLY. "auto" (the MCP default) now resolves to direct, exactly like
  // "off"; only "required" engages the local llm-mesh gateway. AGY and Muse are
  // always direct. The runtime is held to that posture, so every accepted mode has a
  // determined expected gateway (no undefined pass-through).
  const expectedGateway =
    request.profile === "agy" || request.profile === "muse" || request.profile === "vibe"
      ? "direct"
      : request.gateway === "required"
        ? "gateway"
        : "direct";
  const attach = result.attach as Record<string, unknown> | null | undefined;
  // The native-terminal host (feat/native-terminal-host) keys a session by its
  // name, not a tmux pane, so a native `h2a.run.result` legitimately omits
  // `session.pane`. The tmux pane-id shape (`%N`) is therefore required only for
  // the tmux host; a pre-native runtime emits no `host` field and is treated as
  // tmux. An unrecognized host value is rejected rather than assumed.
  const host = session?.host;
  const isNative = host === "native";
  const hostOk = host === undefined || host === "native" || host === "tmux";
  const paneOk = isNative
    ? session === undefined ||
      session.pane === undefined ||
      typeof session.pane === "string"
    : Boolean(session) &&
      typeof session!.pane === "string" &&
      /^%\d+$/.test(session!.pane as string);
  if (
    result.kind !== "h2a.run.result" ||
    result.version !== 1 ||
    result.ok !== true ||
    result.apiVersion !== H2A_RUN_API_VERSION ||
    typeof result.runtimeVersion !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(result.runtimeVersion) ||
    result.state !== "started" ||
    !session ||
    session.id !== request.name ||
    !hostOk ||
    typeof session.tmuxSession !== "string" ||
    session.tmuxSession.length === 0 ||
    !paneOk ||
    session.profile !== request.profile ||
    (request.profile === "agy" && isAgyClaudeModel(request.model) &&
      (session.model !== resolveAgyModel(request.model, request.effort) || session.modelSource !== "launch-argument" ||
        (session.effectiveModel !== "unknown" && session.effectiveModel !== session.model))) ||
    session.workspace !== request.workspace ||
    session.mode !== expectedMode ||
    session.background !== true ||
    (session.gateway !== "gateway" && session.gateway !== "direct") ||
    (expectedGateway !== undefined && session.gateway !== expectedGateway) ||
    session.h2aSidecar !== request.h2aSidecar ||
    !Number.isInteger(session.pid) ||
    (session.pid as number) <= 0 ||
    (request.headless
      ? attach !== null
      : !attach ||
        attach.command !== "h2a" ||
        !Array.isArray(attach.args) ||
        attach.args.length !== 2 ||
        attach.args[0] !== "attach" ||
        attach.args[1] !== request.name)
  ) {
    throw new Error("incompatible h2a runtime: invalid h2a.run.result contract");
  }
  return value;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isNonWorldWritableExecutable(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || (st.mode & 0o002) !== 0) return false;
    accessSync(filePath, constants.X_OK);
    const real = realpathSync(filePath);
    const realSt = statSync(real);
    return realSt.isFile() && (realSt.mode & 0o002) === 0;
  } catch {
    return false;
  }
}

function isSafeBinDir(dirPath: string): boolean {
  if (!dirPath || !isAbsolute(dirPath)) return false;
  try {
    const st = statSync(dirPath);
    if (!st.isDirectory() || (st.mode & 0o002) !== 0) return false;
    const real = realpathSync(dirPath);
    const realSt = statSync(real);
    return realSt.isDirectory() && (realSt.mode & 0o002) === 0;
  } catch {
    return false;
  }
}

function hasExecutableOnPath(pathValue: string | undefined, binaryName: string): boolean {
  if (!pathValue) return false;
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir || !isAbsolute(dir)) continue;
    if (isNonWorldWritableExecutable(join(dir, binaryName))) return true;
  }
  return false;
}

export function ensureH2aRunEnvPath(
  baseEnv: NodeJS.ProcessEnv,
  binPath: string,
  execPath = process.execPath,
): NodeJS.ProcessEnv {
  if (hasExecutableOnPath(baseEnv.PATH, "h2a")) return baseEnv;
  const candidates: string[] = [];
  if (binPath && binPath.trim().length > 0) {
    const resolvedBin = resolve(binPath);
    if (basename(resolvedBin) === "h2a") candidates.push(dirname(resolvedBin));
    try {
      const real = realpathSync(resolvedBin);
      const match =
        real.match(/^(.*)\/lib\/node_modules\/@sentropic\/h2a(?:\/|$)/) ??
        real.match(/^(.*)\/h2a-managed\/\d+\/images\/[0-9a-f]{64}(?:\/|$)/);
      if (match?.[1]) candidates.push(join(match[1], "bin"));
    } catch {
      /* ignore */
    }
  }
  if (execPath && isAbsolute(execPath)) candidates.push(dirname(execPath));
  const h2aBinDir = candidates.find(
    (dir) => isSafeBinDir(dir) && isNonWorldWritableExecutable(join(dir, "h2a")),
  );
  if (!h2aBinDir) return baseEnv;
  const parts = (baseEnv.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0);
  if (!parts.includes(h2aBinDir)) parts.push(h2aBinDir);
  let nextPath = parts.join(delimiter);
  if (!hasExecutableOnPath(nextPath, "node") && execPath && isAbsolute(execPath)) {
    const execDir = dirname(execPath);
    if (isExecutableFile(join(execDir, "node")) && !parts.includes(execDir)) {
      parts.push(execDir);
      nextPath = parts.join(delimiter);
    }
  }
  return { ...baseEnv, PATH: nextPath };
}

function stripCallerWorkspaceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { H2A_RUN_CALLER_WORKSPACE: _ws, H2A_RUN_CALLER_WORKSPACE_TOKEN: _tok, ...rest } = env;
  return rest;
}

function prepareMuseScratchpad(path: string, onCreated?: (path: string) => void): void {
  try {
    try {
      mkdirSync(path, { mode: 0o700 });
      onCreated?.(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = lstatSync(path);
    if (info.isDirectory() && (info.mode & 0o777) === 0o700 && info.uid === process.geteuid?.()) {
      accessSync(path, constants.W_OK | constants.X_OK);
      return;
    }
  } catch { /* Report the scratchpad contract below. */ }
  throw new Error(`h2a_run: Muse scratchpad must be a writable directory owned by the daemon user with mode 0700 (${path})`);
}

function agentLaunchEnv(env: NodeJS.ProcessEnv, cwd: string, request: H2aRunRequest, onScopeCreated?: (path: string) => void) {
  if (request.profile !== "muse") return scopedLaunchEnv(env, cwd, request.name);

  // The runtime scopes temp again when it spawns Muse. Pass the external base
  // through the scratchpad contract so both stages use it, including outer isolation.
  const repo = workspaceRoot(cwd);
  const osTemp = tmpdir();
  const resolvedOsTemp = canonicalWorkPath(osTemp);
  const inSystemTemp = (path: string) => isSystemTempPath(path) || pathWithin(osTemp, path) || pathWithin(resolvedOsTemp, path);
  const outsideSystemTemp = (path: string | undefined) => {
    if (!path || !isAbsolute(path) || inSystemTemp(path)) return;
    const canonical = canonicalWorkPath(path);
    if (!inSystemTemp(canonical)) return canonical;
  };
  const home = outsideSystemTemp(env.HOME);
  if (home && pathWithin(repo, home)) {
    throw new Error(`h2a_run: Muse HOME must be outside the workspace (${repo})`);
  }

  const configured = outsideSystemTemp(env.H2A_SESSION_SCRATCHPAD);
  const scratchpad = configured && !pathWithin(repo, configured) ? configured
    : canonicalWorkPath(join(home ?? dirname(repo), ".h2a-muse-scratch", createHash("sha256").update(repo).digest("hex")));
  if (inSystemTemp(scratchpad) || pathWithin(repo, scratchpad)) {
    throw new Error(`h2a_run: Muse scratchpad must be outside the workspace (${repo})`);
  }
  let ancestor = scratchpad;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  if (trustedDirectory(ancestor) !== ancestor) {
    throw new Error(`h2a_run: Muse scratchpad has an untrusted directory (${ancestor})`);
  }
  if (ancestor !== scratchpad) mkdirSync(dirname(scratchpad), { recursive: true, mode: 0o700 });
  prepareMuseScratchpad(scratchpad);
  prepareMuseScratchpad(join(scratchpad, ".h2a-tmp"));
  const scoped = scopedTempPathInBase(scratchpad, request.name);
  prepareMuseScratchpad(scoped, onScopeCreated);
  return scopedLaunchEnv({ ...env, HOME: home, H2A_SESSION_SCRATCHPAD: scratchpad }, cwd, request.name, scoped);
}

export function executeH2aRunWithSpawn(
  request: H2aRunRequest,
  spawn: (command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) =>
    Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr" | "error">,
  /** The async executor already reported this spawn; no second identity. */
  alreadySpawned = false,
): unknown {
  const invocation = buildH2aRunInvocation(request);
  const launchToken = request.launchAuthority?.token ?? randomUUID();
  const baseEnv = stripCallerWorkspaceEnv(process.env);
  const attestation = !alreadySpawned && request.profile === "agy" && request.callerWorkspace
    ? issueCallerWorkspaceAttestation({ launchToken, launchId: request.name, profile: request.profile, workspace: request.workspace, callerWorkspace: request.callerWorkspace, env: baseEnv })
    : undefined;
  const spawnEnv = alreadySpawned ? {} : ensureH2aRunEnvPath({
    ...baseEnv,
    H2A_LANE_CONDUCTOR: request.delegation?.delegatorInstance,
    ...(attestation ? { H2A_RUN_CALLER_WORKSPACE_TOKEN: attestation.token } : {}),
  }, invocation.args[0] ?? "");
  let result: Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr" | "error">;
  try {
    result = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      input: invocation.input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...spawnEnv, ...(!alreadySpawned ? agentLaunchEnv(spawnEnv, invocation.cwd, request) : {}), H2A_RUN_LAUNCH_TOKEN: launchToken },
      // Readiness + paste + activity + native RPCs + cleanup (agy includes start serialization queue).
      timeout: request.profile === "codex" || request.profile === "muse" ? 270_000 : request.profile === "agy" ? MCP_AGY_LAUNCH_BUDGET_MS : 180_000,
      maxBuffer: 1_048_576,
    });
  } finally {
    attestation?.cleanup();
  }
  if (result.error) {
    const timedOut = (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    if (timedOut) {
      if (!retrySafeAfterTimeout(result.stderr ?? "", request.name)) {
        // The independent runtime guard sees EOF when spawnSync kills the
        // launcher. Wait for its fenced cleanup receipt, without re-launching
        // or ever retyping the brief.
        const deadline = Date.now() + 30_000;
        const path = join(request.workspace, ".h2a", "runs", request.name, "launch.json");
        for (;;) {
          try {
            const receipt = JSON.parse(readFileSync(path, "utf8")) as { state?: string; token?: string };
            if (receipt.token !== launchToken) break;
            if (receipt.state === "stopped") {
              return { error: "h2a_run: runtime timed out; the owned launch was stopped",
                state: "stopped", launchId: request.name, retrySafe: false };
            }
            if (receipt.state !== "launching") break;
          } catch { break; }
          if (Date.now() >= deadline) break;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
      }
      return {
        error: "h2a_run: launch status unknown after runtime timeout",
        state: "unknown",
        launchId: request.name,
        retrySafe: retrySafeAfterTimeout(result.stderr ?? "", request.name),
      };
    }
    throw result.error;
  }
  if (result.status !== 0) {
    try {
      const failure = JSON.parse(result.stdout ?? "") as Record<string, unknown>;
      if (isPreCreateNativeFailure(failure, request.name, result.stderr ?? "")) return failure;
      const prompt = failure.prompt as Record<string, unknown> | undefined;
      if (failure.kind === "h2a.run.failure" && failure.version === 1 &&
          failure.launchId === request.name && failure.retrySafe === false &&
          typeof failure.error === "string" && typeof failure.stopped === "boolean") {
        const rollbackState = failure.stopped ? "stopped" : "unknown";
        if (failure.state === rollbackState &&
            ((!request.headless && request.h2aSidecar && prompt?.delivered === false &&
              (failure.code === "launch-sidecar-unready" || failure.code === "launch-agent-exited")) ||
             ((failure.code === "launch-receipt-failed" || failure.code === "launch-pid-unverified") &&
               typeof prompt?.delivered === "boolean"))) return failure;
        const exit = failure.exit as Record<string, unknown> | undefined;
        if (!request.headless && failure.state === "exited" && prompt?.delivered === false &&
            typeof exit?.captured === "boolean" && typeof exit.output === "string") return failure;
      }
      if (request.profile === "agy" && failure.kind === "h2a.run.failure" && failure.version === 1 &&
          failure.code === "agy-auth-required" && failure.launchId === request.name && failure.retrySafe === false &&
          (request.headless ? failure.state === "failed" : failure.state === "host-modal" &&
            typeof failure.stopped === "boolean" && (failure.prompt as { delivered?: unknown })?.delivered === false)) return failure;
      if (failure.kind === "h2a.run.failure" && failure.version === 1 &&
          failure.state === "host-modal" && typeof failure.code === "string" &&
          HOST_MODAL_CODES.has(failure.code) && failure.launchId === request.name &&
          failure.retrySafe === false && typeof failure.stopped === "boolean" &&
          (failure.prompt as { delivered?: unknown })?.delivered === false) return failure;
      if (failure.kind === "h2a.run.failure" && request.profile === "agy" &&
          failure.retrySafe === false && typeof failure.code === "string" &&
          ["agy-effort-unsupported", "agy-claude-build-requires-opt-in", "agy-claude-quota-exhausted", "agy-output-missing", "agy-model-mismatch", "agy-process-failed"].includes(failure.code)) return failure;
      if (failure.kind === "h2a.run.failure" && request.profile === "muse" &&
          failure.retrySafe === false && typeof failure.code === "string" &&
          ["muse-process-failed", "muse-prompt-missing", "muse-model-mismatch", "muse-sandbox-violation", "muse-outer-isolation-failed"].includes(failure.code)) return failure;
      // The Vibe fleet gate refused this lane (wait timeout): surface the typed
      // refusal, which must not be retried.
      if (failure.kind === "h2a.run.failure" && request.profile === "vibe" &&
          failure.retrySafe === false && failure.code === VIBE_GATE_TIMEOUT_CODE) return failure;
      if (failure.kind === "h2a.run.failure" && failure.version === 1 &&
          failure.state === "provider-blocked" && failure.launchId === request.name &&
          typeof failure.error === "string" && typeof failure.stopped === "boolean" &&
          failure.retrySafe === false && prompt?.delivered === true) return failure;
    } catch { /* A non-JSON failure still surfaces the runtime diagnostic. */ }
    const detail = (result.stderr ?? "").trim().slice(-2_000);
    throw new Error(
      `h2a_run: h2a run failed (exit ${result.status ?? "?"})${detail ? `: ${detail}` : ""}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse((result.stdout ?? "").trim());
  } catch {
    throw new Error("incompatible h2a runtime: h2a run did not return JSON");
  }
  const contracted = contractResult(parsed, request) as Record<string, unknown>;
  // Report the proven lane so post-spawn bookkeeping never hides it; best
  // effort, mirroring the async executor (a lost identity stays unresolved).
  if (!alreadySpawned && request.launchAuthority) {
    const session = contracted.session as { pid?: unknown } | undefined;
    if (session && typeof session.pid === "number" && session.pid > 0) {
      try {
        const startTime = observeProcess(session.pid).startTime;
        if (Number.isSafeInteger(startTime))
          request.launchAuthority.onSpawn({ ...currentIdentity(), pid: session.pid, startTime });
      } catch { /* A lost identity stays conservatively unresolved in the memo. */ }
    }
  }
  return contracted;
}

const launchBudgetMs = (request: H2aRunRequest): number => request.profile === "codex" || request.profile === "muse" ? 270_000 : request.profile === "agy" ? MCP_AGY_LAUNCH_BUDGET_MS : 180_000;
const durableLaunchReceipt = (workspace: string, name: string, token?: string) => {
  try { const receipt = JSON.parse(readFileSync(join(workspace, ".h2a", "runs", name, "launch.json"), "utf8")); if (!token || receipt.token === token) return receipt; } catch { /* Absent or foreign receipt. */ } };

/** Lazy: the published @sentropic/h2a artifact must not resolve the runtime package at startup. */
async function placeLaneInOwnScope(lane: LaneScopeRequest, preSpawnFailure: () => void) {
  let beforeSpawn = true;
  // PORT-EDGE: inject (P8)
  const placement = await import("../../inject-ports.js")
    .then(({ loadLaneScopeAdapter }) => loadLaneScopeAdapter())
    .then(async adapter => {
      beforeSpawn = false;
      const result = await adapter.launchLaneInScope(lane);
      beforeSpawn = !result.ok; // A refused placement leaves the runtime gate closed.
      return result;
    })
    .catch(error => ({ ok: false as const, reason: `lane scope adapter unavailable: ${error instanceof Error ? error.message : String(error)}` }));
  if (!placement.ok) {
    if (beforeSpawn) preSpawnFailure();
    throw Object.assign(new Error(`h2a_run: lane isolation unavailable (${placement.reason})`), {
      code: "lane-isolation-unavailable",
    });
  }
  return placement.child;
}

export async function executeH2aRunWithAsyncSpawn(
  request: H2aRunRequest,
  spawnRuntime: typeof spawn = spawn,
  runtimeBudgetMs = launchBudgetMs(request),
  environment: NodeJS.ProcessEnv = process.env,
  inheritPath = false,
): Promise<Record<string, unknown>> {
  const invocation = buildH2aRunInvocation(request);
  const launchToken = request.launchAuthority?.token ?? randomUUID();
  const baseEnv = stripCallerWorkspaceEnv(environment);
  const attestation = request.profile === "agy" && request.callerWorkspace
    ? issueCallerWorkspaceAttestation({ launchToken, launchId: request.name, profile: request.profile, workspace: request.workspace, callerWorkspace: request.callerWorkspace, env: baseEnv })
    : undefined;
  const launchEnv = {
    ...baseEnv,
    H2A_LANE_CONDUCTOR: request.delegation?.delegatorInstance,
    ...(attestation ? { H2A_RUN_CALLER_WORKSPACE_TOKEN: attestation.token } : {}),
  };
  const spawnEnv = inheritPath ? launchEnv : ensureH2aRunEnvPath(launchEnv, invocation.args[0] ?? "");
  let result: { status: number | null; signal?: NodeJS.Signals; stdout: string; stderr: string; timedOut: boolean };
  let createdScope: string | undefined;
  let spawning = false;
  const removeUnusedScope = () => {
    if (createdScope) {
      try { rmSync(createdScope, { recursive: true, force: true }); } catch { /* Preserve the launch error. */ }
    }
  };
  try {
    const laneEnv: NodeJS.ProcessEnv = { ...spawnEnv, ...agentLaunchEnv(spawnEnv, invocation.cwd, request, path => { createdScope = path; }), H2A_RUN_LAUNCH_TOKEN: launchToken };
    spawning = true;
    const child = spawnRuntime === spawn
      ? await placeLaneInOwnScope({ runId: request.name, incarnation: launchToken, command: invocation.command,
          args: invocation.args, cwd: invocation.cwd, env: laneEnv }, removeUnusedScope)
      : spawnRuntime(invocation.command, invocation.args, {
          cwd: invocation.cwd, shell: false, stdio: ["pipe", "pipe", "pipe"], env: laneEnv,
        });
    result = await new Promise<{ status: number | null; signal?: NodeJS.Signals; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
      let stdout = "", stderr = "", timedOut = false, overflow = false;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      let closeDeadline: ReturnType<typeof setTimeout> | undefined;
      const terminate = () => {
        child.kill("SIGTERM");
        escalation ??= setTimeout(() => child.kill("SIGKILL"), 5_000);
      };
      const timer = setTimeout(() => { timedOut = true;
        if (!request.headless) closeDeadline = setTimeout(() => { child.stdout!.destroy(); child.stderr!.destroy(); child.stdin!.destroy(); resolve({ status: null, stdout, stderr, timedOut: true }); }, 6_000);
        terminate(); }, runtimeBudgetMs);
      const collect = (stream: "stdout" | "stderr", chunk: string) => {
        if (stream === "stdout") stdout += chunk; else stderr += chunk;
        if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 1_048_576) {
          overflow = true;
          terminate();
          stdout = stdout.slice(-524_288); stderr = stderr.slice(-524_288);
        }
      };
      child.stdout!.setEncoding("utf8").on("data", (data: string) => collect("stdout", data));
      child.stderr!.setEncoding("utf8").on("data", (data: string) => collect("stderr", data));
      child.stdin!.on("error", () => {}); // A refused runtime may close stdin first.
      child.on("error", error => {
        if (spawnRuntime !== spawn && child.pid === undefined) removeUnusedScope();
        clearTimeout(timer); clearTimeout(escalation); clearTimeout(closeDeadline); reject(error);
      });
      child.on("close", (status, signal) => {
        clearTimeout(timer);
        clearTimeout(escalation);
        clearTimeout(closeDeadline);
        if (overflow) reject(new Error("h2a_run: runtime output exceeded its buffer budget"));
        else resolve({ status, signal: signal ?? undefined, stdout, stderr, timedOut: timedOut || (request.headless && status === null) });
      });
      child.stdin!.end(invocation.input);
      if (request.launchAuthority && child.pid) {
        try {
          const startTime = observeProcess(child.pid).startTime;
          if (Number.isSafeInteger(startTime)) request.launchAuthority.onSpawn({ ...currentIdentity(), pid: child.pid, startTime }, true);
        } catch { /* A lost identity stays conservatively unresolved in the memo. */ }
      }
    });
  } catch (error) {
    if (!spawning) removeUnusedScope();
    throw error;
  } finally {
    attestation?.cleanup();
  }
  const path = join(request.workspace, ".h2a", "runs", request.name, "launch.json");
  const readReceipt = () => durableLaunchReceipt(request.workspace, request.name, launchToken);
  const recoveredStart = () => ({ ok: true, state: "started", launchId: request.name, workspace: request.workspace, retrySafe: false, bookkeepingWarning: { code: "launch_response_lost" } });
  const interactiveFailure = async (error: string, outcome?: Record<string, unknown>) => {
    const deadline = Date.now() + 30_000;
    let receipt = readReceipt();
    while (receipt?.state === "launching" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 100)); receipt = readReceipt(); }
    if (receipt?.state === "started") return recoveredStart();
    return interactiveTerminalReceipt({ state: receipt?.state === "stopped" ? "stopped" : "failed", error, outcome, launchId: request.name,
      receiptReason: receipt?.reason, nativeExits: receipt?.nativeExits, fallbackCode: result.timedOut ? "runtime-timeout" : "runtime-exit",
      launcherExit: { ...(result.signal ? { signal: result.signal } : result.status !== null ? { exitCode: result.status } : {}) } });
  };
  if (!result.timedOut) {
    // Share contract validation with the synchronous compatibility/test seam.
    try {
      const outcome = executeH2aRunWithSpawn(request, () => result, true) as Record<string, unknown>;
      return !request.headless && typeof outcome.error === "string" && ["stopped", "cleanup-failed"].includes(readReceipt()?.state ?? "")
        ? interactiveFailure(outcome.error, outcome) : outcome;
    } catch (error) {
      // A started receipt can still prove the lane; every other interactive failure takes the common receipt.
      if (readReceipt()?.state === "started") return recoveredStart();
      if (!request.headless) return interactiveFailure("h2a_run: interactive launch failed");
      throw error;
    }
  }
  const retrySafe = retrySafeAfterTimeout(result.stderr, request.name);
  if (!request.headless && !retrySafe) return interactiveFailure("h2a_run: runtime timed out during launch");
  if (!retrySafe) {
    const deadline = Date.now() + 30_000;
    do {
      try {
        const receipt = JSON.parse(readFileSync(path, "utf8"));
        if (receipt.token === launchToken && receipt.state === "stopped") {
          return { error: "h2a_run: runtime timed out; the owned launch was stopped",
            state: "stopped", launchId: request.name, retrySafe: false, reason: { process: "launcher", code: "runtime-timeout" } };
        }
        if (receipt.token === launchToken && receipt.state === "cleanup-failed") break;
      } catch { /* The guard may not yet have published its first receipt. */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
  }
  return { error: "h2a_run: launch status unknown after runtime timeout",
    state: "unknown", launchId: request.name, retrySafe };
}

export const executeH2aRun: H2aRunExecutor = executeH2aRunWithAsyncSpawn;

// Older Gemini supervisors wrote only the exit state and status. Accept the
// exact shell receipt after the existing file-generation check on a same-name poll.
// Muse headless completions already carry kind h2a.run.* and pass through here.
function agyRunCompletion(value: Record<string, unknown>, model?: string): Record<string, unknown> | undefined {
  if (value.kind === "h2a.run.failure" || value.kind === "h2a.run.completion") return value;
  const { exitCode } = value;
  if (isAgyClaudeModel(model) || Object.keys(value).length !== 2 ||
      typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255 ||
      value.state !== (exitCode === 0 ? "done" : "failed")) return undefined;
  if (exitCode === 0) return { ...value, kind: "h2a.run.completion", version: 1 };
  return { ...value, kind: "h2a.run.failure", version: 1,
    code: "agy-process-failed", error: `AGY exited with code ${exitCode}`, retrySafe: false };
}

function headlessRunCompletion(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (value.kind === "h2a.run.failure" || value.kind === "h2a.run.completion") return value;
  return undefined;
}

/**
 * A completion that threw (typically operation_fenced: the operation was fenced
 * while the launch ran) is reported, never propagated. The launch outcome stays
 * the one the launcher proved — its own failure cause included — so neither a
 * proven start nor a proven failure is rewritten by the bookkeeping error.
 */
function completionFailure(current: Record<string, unknown>, error: unknown, launchName: string): Record<string, unknown> {
  // Reading `error.code` runs an arbitrary getter: a throwing cause must still
  // produce a bounded diagnostic and never escape the launcher.
  let cause = "launch completion failed";
  try {
    const code = (error as { code?: unknown } | undefined)?.code;
    const text = typeof code === "string" ? code
      : error instanceof Error ? error.message : String(error);
    if (typeof text === "string" && text.length > 0) cause = text.slice(0, 200);
  } catch { /* An unreadable cause keeps the fixed diagnostic. */ }
  // The credential one-shot grant never reaches a diagnostic.
  const { credential: _credential, ...safe } = current;
  const launchError = typeof safe.error === "string" ? safe.error : undefined;
  const { ok: _ok, ...rest } = safe;
  if (current.state === "started") {
    const { error: _error, ...started } = rest;
    return { ...started, ok: true, launchId: current.launchId ?? launchName, retrySafe: false,
      launchCompleted: false, launchFenced: cause.includes("operation_fenced"), completionError: cause };
  }
  return { ...rest, launchCompleted: false, launchFenced: cause.includes("operation_fenced"),
    completionError: cause,
    ...(launchError !== undefined ? {} : { error: `h2a_run: launch completion failed: ${cause}` }) };
}

/**
 * A launch name is immutable within a server lifetime: a second request for it
 * with different arguments is refused. The message NAMES the launch and both
 * briefs, because the bare code read like a broken name and hid the real
 * refusal (a missing conductor) one step behind it.
 */
function launchArgumentsConflict(name: string, previous: H2aRunRequest, next: H2aRunRequest): Error {
  const brief = (request: H2aRunRequest): string => {
    const prompt = typeof request.prompt === "string" ? request.prompt.replace(/\s+/g, " ").trim() : "";
    const excerpt = prompt.length > 80 ? `${prompt.slice(0, 80)}...` : prompt;
    return excerpt.length > 0 ? `"${excerpt}"` : "(empty prompt)";
  };
  const differences = Object.keys({ ...previous, ...next })
    .filter((key) => key !== "launchAuthority" && key !== "signal")
    .filter((key) => argumentsDigest([(previous as Record<string, unknown>)[key] ?? null]) !==
      argumentsDigest([(next as Record<string, unknown>)[key] ?? null]))
    .sort()
    .slice(0, 6);
  return Object.assign(
    new Error(
      `launch_arguments_conflict: launch ${name} was already started with ${brief(previous)}; ` +
      `it cannot be relaunched with ${brief(next)} (changed: ${differences.join(", ") || "unknown"}). ` +
      "Choose another launch name to start a different run."
    ),
    { code: "launch_arguments_conflict", launchId: name, changed: differences }
  );
}

/**
 * Server lifetime registry: a caller cancellation never owns the runtime.
 *
 * `authorize` runs FIRST, on every call: a refusing delegation is the answer,
 * even for a name this registry already holds. Ordering it after the
 * name-conflict check reported a collision the caller could not fix while the
 * actual blocker (no live conductor) stayed invisible.
 */
export function createH2aRunLauncher(
  execute: H2aRunExecutor = executeH2aRun,
  responseBudgetMs = 49_000,
  onCompleted?: (request: H2aRunRequest, result: Record<string, unknown>) => void | Promise<void>,
  onCompletionError?: (info: { launchId: string; cause: string; fenced: boolean }) => void,
  authorize?: (request: H2aRunRequest) => void,
) {
  const launches = new Map<string, Record<string, unknown>>();
  const previousResults = new Map<string, Stats>();
  const argumentsByName = new Map<string, string>();
  const requestsByName = new Map<string, H2aRunRequest>();
  const deadlines = new Map<string, number>();
  const proven = new Map<string, Record<string, unknown>>();
  const fencedStarted = new Set<string>();
  const launch = (request: H2aRunRequest) => {
    const refused = (error: unknown): Record<string, unknown> => ({
      error: error instanceof Error ? error.message : String(error),
      ...((error as { code?: string } | undefined)?.code ? { code: (error as { code: string }).code } : {}),
      state: "not-started", launchId: request.name, retrySafe: false
    });
    // Authorization answers FIRST, before any name bookkeeping: a refusing
    // delegation is the operator's verdict, never a launch-name collision.
    try { authorize?.(request); }
    catch (error) { return refused(error); }
    const agyHeadless = request.profile === "agy" && request.headless;
    const museHeadless = request.profile === "muse" && request.headless;
    const vibeHeadless = request.profile === "vibe" && request.headless;
    const runOnceHeadless = agyHeadless || museHeadless || vibeHeadless;
    const { launchAuthority: _authority, signal: _signal, ...initialArguments } = request;
    const digest = argumentsDigest(initialArguments);
    const existing = launches.get(request.name);
    if (existing) {
      if (argumentsByName.get(request.name) !== digest) {
        return refused(launchArgumentsConflict(request.name, requestsByName.get(request.name)!, request));
      }
      if (existing.state === "launching" && Date.now() >= (deadlines.get(request.name) ?? Infinity)) {
        // The deadline judges bookkeeping, never a proven launch (fenced starts win; the rest are unproven).
        const receipt = durableLaunchReceipt(request.workspace, request.name, request.launchAuthority?.token), provenOutcome = proven.get(request.name);
        if (provenOutcome?.state === "started" || receipt?.state === "started") {
          const started = { ...(provenOutcome?.state === "started" ? provenOutcome : { state: "started", launchId: request.name, workspace: request.workspace, retrySafe: false }), bookkeepingWarning: { code: "launch_bookkeeping_stalled" } };
          fencedStarted.add(request.name); launches.set(request.name, started); return started;
        }
        if (receipt?.state === "stopped" || receipt?.state === "cleanup-failed") {
          const stoppedResult = { state: receipt.state === "stopped" ? "stopped" : "failed", launchId: request.name, retrySafe: false, ...stoppedReceiptFacts(receipt, "launch-deadline") };
          launches.set(request.name, stoppedResult); return stoppedResult;
        }
        const failure = { state: "unknown", launchId: request.name, launchName: request.name, workspace: request.workspace, retrySafe: false, launchCompleted: false,
          error: "h2a_run: launch outcome is unproven after its deadline", reason: { process: "launcher", code: "launch-deadline-unproven" }, check: `Repeat h2a_run with name ${request.name} or use h2a_workspace_lanes to inspect the workspace.` };
        launches.set(request.name, failure); return failure;
      }
      // A run-once launch outlives the initial MCP response. Read its durable
      // completion on polling; never launch again or return stale "started".
      if (runOnceHeadless && existing.state === "started") {
        const resultPath = (existing.result as { path?: unknown } | undefined)?.path;
        if (typeof resultPath === "string") try {
          // Bind bytes and freshness to the same inode: a supervisor publishes
          // atomically and may replace the path between a read and a stat.
          const fd = openSync(resultPath, "r");
          try {
            const current = fstatSync(fd);
            const previous = previousResults.get(request.name);
            const unchanged = previous && previous.dev === current.dev && previous.ino === current.ino &&
              previous.mtimeMs === current.mtimeMs && previous.ctimeMs === current.ctimeMs && previous.size === current.size;
            const completed = unchanged ? undefined : (!agyHeadless
              ? headlessRunCompletion(JSON.parse(readFileSync(fd, "utf8")))
              : agyRunCompletion(JSON.parse(readFileSync(fd, "utf8")), request.model));
            if (completed) {
              const previousLimits = existing.limits;
              const final = { ...completed, launchId: request.name, result: existing.result, logs: existing.logs,
                ...(previousLimits !== undefined ? { limits: previousLimits } : {}) };
              launches.set(request.name, final);
              return final;
            }
          } finally { closeSync(fd); }
        } catch { /* Still running, no fabricated completion. */ }
      }
      return existing;
    }
    argumentsByName.set(request.name, digest);
    requestsByName.set(request.name, request);
    // Limits are known from the request alone, so they are on the very first
    // status a second call can observe, not only on the started receipt.
    const limits = vibeRunLimits(request);
    const launching = { state: "launching", launchId: request.name, retrySafe: false,
      ...(limits ? { limits } : {}) };
    const canonicalResultPath = join(request.workspace, ".h2a", "runs", request.name, "result.json");
    if (runOnceHeadless && !vibeHeadless) {
      // Vibe reserves its run directory exclusively, including across handover.
      // Compare file generations, never filesystem timestamps with Date.now():
      // a newly written inode can legitimately lag the wall clock on Linux.
      try { previousResults.set(request.name, statSync(canonicalResultPath)); }
      catch { /* No previous generation to exclude. */ }
    }
    launches.set(request.name, launching);
    if (!request.headless) deadlines.set(request.name, Date.now() + launchBudgetMs(request) + 40_000);
    const unknown = (observation: Record<string, unknown>) => ({
      ...observation, state: "unknown", launchId: observation.launchId ?? request.name,
      launchName: request.name, workspace: request.workspace, retrySafe: false,
      check: `Repeat h2a_run with name ${request.name} or use h2a_workspace_lanes to inspect the workspace.`,
    });
    const store = (value: Record<string, unknown>) => { // A fenced proven start never regresses.
      const stored = launches.get(request.name);
      if (fencedStarted.has(request.name) && stored?.state === "started" && value.state !== "started") return stored;
      launches.set(request.name, value); return value;
    };
    const finish = (result: unknown): Record<string, unknown> | Promise<Record<string, unknown>> => {
      const observation = result && typeof result === "object" ? result as Record<string, unknown>
        : { error: "h2a_run: launcher returned no structured result", state: "unknown" };
      const unconfirmedStop = observation.stopped === false &&
        (observation.state === "host-modal" || observation.state === "provider-blocked");
      const current: Record<string, unknown> = unconfirmedStop || observation.state === "unknown"
        ? unknown(observation) : observation;
      proven.set(request.name, current);
      const resultPath = (current.result as { path?: unknown } | undefined)?.path;
      if (runOnceHeadless &&
          current.state === "started" && typeof resultPath === "string" && resultPath !== canonicalResultPath) {
        // An injected executor's custom path is first known at handoff. Treat
        // any file already there as its baseline; an already finished executor
        // must return a completion rather than a "started" receipt.
        previousResults.delete(request.name);
        try { previousResults.set(request.name, statSync(resultPath)); }
        catch { /* No previous generation at the custom path. */ }
      }
      const remember = () => store(current);
      // A completion failure is the reported outcome as well as the registry
      // entry: a later idempotent poll reads the typed failure, never the raw
      // receipt that still carries the one-shot credential.
      const report = (error: unknown): Record<string, unknown> => {
        const reported = completionFailure(current, error, request.name);
        store(reported);
        if (onCompletionError) try {
          onCompletionError({ launchId: request.name, cause: String(reported.completionError),
            fenced: reported.launchFenced === true });
        } catch { /* A diagnostic sink never fails a launch. */ }
        return reported;
      };
      // The completion is server bookkeeping, never the launch outcome: an
      // operation fenced meanwhile throws operation_fenced out of it, and an
      // escaping rejection used to kill the central on a failed launch.
      let completed: void | Promise<void>;
      try {
        completed = onCompleted?.(request, current);
      } catch (error) {
        return report(error);
      }
      if (completed && typeof (completed as Promise<void>).then === "function") {
        return (completed as Promise<void>).then(remember, report);
      }
      return remember();
    };
    // One outcome per launch, whatever the launcher returns: the completion is
    // server bookkeeping that may throw (operation_fenced on a fenced launch)
    // or reject, and the response budget may expire before it finishes. The
    // caller only ever reads a typed outcome — never a raw receipt, whose
    // one-shot credential must not survive a failure.
    const budgeted = (pending: Record<string, unknown>, run: () => Record<string, unknown> | Promise<Record<string, unknown>>) =>
      new Promise<Record<string, unknown>>(resolve => {
        let settled = false;
        const terminal = (error: unknown): Record<string, unknown> => {
          const observed = launches.get(request.name);
          const state = observed && observed.state !== "launching" ? observed
            : unknown({ launchCompleted: false, error: `h2a_run: launch completion failed: ${String(error)}` });
          return store(state);
        };
        const settle = (value: Record<string, unknown>): void => {
          if (!settled) { settled = true; clearTimeout(timer); resolve(value); }
          else store(value);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve(pending);
        }, Math.max(1, Math.min(responseBudgetMs, 49_000)));
        let outcome: Record<string, unknown> | Promise<Record<string, unknown>>;
        try { outcome = run(); } catch (error) { return settle(terminal(error)); }
        Promise.resolve(outcome).then(
          value => settle(value),
          error => settle(terminal(error)));
      });
    const failed = (error: unknown) => finish({ error: error instanceof Error ? error.message : String(error),
      state: "unknown", launchId: request.name, retrySafe: false });
    try {
      const result = execute(request);
      // The pending entry is captured while it is still pending: once `finish`
      // runs, the registry may already hold a receipt that must not be returned
      // past the budget.
      const pending = launches.get(request.name)
        ?? { state: "launching", launchId: request.name, retrySafe: false };
      if (!(result instanceof Promise)) {
        // A synchronous launch keeps answering synchronously unless its own
        // completion is still pending, which only the budget can bound.
        const outcome = finish(result);
        return outcome instanceof Promise ? budgeted(pending, () => outcome) : outcome;
      }
      // A launcher rejection is reported as the launch failure and still runs
      // the completion, so a fenced operation is typed rather than orphaned.
      return budgeted(pending, () => result.then(
        value => finish(value),
        error => failed(error),
      ));
    } catch (error) { return failed(error); }
  };
  return Object.assign(launch, { request: (name: string) => requestsByName.get(name) });
}

/**
 * Server-owned attestation record for an MCP launch. It is written only after
 * the structured launcher has returned a valid started session; the runtime
 * CLI has no argument or environment channel through which a direct caller
 * can assert this origin.
 */
function recordMcpRunDelegationUnfenced(
  root: string,
  result: Record<string, unknown>,
  delegation: H2aRunDelegation | undefined,
  eventId?: string,
): void {
  if (!delegation || result.ok !== true || result.state !== "started") return;
  const session = result.session;
  if (!session || typeof session !== "object") return;
  const tmuxSession = (session as { tmuxSession?: unknown }).tmuxSession;
  const workerPid = (session as { pid?: unknown }).pid;
  if (typeof tmuxSession !== "string" || tmuxSession.length === 0) return;
  if (typeof workerPid !== "number" || !Number.isInteger(workerPid) || workerPid <= 0) return;
  try {
    const registry = join(root, "registry");
    mkdirSync(registry, { recursive: true, mode: 0o700 });
    if (eventId) {
      try {
        if (readFileSync(join(registry, 'mcp-delegations.jsonl'), 'utf8').split('\n').filter(Boolean)
          .some(line => (JSON.parse(line) as { eventId?: string }).eventId === eventId)) return;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    appendFileSync(
      join(registry, "mcp-delegations.jsonl"),
      `${JSON.stringify({
        version: 1,
        ...(eventId ? { eventId } : {}),
        workerTmuxSession: tmuxSession,
        workerPid,
        origin: delegation.origin,
        delegatorInstance: delegation.delegatorInstance,
        delegatorTmuxSession: delegation.delegatorTmuxSession,
        recordedAt: new Date().toISOString(),
      })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // A missing attestation is fail-closed as J?, but must not turn a worker
    // that already started into a launcher failure.
  }
}

function mutationDiagnostic(error: unknown): Record<string, unknown> {
  const lock = error as { holder?: unknown; holderAgeMs?: unknown; source?: unknown } | undefined;
  return {
    ...(lock?.holder != null ? { holder: lock.holder } : {}),
    ...(lock?.holderAgeMs != null ? { holderAgeMs: lock.holderAgeMs } : {}),
    ...(lock?.source != null ? { source: lock.source } : {}),
  };
}

/** One refusal shape for both the synchronous throw and the rejected promise. */
function failureDetail(error: unknown): Record<string, unknown> {
  return {
    ...((error as { code?: string })?.code ? { code: (error as { code: string }).code, retrySafe: false } : {}),
    ...mutationDiagnostic(error),
  };
}

export function handleH2aRun(
  args: Record<string, unknown> | undefined,
  workspaceRoot: string,
  execute: H2aRunExecutor = executeH2aRun,
  delegation?: H2aRunDelegation,
  signal?: AbortSignal,
): Record<string, unknown> | Promise<Record<string, unknown>> {
  try {
    const base = validateH2aRunRequest(args, workspaceRoot);
    // Provenance comes from the local MCP server's own auto-opened session,
    // never from a tool argument that a caller could merely assert.
    if (base.profile === "vibe" && base.headless && !delegation) {
      throw new Error("h2a_run: headless Vibe requires an authenticated conductor or swarm attachment");
    }
    const request: H2aRunRequest = withEffectiveDuration({ ...base,
      ...(delegation ? { delegation } : {}), ...(signal ? { signal } : {}) });
    const result = execute(request);
    if (result instanceof Promise) return result.then(value => value as Record<string, unknown>,
      error => ({ error: error instanceof Error ? error.message : String(error), ...failureDetail(error) }));
    if (!result || typeof result !== "object") {
      return { error: "h2a_run: launcher returned no structured result" };
    }
    return result as Record<string, unknown>;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ...failureDetail(error) };
  }
}

export function recordMcpRunDelegation(...args: Parameters<typeof recordMcpRunDelegationUnfenced>): ReturnType<typeof recordMcpRunDelegationUnfenced> {
  return withWriterMutation(args[0], 'registry', () => recordMcpRunDelegationUnfenced(...args));
}

export async function recordMcpRunDelegationAsync(
  root: string,
  result: Record<string, unknown>,
  delegation: H2aRunDelegation | undefined,
  eventId?: string,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<void> {
  if (!delegation || result.ok !== true || result.state !== "started") return;
  try {
    const registryDir = join(root, "registry");
    mkdirSync(registryDir, { recursive: true, mode: 0o700 });
    const regLock = join(registryDir, ".lock");
    const deadline = performance.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      const attempt = await withLocksAsync(
        [regLock],
        async () => {
          try {
            await withWriterMutationAsync(root, "registry", () => recordMcpRunDelegationUnfenced(root, result, delegation, eventId), { nonBlocking: true, label: "h2a_run", signal });
            return { ok: true as const };
          } catch (error) {
            if (error instanceof MutationLockUnavailableError || (error as { code?: string })?.code === "mutation_lock_unavailable") {
              return { ok: false as const };
            }
            throw error;
          }
        },
        { timeoutMs: remaining }
      );
      if (attempt.ok) return;
      const waitRemaining = deadline - performance.now();
      if (waitRemaining <= 0) return;
      const wdir = writerDirectory(root);
      if (existsSync(wdir)) {
        await mutationLockAsync(wdir, () => {}, { timeoutMs: Math.max(50, Math.ceil(waitRemaining)), signal });
      }
    }
  } catch (error) {
    // A missing attestation is fail-closed as J?, but lock contention or I/O
    // failure must never turn a worker that already started into a launch failure.
    if (
      error instanceof MutationLockUnavailableError ||
      error instanceof LockTimeoutError ||
      (error as { code?: string } | undefined)?.code === "mutation_lock_unavailable"
    ) {
      return;
    }
    throw error;
  }
}
