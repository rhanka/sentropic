/**
 * L2 — identity-independent MCP connection + asynchronous identity readiness.
 *
 * The MCP transport (initialize / tools/list) must answer IMMEDIATELY, without
 * waiting on the shared-identity critical section (the keypair read, the
 * registry parse, and above all the identity/registry lock wait). Those run in a
 * dedicated, non-detached CHILD process (`../identity/worker.js`) so they never
 * block the parent's event loop — a `Promise`/`setImmediate` around the sync
 * lock in the PARENT would not help, because the lock wait (and the ~17 MB
 * registry parse) are synchronous and would still stall `initialize`.
 *
 * This module owns the readiness STATE MACHINE and the single 20 s deadline
 * measured from entering `identity_pending`. Activation (opening the real
 * presence session, reading the private key, publishing the correlated readiness
 * ACK, arming the live signer) is delegated to the caller through `activate`,
 * because that side lives with the SessionRegistry in the stdio transport. The
 * controller only transitions to `identity_ready` once activation reports
 * success — never on the child's raw result, never with a provisional key, never
 * with an early availability ACK.
 */

import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, openSync, fstatSync, readSync, closeSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { identityBlockerSnapshot } from './identity-blocker-snapshot.js';
import { IDENTITY_LOCK_BUSY, diagnosticMessage, type IdentityBlockerInfo, type IdentityLockDiagnostic } from '../local-files/identity-fence.js';

import type { H2ASendSigner } from "../send.js";
import { withoutLockOwnership, withRequestLockBudget } from "../handover/mutation.js";
import { identityKeyPaths } from "../identity/live.js";
import { getActiveMcpTrace } from "./phase-trace.js";

/** The single identity deadline (ms), measured from entering identity_pending. */
export const MCP_IDENTITY_TIMEOUT_MS = 20_000;

/** Detach background identity work from any caller request lock budget/signal or lock ownership. */
const runWithoutRequestBudget = <T>(fn: () => T): T =>
  withoutLockOwnership(() => withRequestLockBudget(undefined, fn));

/**
 * How long a cancelled identity worker gets to leave on its own before it is
 * TOLD to. Cancellation is cooperative — a worker must finish the transaction
 * it already entered so its `finally` releases `identity/.lock` — so the signal
 * comes after the grace, never instead of it. The grace stays well inside the
 * parent's own deadline: the slot it frees is the live-worker bound, and an
 * operator waiting on a wedged worker must not wait for the next deadline too.
 */
export const WORKER_CANCEL_GRACE_MS = 2_000;

/**
 * Minimum wall-clock gap between identity attempts after a TRANSIENT failure. A stuck
 * attempt (a dead / contended / expired lock surfaces as identity_timeout) latches
 * identity_failed; a later tool call re-attempts, but at most one attempt per this
 * interval, so a hot-looping caller cannot spawn a worker per call. Overridable for
 * tests/ops via H2A_IDENTITY_RETRY_MIN_MS.
 */
export const MCP_IDENTITY_RETRY_MIN_MS = 30_000;

export type IdentityFailureCode =
  | "identity_timeout"
  | "identity_registry_read_interrupted"
  | "storage_readonly"
  | "storage_permission_denied"
  | "identity_worker_failed"
  | "identity_proof_failed"
  | "identity_storage_failed"
  | "session_open_failed"
  | "readiness_ack_failed"
  | "messaging_backend_failed";

/**
 * The holder-live shape of a failed attempt, in the worker's own words.
 *
 * `reasonCode: "holder-live"` means the classifier found the recorded holder
 * ALIVE: the caller simply queued longer than its budget. The identity worker
 * reports that as `identity_lock_busy` with the holder pid and age; the MCP
 * surface must forward the SAME sentence instead of degrading it into a bare
 * "identity unavailable", so a client can see WHO to wait for.
 */
function busyMessageFor(diagnostic: IdentityLockDiagnostic): string | undefined {
  if (diagnostic.reasonCode !== "holder-live") return undefined;
  const pid = typeof diagnostic.pid === "number" ? diagnostic.pid : "unknown";
  const age = typeof diagnostic.holderAgeMs === "number" ? diagnostic.holderAgeMs : "unknown";
  return `${IDENTITY_LOCK_BUSY} (holder-live): identity lock held by pid=${pid} for ${age} ms; `
    + `budget ${diagnostic.budgetMs} ms spent in the queue (holder pid=${pid})`;
}

/**
 * TRANSIENT failure causes: a fresh attempt can succeed once the external blocker clears
 * (a dead / contended / expired identity lock manifests as identity_timeout). Everything
 * else — storage read-only/permission/space, proof mismatch, worker crash, activation —
 * is PERMANENT: it stays terminal and is never retried on demand.
 */
const TRANSIENT_FAILURE_CAUSES: ReadonlySet<IdentityFailureCode> = new Set(["identity_timeout", "identity_registry_read_interrupted"]);
/**
 * A session open refused or aborted by store lock contention or a closed
 * client request (mutation_lock_unavailable, mutation_lock_aborted,
 * lock_timeout) is transient too: twenty conductors re-activating on a fresh
 * central after a handover or restart contend for the same lock, and a closed
 * request must never strand that session without identity until a reconnect.
 */
const TRANSIENT_SESSION_OPEN = /\b(?:mutation_lock_unavailable|mutation_lock_aborted|lock_timeout)\b/;
function transientFailure(cause: IdentityFailureCode, message: string | undefined): boolean {
  return TRANSIENT_FAILURE_CAUSES.has(cause) || (cause === "session_open_failed" && TRANSIENT_SESSION_OPEN.test(message ?? ""));
}

/**
 * Fingerprint of identity/commits/ (sorted entry names with size and mtime).
 * An identity_storage_failed failure (e.g. a binding slot the journal repair
 * refuses) is re-evaluated ONCE per change of this fingerprint, so an operator
 * quarantine (`doctor --identity-quarantine --apply`) heals an open connection
 * without a reconnect, and an unchanged store never loops.
 */
export function identityCommitsFingerprint(root: string): string {
  const dir = join(root, "identity", "commits");
  let names: string[];
  try { names = readdirSync(dir).sort(); }
  catch (error) { return `absent:${(error as NodeJS.ErrnoException).code ?? "error"}`; }
  return names.map((name) => {
    try { const st = statSync(join(dir, name)); return `${name}:${st.size}:${st.mtimeMs}`; }
    catch { return `${name}:gone`; }
  }).join("\n");
}

export type McpIdentityStatus =
  | {
      state: "identity_disabled";
      /** Why identity is disabled, when the operator asked for it. */
      reason?: "identity_worker_off";
      message?: string;
      /** An operator switch is never transient: clearing it is a human act. */
      retryable?: false;
    }
  | { state: "identity_pending"; attemptId: string; elapsedMs: number; timeoutMs: 20000; lastFailure?: unknown }
  | {
      state: "identity_ready";
      attemptId: string;
      instance: string;
      sessionId: string;
      signingAvailable: boolean;
    }
  | {
      state: "identity_failed";
      attemptId: string;
      cause: IdentityFailureCode;
      message: string;
      // true for a TRANSIENT cause (identity_timeout): a later tool call re-attempts
      // (bounded by MCP_IDENTITY_RETRY_MIN_MS). false for a PERMANENT cause: terminal.
      retryable: boolean;
      elapsedMs: number;
      diagnostic?: IdentityLockDiagnostic;
      retryCondition?: 'interval' | 'blocker-change';
      retryAfterMs?: number;
    };

type FenceObservation = { key: string; tokens: string[]; absent: boolean };

/** Change witness only: at most nine 64 KiB files, no process probes. */
function observeIdentityFence(root: string): FenceObservation | undefined {
  const lock = join(root, "identity", ".lock"), tokens: string[] = [];
  const hash = createHash("sha256");
  let path = lock;
  for (let depth = 0; depth <= 8; depth++) {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 65536) return undefined;
      const bytes = Buffer.alloc(65537);
      const n = readSync(fd, bytes, 0, bytes.length, 0);
      if (n > 65536) return undefined;
      hash.update(bytes.subarray(0, n)).update("\0");
      const content = bytes.subarray(0, n);
      let rec: { token?: unknown };
      try { rec = JSON.parse(content.toString("utf8")) as typeof rec; }
      catch { return { key: hash.digest("hex"), tokens, absent: false }; }
      // Historical generations are the SHA-256 of the exact file bytes.
      const token = typeof rec?.token === "string" && /^[A-Za-z0-9_-]{12,128}$/.test(rec.token)
        ? rec.token : "legacy-" + createHash("sha256").update(content).digest("hex");
      tokens.push(token);
      path = lock + ".succ." + token;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") return undefined;
      hash.update("absent");
      return { key: hash.digest("hex"), tokens, absent: depth === 0 };
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  return { key: hash.digest("hex"), tokens, absent: false };
}

/** Follow a SUCC's generation instead of comparing it with the LOCK token. */
export function identityBlockerGone(root: string, status: McpIdentityStatus, observed = observeIdentityFence(root)): boolean {
  if (status.state !== "identity_failed") return false;
  const diagnostic = status.diagnostic;
  if (!diagnostic || diagnostic.lock !== "identity/.lock") return false;
  if (!observed) return false;
  if (observed.absent) return true;
  if (diagnostic.generation === "unknown") return false;
  return !observed.tokens.includes(diagnostic.generation);
}

export interface McpIdentityController {
  status(): McpIdentityStatus;
  start(): void;
  /** A1: start on demand; concurrent calls join the one pending attempt. */
  ensureReady(): Promise<McpIdentityStatus>;
  /**
   * On-demand bounded retry from a TRANSIENT identity_failed. Returns true iff it kicked
   * a fresh attempt (state → identity_pending with a new attemptId). Returns false and
   * leaves the memoized state untouched when: the state is not a transient failure, a
   * previous attempt is still pending, the controller was cancelled, or less than
   * MCP_IDENTITY_RETRY_MIN_MS has elapsed since the last failure. Never re-attempts a
   * PERMANENT failure. Safe to call on every gated tool call.
   */
  retry(): boolean;
  cancel(reason: "transport_closed" | "signal"): void;
  signer(): H2ASendSigner | undefined;
}

/**
 * The identity attributes the worker resolves and hands back over IPC. It
 * carries NO private key material — only paths, which the parent re-validates
 * against `identityKeyPaths(root, instance)` before reading.
 */
export interface ResolvedIdentityMessage {
  readonly instance: string;
  readonly host: string;
  readonly workspace?: unknown;
  readonly name?: string;
  readonly action: "override" | "reclaim" | "mint";
  readonly providerSessionId?: string;
  readonly providerSessionSource?: string;
  readonly privateKeyPath: string;
  readonly publicKeyPath: string;
  readonly migrationNotice?: string;
  readonly legacyInstance?: string;
  readonly delegationEligible?: boolean;
}

/** The deferred identity request the CLI hands to the transport (no lock work). */
export interface McpIdentityRequest {
  readonly root: string;
  readonly host: string;
  readonly cwd: string;
  readonly explicitInstance?: string;
  readonly name?: string;
  readonly scopes?: readonly string[];
  readonly declaredCapabilities?: readonly string[];
  /** Provider env captured from the launching session (never re-derived in child). */
  readonly providerEnv?: Readonly<Record<string, string>>;
  /** A live shim reconnect must prove its existing binding, never mint another. */
  readonly reclaimOnly?: boolean;
  readonly expectedInstance?: string;
}

/** Result of a caller-supplied activation attempt (session + ACK + signer). */
export type ActivationResult =
  | { ok: true; sessionId: string; signer?: H2ASendSigner }
  | { ok: false; cause: IdentityFailureCode; message: string };

export interface CreateIdentityControllerOptions<P = unknown> {
  readonly request: McpIdentityRequest;
  /**
   * Perform the real activation once the worker resolved a valid identity and
   * the deadline still holds: open the presence session, read the private key,
   * publish the correlated readiness ACK, build the live signer. Returning
   * `{ok:false}` fails the identity terminally (no partial availability).
   */
  readonly prepare?: (identity: ResolvedIdentityMessage, signal: AbortSignal) => Promise<P>;
  readonly activate: (identity: ResolvedIdentityMessage, prepared?: P) => ActivationResult | Promise<ActivationResult>;
  /** Diagnostic sink (stderr). Never protocol traffic. */
  readonly log?: (line: string) => void;
  /** Test seam: fork a worker child. Production uses the real fork below. */
  readonly spawnWorker?: (request: McpIdentityRequest, budgetMs: number, context?: IdentityWorkerContext) => IdentityWorkerHandle;
  /** Test seam: grace window (ms) after IPC `cancel` before SIGTERM. Defaults to WORKER_CANCEL_GRACE_MS. */
  readonly workerCancelGraceMs?: number;
  /** Test seam: monotonic clock in ns. Defaults to process.hrtime.bigint. */
  readonly nowNs?: () => bigint;
  /** Test seam: deadline in ms. Defaults to MCP_IDENTITY_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /**
   * Minimum gap between transient re-attempts (ms). Defaults to
   * H2A_IDENTITY_RETRY_MIN_MS or MCP_IDENTITY_RETRY_MIN_MS. Tests set it small.
   */
  readonly retryMinIntervalMs?: number;
  /**
   * The worker admission gate to join. Defaults to a per-controller gate built
   * from H2A_IDENTITY_WORKER_CONCURRENCY (or 2), so a controller used on its own
   * is still bounded. The central passes ONE shared gate to every attachment it
   * serves: the fan-out being bounded is the central's, not one attachment's.
   */
  readonly workerGate?: IdentityWorkerGate;
  /**
   * Environment carrying the kill switch (H2A_IDENTITY_WORKER=off). Read once,
   * here. Defaults to the process environment; tests and the central pass theirs.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Minimal handle over the identity worker child (real fork or test double). */
export interface IdentityWorkerHandle {
  onPhase?(cb: (phase: IdentityPhase) => void): void;
  onObservation?(cb: (observation: IdentityContentionObservation) => void): void;
  onResolved(cb: (identity: ResolvedIdentityMessage, finishedNs?: bigint) => void): void;
  canRetryStartup?(): boolean;
  onError(cb: (cause: IdentityFailureCode, message: string, diagnostic?: IdentityLockDiagnostic) => void): void;
  /** Fires when the child exits WITHOUT having produced a result. */
  onExitWithoutResult(cb: () => void): void;
  /**
   * Fires once the child has ACTUALLY exited — after its stdio and IPC are
   * drained. This is the only event that proves the process is gone, so it is
   * the only one that may give a gate slot back: the slot bounds LIVE workers,
   * and a deadline reaches the child as nothing more than a cooperative IPC
   * `cancel`. A double that never exits never reports this.
   */
  onClosed?(cb: () => void): void;
  cancel(reason: string): void;
}
export interface IdentityWorkerContext { attemptId: string; diagnosticKey: string; deadlineNs?:string; }
export interface IdentityContentionObservation { attemptId: string; sequence: number; diagnostic: IdentityBlockerInfo; stabilityKey: string; }
export type IdentityPhase = "registry_lock_wait" | "fence_wait" | "worker";

/**
 * How many identity workers may run at once for ONE central.
 *
 * A central forks a worker per attachment, and every (re)start attaches all
 * sessions in the same tick: twenty cold V8 heaps, gigabytes of RSS, memory
 * pressure past the oomd threshold. The bottleneck is the shared registry and
 * identity locks anyway — a wider fan-out buys no latency, it only multiplies
 * the contention and the memory. Setting 1 serialises every attachment.
 */
export const DEFAULT_IDENTITY_WORKER_CONCURRENCY = 2;

/**
 * The kill switch for identity workers: H2A_IDENTITY_WORKER=off.
 *
 * A fork the operator refuses is worth more than a fork that fails later: a
 * worker that is never spawned costs no heap, no lock wait and no deadline. The
 * switch is therefore read ONCE, when the controller is built, and it stops the
 * forks themselves — `start()` and `retry()` answer with a typed
 * `identity_disabled` state instead of pretending to work.
 */
export const IDENTITY_WORKER_ENV = "H2A_IDENTITY_WORKER";
const DISABLED_VALUES = new Set(["off", "0", "false", "no"]);

export function identityWorkerDisabled(
  env: Readonly<Record<string, string | undefined>> | undefined = process.env
): boolean {
  const raw = env?.[IDENTITY_WORKER_ENV];
  return raw !== undefined && DISABLED_VALUES.has(raw.trim().toLowerCase());
}

/** The state a switched-off controller reports, and never leaves. */
export const IDENTITY_WORKER_OFF_STATE: McpIdentityStatus = {
  state: "identity_disabled",
  reason: "identity_worker_off",
  message: `${IDENTITY_WORKER_ENV}=off: no identity worker is forked for this connection; unset it and reconnect to acquire identity`,
  retryable: false
};

function parseConcurrency(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_IDENTITY_WORKER_CONCURRENCY;
}

/** One admitted worker. `release` MUST be called exactly once, whatever happens. */
export interface IdentityWorkerRun {
  /** Give the slot back: a result, a failure, a cancel and a crash all do. */
  readonly release: (outcome: "resolved" | "failed" | "cancelled" | "abandoned") => void;
}

/**
 * The per-central admission gate over identity workers. Requests queue FIFO and
 * are admitted only while fewer than `limit` workers are alive. A request whose
 * attachment went away while it waited is DROPPED (resolves `undefined`): the
 * central's `identity_failed` for that attachment has already been decided, and
 * forking a worker for it would only re-take the locks for nobody.
 */
export interface IdentityWorkerGate {
  readonly limit: number;
  /**
   * Take a slot NOW, or nothing. The returned run is a REAL admission: it counts
   * against the limit until `release`, exactly like an `acquire`. A caller that
   * needs no queueing uses this and gets the same bookkeeping.
   */
  tryAcquire(): IdentityWorkerRun | undefined;
  acquire(request: { isAbandoned: () => boolean }): Promise<IdentityWorkerRun | undefined>;
}

export function createIdentityWorkerGate(
  options: { limit?: number; env?: Readonly<Record<string, string | undefined>> } = {}
): IdentityWorkerGate {
  const limit = options.limit ?? parseConcurrency((options.env ?? process.env).H2A_IDENTITY_WORKER_CONCURRENCY);
  let live = 0;
  const queue: Array<{ isAbandoned: () => boolean; admit: (run: IdentityWorkerRun | undefined) => void }> = [];

  /** Admit one caller: bump `live` and hand back the one-shot release handle. */
  const admit = (): IdentityWorkerRun => {
    live += 1;
    let released = false;
    return {
      release: () => {
        // A double release would silently double the concurrency: refuse it.
        if (released) return;
        released = true;
        live -= 1;
        admitNext();
      }
    };
  };

  const admitNext = (): void => {
    while (live < limit && queue.length > 0) {
      const next = queue.shift()!;
      // The attachment behind a queued request may be gone: start nothing for it.
      if (next.isAbandoned()) { next.admit(undefined); continue; }
      next.admit(admit());
    }
  };

  return {
    limit,
    tryAcquire() {
      // Nothing is waiting, so a free slot is immediately this caller's: the
      // FIFO order is not overtaken by a late synchronous request.
      if (live >= limit || queue.length > 0) return undefined;
      return admit();
    },
    acquire(request) {
      return new Promise<IdentityWorkerRun | undefined>((resolve) => {
        queue.push({ isAbandoned: request.isAbandoned, admit: resolve });
        admitNext();
      });
    }
  };
}

function randomAttemptId(): string {
  // A short, non-secret correlation id for the attempt (never a nonce/key).
  return `att:${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16)}`;
}

/**
 * Real worker fork. Non-detached, argv-only, stdout IGNORED (it must never write
 * protocol traffic), stderr piped for diagnostics, IPC typed. cwd/provider env
 * are captured explicitly so the child does not inherit an artificial
 * conversation. No shell, and NO PEM ever crosses IPC.
 */
export function forkIdentityWorker(
  request: McpIdentityRequest,
  budgetMs: number,
  log?: (line: string) => void,
  context?: IdentityWorkerContext,
  options?: { cancelGraceMs?: number; workerModuleUrl?: URL }
): IdentityWorkerHandle {
  const capturedEnv: NodeJS.ProcessEnv = { ...process.env, ...(request.providerEnv ?? {}) };
  const cancelGraceMs = options?.cancelGraceMs ?? WORKER_CANCEL_GRACE_MS;
  const workerModuleUrl = options?.workerModuleUrl ?? new URL("../identity/worker.js", import.meta.url);
  let child: ChildProcess | undefined;
  let resolvedCb: Parameters<IdentityWorkerHandle["onResolved"]>[0] | undefined;
  let errorCb: ((cause: IdentityFailureCode, message: string, diagnostic?: IdentityLockDiagnostic) => void) | undefined;
  let observationCb: ((observation: IdentityContentionObservation) => void) | undefined;
  let phaseCb: ((phase: IdentityPhase) => void) | undefined;
  let exitCb: (() => void) | undefined;
  let closedCb: (() => void) | undefined;
  let sawResult = false;
  let enteredResolution = false;
  let started = false;
  let closed = false;
  let closedNotified = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const markClosed = (): void => {
    closed = true;
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
  };
  const notifyClosed = (): void => {
    markClosed();
    if (closedNotified) return;
    closedNotified = true;
    closedCb?.();
  };

  const ensureStarted = (): void => {
    if (started) return;
    started = true;
    try {
      child = fork(workerModuleUrl, [], {
        cwd: request.cwd,
        env: capturedEnv,
        stdio: ["ignore", "ignore", "pipe", "ipc"]
      });
    } catch (err) {
      queueMicrotask(() => {
        errorCb?.("identity_worker_failed", err instanceof Error ? err.message : String(err));
        notifyClosed();
      });
      return;
    }
    // Forward the worker's stderr LINE BY LINE so a `h2a.mcp.phase …` trace span
    // (L0, role=identity-child) is never split across a chunk boundary when it is
    // re-emitted on the parent's stderr. Diagnostics flow through unchanged.
    let stderrBuf = "";
    child.stderr?.on("data", (chunk) => {
      stderrBuf += String(chunk);
      let nl;
      while ((nl = stderrBuf.indexOf("\n")) !== -1) {
        const line = stderrBuf.slice(0, nl);
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line.length > 0) log?.(`identity-worker: ${line}`);
      }
    });
    child.stderr?.on("end", () => {
      if (stderrBuf.trimEnd().length > 0) log?.(`identity-worker: ${stderrBuf.trimEnd()}`);
      stderrBuf = "";
    });
    child.on("message", (msg: unknown) => {
      const m = msg as { kind?: string } | undefined;
      if (!m || typeof m !== "object") return;
      if (m.kind === "identity_resolved") {
        enteredResolution = true;
        sawResult = true;
        const result = m as { identity: ResolvedIdentityMessage; finishedNs?: string }; resolvedCb?.(result.identity, typeof result.finishedNs === "string" && /^[0-9]{1,30}$/.test(result.finishedNs) ? BigInt(result.finishedNs) : undefined);
      } else if (m.kind === "identity_admitted") { enteredResolution = true; } else if (m.kind === "identity_started") { /* ack before admission: enteredResolution stays false, so a startup relaunch remains allowed */
      } else if (m.kind === 'identity_phase') {
        const phase = (m as { phase?: unknown }).phase;
        if (phase === 'registry_lock_wait' || phase === 'fence_wait' || phase === 'worker') phaseCb?.(phase);
      } else if (m.kind === 'identity_observation') {
        observationCb?.(m as unknown as IdentityContentionObservation);
      } else if (m.kind === "identity_error") {
        sawResult = true;
        const e = m as { cause?: IdentityFailureCode; message?: string; diagnostic?: IdentityLockDiagnostic };
        errorCb?.(e.cause ?? "identity_worker_failed", e.message ?? "identity worker error", e.diagnostic);
      }
      // A `cancel_ack` needs no parent action beyond letting the child exit.
      // `identity_idle_exit` is the same: the child sends its reason, then exits
      // on its own, and the `close` handler below reports the missing result.
    });
    child.on("error", (err) => {
      if (!sawResult) {
        errorCb?.("identity_worker_failed", err instanceof Error ? err.message : String(err));
      }
      // If spawn itself failed asynchronously, no child process exists and
      // 'close' may never fire: free the gate slot instead of leaking it.
      if (child?.pid === undefined) notifyClosed();
    });
    // 'exit' can be emitted while the child's last IPC message is still queued
    // on the channel; 'close' fires only after stdio and IPC are drained, so a
    // result sent just before exiting is never misread as a missing result — and
    // it is the only proof the PROCESS is gone, which is what a gate slot is
    // held for.
    child.on("close", () => {
      markClosed();
      if (!sawResult) exitCb?.();
      notifyClosed();
    });
    try {
      // Correlate the worker's L0 spans to THIS attempt's trace (same attemptId,
      // role=identity-child) so the relocated identity/lock/registry spans stay
      // joinable with the parent's server-role boot spans.
      const traceAttemptId = getActiveMcpTrace()?.attemptId;
      child.send({
        kind: "resolve_identity",
        v: 1,
        request,
        budgetMs,
        ...context,
        ...(traceAttemptId !== undefined ? { traceAttemptId } : {})
      });
    } catch (err) {
      errorCb?.("identity_worker_failed", err instanceof Error ? err.message : String(err));
    }
  };

  return {
    ...(context?.attemptId !== undefined && options?.workerModuleUrl === undefined ? { canRetryStartup: () => !enteredResolution } : {}),
    onPhase(cb) { phaseCb = cb; },
    onObservation(cb) { observationCb = cb; },
    onResolved(cb) {
      resolvedCb = cb;
      ensureStarted();
    },
    onError(cb) {
      errorCb = cb;
    },
    onExitWithoutResult(cb) {
      exitCb = cb;
    },
    onClosed(cb) {
      closedCb = cb;
      if (closed && !closedNotified) {
        closedNotified = true;
        queueMicrotask(() => cb());
      }
    },
    cancel(reason) {
      if (closed) return;
      try {
        child?.send({ kind: "cancel", reason });
      } catch {
        /* channel already gone; the child's own finally releases its lock */
      }
      // Cancellation is COOPERATIVE: the worker stops before its next transaction
      // and its `finally` releases the locks, which is what keeps a binding
      // half-written from being left behind. A worker that cannot reach that
      // point — one wedged in a synchronous critical section — would otherwise
      // outlive the cancel forever, and the caller holds its slot for nothing.
      // So the grace above is a TERMINATION, not a second wait: after it, the pid
      // is told to go.
      if (closed || child === undefined) return;
      graceTimer ??= setTimeout(() => {
        graceTimer = undefined;
        if (closed) return;
        try {
          child?.kill("SIGTERM");
        } catch {
          /* already gone: the close handler is what the caller waits for */
        }
      }, cancelGraceMs);
      graceTimer.unref?.();
    }
  };
}

/**
 * Build the identity controller for one MCP attachment. It starts inert and
 * transitions `identity_pending → identity_ready | identity_failed` exactly once.
 */
export function createIdentityController<P = unknown>(
  options: CreateIdentityControllerOptions<P>
): McpIdentityController {
  const timeoutMs = options.timeoutMs ?? MCP_IDENTITY_TIMEOUT_MS;
  // Env parse must accept 0 (a valid "no interval" for tests/ops); `|| default` would drop it.
  const envRetryMin = Number.parseInt(process.env.H2A_IDENTITY_RETRY_MIN_MS ?? "", 10);
  const retryMinIntervalMs =
    options.retryMinIntervalMs ??
    (Number.isFinite(envRetryMin) && envRetryMin >= 0 ? envRetryMin : MCP_IDENTITY_RETRY_MIN_MS);
  const nowNs = options.nowNs ?? process.hrtime.bigint;
  const spawnWorker =
    options.spawnWorker ??
    ((req, budget, context) =>
      forkIdentityWorker(
        req,
        budget,
        options.log,
        context,
        options.workerCancelGraceMs !== undefined ? { cancelGraceMs: options.workerCancelGraceMs } : undefined
      ));
  const diagnosticKey = randomBytes(32).toString('hex');
  let lastObservation: IdentityContentionObservation | undefined;
  let phase: IdentityPhase = 'worker';
  let observationStable = true;
  let observationCount = 0;
  let lastObservedNs = 0n;
  let lastFailure: Extract<McpIdentityStatus, {state:'identity_failed'}> | undefined;
  let failedBlockerBytes: string | undefined;
  let failedFenceKey: string | undefined;
  let failedCommitsKey: string | undefined;
  let changeCheckPending = false;
  let blockerChanged = false;
  let nextChangeCheckNs=0n;

  // The kill switch is read once, at construction: a connection either may fork
  // identity workers or it may not, for its whole life.
  const workerOff = identityWorkerDisabled(options.env);
  let state: McpIdentityStatus = workerOff ? IDENTITY_WORKER_OFF_STATE : { state: "identity_disabled" };
  let attemptId = "";
  let startedNs = 0n;
  let deadlineNs = 0n; let retryDeadlineNs = 0n; let retiringWorker = false; let workerOpen = false; const timeoutNs = BigInt(Math.round(timeoutMs * 1_000_000)); const messageForTimeout = `identity did not become ready within ${timeoutMs}ms`;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let worker: IdentityWorkerHandle | undefined;
  let liveSigner: H2ASendSigner | undefined;
  let terminal = false;
  let cancelled = false;
  let resolving = false;
  let preparation = new AbortController();
  // Monotonic timestamp of the last transient failure, for the retry min-interval gate.
  let failedAtNs = 0n;
  let settleWaiters: ((status: McpIdentityStatus) => void) | undefined;
  let settled = false;
  const settle = (): void => { settled = true; settleWaiters?.(state); settleWaiters = undefined; };
  let readyWaiters: Promise<McpIdentityStatus> | undefined;
  const gate = options.workerGate ?? createIdentityWorkerGate();
  // Fallback gate-slot ownership for legacy test doubles that do not implement
  // `onClosed`. Real workers (and close-aware doubles) NEVER use this: their
  // slot stays held until `worker.onClosed` proves the child process has exited,
  // even after an identity timeout, failure, cancel, or retry.
  let heldFallback: { attempt: string; release: () => void } | undefined;
  const releaseFallbackOf = (attempt: string): void => {
    if (!heldFallback || heldFallback.attempt !== attempt) return;
    const release = heldFallback.release;
    heldFallback = undefined;
    release();
  };

  const elapsedMs = (): number => Number((nowNs() - startedNs) / 1_000_000n);

  const clearTimer = (): void => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
  };

  const fail = (cause: IdentityFailureCode, message: string, reported?: IdentityLockDiagnostic): void => {
    if (terminal || cancelled) return;
    terminal = true;
    // Real workers hold their gate slot until `close` proves the process is
    // gone; only doubles without `onClosed` release here.
    releaseFallbackOf(attemptId);
    preparation.abort();
    clearTimer();
    failedAtNs = nowNs();
    const recent = Number((nowNs()-lastObservedNs)/1_000_000n) <= 250;
    let diagnostic: IdentityLockDiagnostic | undefined = cause === 'identity_timeout' && lastObservation ? {
      ...lastObservation.diagnostic, elapsedMs:elapsedMs(),budgetMs:timeoutMs,lock:'identity/.lock',
      stable:observationStable && observationCount >= 2 && recent,
      retryCondition: observationStable && observationCount >= 2 && recent ? lastObservation.diagnostic.retryCondition : 'interval'
    } : reported;
    if (cause === 'identity_timeout') {
      diagnostic = diagnostic ? { ...diagnostic, phase } : {
        phase, reasonCode: phase,
        reason: `identity deadline expired during ${phase}`,
        elapsedMs: elapsedMs(), budgetMs: Number(deadlineNs - startedNs) / 1_000_000, retryAfterMs: retryMinIntervalMs,
        lock: phase === 'registry_lock_wait' ? 'registry/.lock' : phase === 'fence_wait' ? 'identity/.lock' : 'worker',
        stable: false, retryCondition: 'interval', blockerType: 'unknown', pid: 'unknown',
        machineClass: 'unknown', bootClass: 'unknown', ns: 'unknown', start: 'unknown', generation: 'unknown', target: 'unknown'
      };
    }
    // Queueing behind a LIVE holder is NOT an unauthorized-recovery timeout:
    // the worker already named the holder (`identity_lock_busy`, its pid and its
    // age), and replacing that message with the generic diagnostic is exactly how
    // the typed token used to vanish from this surface.
    if (diagnostic) message = busyMessageFor(diagnostic) ?? diagnosticMessage(diagnostic);
    state = {
      state: "identity_failed",
      attemptId,
      cause,
      message,
      // Transient (identity_timeout) ⇒ a later tool call re-attempts; permanent ⇒ terminal.
      retryable: transientFailure(cause, message),
      elapsedMs: elapsedMs()
      ,...(cause==='identity_timeout' ? {retryCondition:diagnostic?.retryCondition ?? 'interval'} : {}),
      ...(diagnostic ? {diagnostic} : {})
    };
    lastFailure=state;
    const failedFence = diagnostic?.lock === "identity/.lock" ? observeIdentityFence(options.request.root) : undefined;
    failedFenceKey = failedFence && !failedFence.absent ? failedFence.key : undefined;
    failedCommitsKey = cause === "identity_storage_failed" ? identityCommitsFingerprint(options.request.root) : undefined;
    liveSigner = undefined;
    // L0 trace reuse: the identity lifecycle on the PARENT (the deep provider /
    // registry / lock spans now run in the child, off this event loop).
    getActiveMcpTrace()?.phase("identity_failed", { code: cause });
    options.log?.(`identity failed (${cause}): ${message}`);
    settle();
    try {
      worker?.cancel("failed");
    } catch {
      /* best effort */
    }
  };

  const onResolved = (identity: ResolvedIdentityMessage, finishedNs?: bigint): void => {
    if (terminal || cancelled || resolving) return;
    resolving = true;
    const now = nowNs();
    const finishLimit = phase === "worker" && !lastObservation ? retryDeadlineNs : deadlineNs; const finishedOnTime = finishedNs !== undefined && finishedNs >= startedNs && finishedNs < finishLimit && finishedNs <= now;
    if (now >= deadlineNs && (!finishedOnTime || now >= retryDeadlineNs)) {
      fail("identity_timeout", messageForTimeout);
      return;
    }
    // Validate the returned key paths against the canonical layout for this
    // instance — NEVER read an arbitrary path the child claimed. An explicit
    // `--instance` override resolves with NO key paths (presence-only, no
    // signer); that is allowed and only skips this check.
    if (identity.privateKeyPath) {
      const expected = identityKeyPaths(options.request.root, identity.instance);
      if (
        identity.privateKeyPath !== expected.privateKeyPath ||
        identity.publicKeyPath !== expected.publicKeyPath
      ) {
        fail(
          "identity_proof_failed",
          "resolved identity key paths do not match the canonical layout"
        );
        return;
      }
    }
    if (now >= deadlineNs) { clearTimer(); deadlineNs = retryDeadlineNs; armDeadline(attemptId); }
    if (!options.prepare) {
      commit(identity);
      return;
    }
    // The original deadline stays armed throughout preparation. Both outcomes
    // pass this one synchronous admission check immediately before commit/fail.
    const thisAttempt = attemptId;
    const settled = (prepared: P | undefined, error?: unknown): void => {
      if (attemptId !== thisAttempt) return;
      if (terminal || cancelled) return;
      if (nowNs() >= deadlineNs) {
        fail("identity_timeout", messageForTimeout);
        return;
      }
      if (error !== undefined) {
        const cause = error instanceof Error && error.cause === "identity_storage_failed"
          ? "identity_storage_failed" : "messaging_backend_failed";
        fail(cause, error instanceof Error ? error.message : String(error));
        return;
      }
      commit(identity, prepared);
    };
    try {
      void runWithoutRequestBudget(() => options.prepare!(identity, preparation.signal)).then(
        (prepared) => settled(prepared),
        (error) => settled(undefined, error ?? new Error("messaging preparation failed"))
      );
    } catch (error) {
      settled(undefined, error ?? new Error("messaging preparation failed"));
    }
  };

  const commit = (identity: ResolvedIdentityMessage, prepared?: P): void => {
    const thisAttempt = attemptId;
    const applyResult = (result: ActivationResult): void => {
      if (attemptId !== thisAttempt || terminal || cancelled) return;
      if (!result.ok) {
        fail(result.cause, result.message);
        return;
      }
      // F1: a FULLY-SUCCESSFUL activation is terminal-ready. We do NOT re-check the
      // deadline here: activation already opened the presence session, armed the
      // signer/wake and published the correlated readiness ACK — failing now would
      // leave a live ACK + presence + wake behind a `failed` state (a wedged
      // connection). The deadline is enforced BEFORE activation (above) and by the
      // parent timer; if activation itself fails, `activate` rolls its own partial
      // work back before returning `{ok:false}`.
      terminal = true;
      releaseFallbackOf(thisAttempt);
      clearTimer();
      liveSigner = result.signer;
      state = {
        state: "identity_ready",
        attemptId,
        instance: identity.instance,
        sessionId: result.sessionId,
        signingAvailable: liveSigner !== undefined
      };
      getActiveMcpTrace()?.phase("identity_ready", {
        code: liveSigner ? "signing" : "presence_only"
      });
      settle();
      options.log?.(
        `identity ready: ${identity.instance} (signing ${liveSigner ? "available" : "unavailable"})`
      );
    };
    let result: ActivationResult | Promise<ActivationResult>;
    try {
      result = runWithoutRequestBudget(() => options.activate(identity, prepared));
    } catch (err) {
      fail("session_open_failed", err instanceof Error ? err.message : String(err));
      return;
    }
    if (result && typeof (result as Promise<ActivationResult>).then === "function") {
      void (result as Promise<ActivationResult>).then(
        (resolved) => applyResult(resolved),
        (err) => {
          if (attemptId !== thisAttempt || terminal || cancelled) return;
          fail("session_open_failed", err instanceof Error ? err.message : String(err));
        }
      );
      return;
    }
    applyResult(result as ActivationResult);
  };

  // Launch ONE identity attempt: fresh attemptId, pending state, deadline timer, worker.
  // Every callback and the deadline are gated on the attemptId captured here, so a late
  // callback from a superseded attempt (after a retry) can never act on the current one.
  const beginAttempt = (startupRetry = false): void => runWithoutRequestBudget(() => {
    phase = 'worker';
    lastObservation=undefined;observationStable=true;observationCount=0;
    failedBlockerBytes=undefined;blockerChanged=false;
    terminal = false;
    resolving = false;
    retiringWorker = workerOpen = false; worker = undefined;
    preparation = new AbortController();
    attemptId = randomAttemptId();
    // Re-arm the readiness waiters: `settle()` resolved the PREVIOUS attempt's
    // waiter for good, so a retry would otherwise leave this one unwaitable.
    if (!startupRetry) { settled = false; readyWaiters = undefined; settleWaiters = undefined; }
    const thisAttempt = attemptId;
    startedNs = nowNs();
    if (!startupRetry) retryDeadlineNs = startedNs + 2n * timeoutNs; deadlineNs = startupRetry ? retryDeadlineNs : startedNs + timeoutNs;
    state = { state: "identity_pending", attemptId, elapsedMs: 0, timeoutMs: 20000, ...(lastFailure ? {lastFailure} : {}) };
    getActiveMcpTrace()?.phase("identity_pending");
    armDeadline(thisAttempt);
    launchWorker(thisAttempt);
  });

  function armDeadline(thisAttempt: string): void {
    const onDeadline = (): void => {
      if (attemptId !== thisAttempt || terminal || cancelled) return;
      // Timers can wake before their requested duration (millisecond clock
      // quantization). Only the monotonic deadline authorizes expiry.
      if (deadlineNs > nowNs()) { deadlineTimer = setTimeout(onDeadline, Math.ceil(Number(deadlineNs - nowNs()) / 1_000_000)); deadlineTimer.unref?.(); return; }
      if (!resolving && phase === "worker" && !lastObservation && nowNs() < retryDeadlineNs) {
        if (worker?.canRetryStartup) {
          if (worker.onClosed && worker.canRetryStartup()) retireWorker(thisAttempt, worker);
          else { deadlineNs = retryDeadlineNs; armDeadline(thisAttempt); }
          return;
        }
        if (!worker) { deadlineNs = retryDeadlineNs; armDeadline(thisAttempt); return; }
      }
      fail("identity_timeout", messageForTimeout);
    };
    deadlineTimer = setTimeout(onDeadline, Math.max(0, Math.ceil(Number(deadlineNs - nowNs()) / 1_000_000))); deadlineTimer.unref?.();
  }

  function retireWorker(thisAttempt: string, stalled: IdentityWorkerHandle): void {
    retiringWorker = true; clearTimer(); deadlineNs = retryDeadlineNs; armDeadline(thisAttempt);
    try { stalled.cancel("failed"); } catch { /* close or the outer deadline settles */ }
  }

  /**
   * Take a slot from the per-central gate, then fork. The fork happens in the
   * SAME turn whenever a slot is free (so a worker double is still subscribed to
   * synchronously by `beginAttempt`'s caller); only a request that has to QUEUE
   * is resumed later, once a slot frees. For real workers (any handle providing
   * `onClosed`), the slot is released ONLY once the child has actually exited —
   * never early on a 20 s timeout or cancel — so the gate bounds LIVE worker
   * processes. A request whose attachment went away while it waited never forks.
   */
  function launchWorker(thisAttempt: string): void {
    // Synchronous admission when a slot is free: the caller of `beginAttempt`
    // observes a spawned worker in the same turn, as it did before the gate.
    // The handle is a REAL admission (it counts against the limit), so the
    // central's bound holds across every controller sharing this gate.
    const immediate = gate.tryAcquire();
    if (immediate) {
      forkAttempt(thisAttempt, immediate);
      return;
    }
    void gate.acquire({
      isAbandoned: () => cancelled || terminal || attemptId !== thisAttempt
    }).then((run) => {
      if (!run) return;
      // Superseded, cancelled or timed out while it waited: hand the slot back at
      // once instead of forking for a request nobody is waiting for any more.
      if (cancelled || terminal || attemptId !== thisAttempt) { run.release("abandoned"); return; }
      forkAttempt(thisAttempt, run);
    });
  }

  function forkAttempt(thisAttempt: string, run: IdentityWorkerRun): void {
    if (cancelled || terminal || attemptId !== thisAttempt || nowNs() >= deadlineNs) {
      run.release("abandoned");
      return;
    }
    let spawned: IdentityWorkerHandle;
    try {
      spawned = spawnWorker(options.request, Math.max(0, Number(deadlineNs - nowNs()) / 1_000_000), { attemptId: thisAttempt, diagnosticKey, deadlineNs: deadlineNs.toString() });
    } catch (err) {
      run.release("failed");
      if (attemptId === thisAttempt) {
        fail("identity_worker_failed", err instanceof Error ? err.message : String(err));
      }
      return;
    }
    worker = spawned;
    let slotOutcome: "resolved" | "failed" | "cancelled" | "abandoned" = "resolved";
    const releaseSlot = (): void => run.release(slotOutcome);
    if (typeof spawned.onClosed === "function") {
      workerOpen = true;
      // Bound the slot to THIS worker's actual exit (`close`), wired BEFORE
      // `onResolved` starts the fork so no close event can ever be missed.
      spawned.onClosed(() => {
        releaseSlot(); if (attemptId !== thisAttempt) return;
        workerOpen = false; if (terminal || cancelled || resolving || !retiringWorker) return;
        clearTimer(); if (spawned.canRetryStartup?.() && nowNs() < retryDeadlineNs) beginAttempt(true);
        else fail("identity_timeout", messageForTimeout);
      });
    } else {
      // Legacy test double without `onClosed`: release when the attempt settles.
      heldFallback?.release();
      heldFallback = { attempt: thisAttempt, release: releaseSlot };
    }
    spawned.onPhase?.(value => {
      if (terminal || cancelled || attemptId !== thisAttempt) return;
      if (value !== 'registry_lock_wait' && value !== 'fence_wait' && value !== 'worker') return;
      // A return to `worker` (e.g. an uncontended registry acquisition on a
      // worker retry) must not destroy the structured blocker already observed
      // on `identity/.lock`. Only an effective entry into `registry_lock_wait`
      // resets the observation; `fence_wait` keeps it by construction.
      if (value === phase) return;
      phase = value;
      if (value === 'registry_lock_wait') {
        lastObservation = undefined;
        observationStable = true;
        observationCount = 0;
        failedBlockerBytes = undefined;
      }
    });
    spawned.onObservation?.(observation => {
      if (terminal || cancelled || attemptId !== thisAttempt || observation.attemptId !== thisAttempt || !Number.isSafeInteger(observation.sequence)
        || observation.sequence <= (lastObservation?.sequence ?? 0)) return;
      if (lastObservation && (lastObservation.stabilityKey !== observation.stabilityKey || lastObservation.diagnostic.reasonCode !== observation.diagnostic.reasonCode)) observationStable=false;
      lastObservation=observation;lastObservedNs=nowNs();observationCount++;
      if(!changeCheckPending && failedBlockerBytes===undefined) {
        changeCheckPending=true;
        void identityBlockerSnapshot(options.request.root,diagnosticKey,observation.diagnostic.reason.includes('process count limit')).then(snapshot=>{if(attemptId===thisAttempt)failedBlockerBytes=snapshot;})
          .finally(()=>{changeCheckPending=false;});
      }
    });
    spawned.onError((cause, message, diagnostic) => {
      slotOutcome = "failed";
      if (attemptId !== thisAttempt || terminal || cancelled) return;
      if (retiringWorker && transientFailure(cause, message)) return;
      if (cause === "identity_timeout" && !resolving && phase === "worker" && !lastObservation && typeof spawned.onClosed === "function" && spawned.canRetryStartup?.() && nowNs() < retryDeadlineNs) { retireWorker(thisAttempt, spawned); return; }
      fail(cause, message, diagnostic);
    });
    spawned.onExitWithoutResult(() => {
      slotOutcome = "failed";
      if (attemptId === thisAttempt && !retiringWorker) {
        fail("identity_worker_failed", "identity worker exited without a result");
      }
    });
    spawned.onResolved((identity, finishedNs) => {
      if (attemptId === thisAttempt) onResolved(identity, finishedNs);
    });
  };

  return {
    status(): McpIdentityStatus {
      if (state.state === "identity_pending") {
        return { ...state, elapsedMs: elapsedMs() };
      }
      if (state.state === 'identity_failed' && state.retryCondition === 'interval') return {...state,retryAfterMs:Math.max(0,retryMinIntervalMs-Number((nowNs()-failedAtNs)/1_000_000n))};
      return state;
    },
    start(): void {
      // Identity is NOT on the boot critical path (initialize/tools-list answer while
      // pending — the #249 fix); it starts once from inert.
      if (cancelled || state.state !== "identity_disabled") return;
      // The operator switched identity workers off: never fork, never pretend.
      if (workerOff) {
        options.log?.(`identity worker disabled by ${IDENTITY_WORKER_ENV}=off; not forking`);
        return;
      }
      beginAttempt();
    },
    ensureReady(): Promise<McpIdentityStatus> {
      if (workerOff || cancelled) return Promise.resolve(this.status());
      this.start(); // start() may arm this attempt, so the waiter is created after it
      if (settleWaiters === undefined) {
        if (state.state !== "identity_pending") return Promise.resolve(this.status());
        readyWaiters = new Promise(resolve => { settleWaiters = resolve; });
      }
      return readyWaiters!;
    },
    retry(): boolean {
      return runWithoutRequestBudget(() => {
      if (cancelled || workerOff) return false;
      // Only a TRANSIENT failure re-attempts; permanent stays terminal, pending/ready/disabled
      // never re-attempt here.
      if (state.state !== "identity_failed" || (workerOpen && state.diagnostic?.reasonCode === "worker")) return false;
      // A storage failure stays memoized until identity/commits/ changes; then
      // exactly one fresh attempt re-evaluates it (a new failure re-arms the
      // fingerprint), so an operator quarantine heals this open connection.
      if (state.cause === "identity_storage_failed" && failedCommitsKey !== undefined) {
        if (identityCommitsFingerprint(options.request.root) === failedCommitsKey) return false;
        failedCommitsKey = undefined;
        beginAttempt();
        return true;
      }
      if (!transientFailure(state.cause, state.message)) return false;
      // A synchronously-gone identity blocker (lock absent or generation
      // replaced on disk) kicks a fresh attempt at once: neither the async
      // blocker-change snapshot nor the min-interval gate may hold it back.
      const observed = state.diagnostic?.lock === "identity/.lock" ? observeIdentityFence(options.request.root) : undefined;
      const gone = state.diagnostic?.lock === "identity/.lock" && (identityBlockerGone(options.request.root, state, observed)
        || observed !== undefined && failedFenceKey !== undefined && observed.key !== failedFenceKey);
      if (state.retryCondition === 'blocker-change') {
        if (!blockerChanged && !gone) {
          if (!changeCheckPending && nowNs()>=nextChangeCheckNs) {
            changeCheckPending=true;
            nextChangeCheckNs=nowNs()+500_000_000n;
            const checkAttempt=attemptId;
            void identityBlockerSnapshot(options.request.root,diagnosticKey,state.diagnostic?.reason.includes('process count limit')).then(key=>{
              if(checkAttempt!==attemptId)return;
              if(key===undefined)return;
              if(failedBlockerBytes===undefined)blockerChanged=true;else if(failedBlockerBytes!==key)blockerChanged=true;
            },()=>{if(checkAttempt===attemptId)blockerChanged=true;}).finally(()=>{changeCheckPending=false;});
          }
          return false;
        }
      }
      // At most one attempt per interval, so a hot-looping caller cannot spawn a worker per
      // call; within the interval the memoized failure is kept (returned by status()).
      // A gone blocker bypasses the gate: the wait it protected is over.
      if (!gone && Number((nowNs() - failedAtNs) / 1_000_000n) < retryMinIntervalMs) return false;
      blockerChanged=false;failedBlockerBytes=undefined;
      // One attempt at a time is guaranteed: we only enter from identity_failed, never pending.
      beginAttempt();
      return true;
      });
    },
    cancel(reason): void {
      cancelled = true;
      releaseFallbackOf(attemptId);
      preparation.abort();
      clearTimer();
      try {
        worker?.cancel(reason);
      } catch {
        /* best effort */
      }
      // Transport is gone: no activation may follow. Keep the last observable
      // state for any in-flight status read, but disarm the signer.
      liveSigner = undefined;
      settle();
    },
    signer(): H2ASendSigner | undefined {
      return liveSigner;
    }
  };
}
