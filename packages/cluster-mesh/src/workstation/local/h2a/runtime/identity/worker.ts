/**
 * L2 identity worker — the dedicated, non-detached child that resolves the
 * shared identity OFF the parent's MCP event loop.
 *
 * It receives ONE typed request over IPC, runs the canonical async resolution
 * (the same writer path as the CLI — `resolveLiveIdentityAsync`, whose only
 * append of a binding row is `reclaimOrMint*`), and returns ONE response. It
 * publishes NO presence, NO tool signature, NO wake, NO readiness ACK; those are
 * the parent's job after it validates the result. No PEM ever crosses IPC — only
 * paths, which the parent re-validates against the canonical key layout.
 *
 * It is argv-only (the request arrives over IPC), stdout is ignored (it must
 * never emit protocol traffic), and diagnostics go to stderr. A cancel makes it
 * stop starting any NEW transaction (cooperative); a transaction already entered
 * under a lock finishes so no half-written binding is left, and the lock is
 * released in the resolver's `finally`.
 */

import { resolveLiveIdentityAsync } from "./live.js";
import type { ResolveLiveIdentityInput } from "./live.js";
import { IDENTITY_WORKER_BACKOFF, identityWorkerBackoffDelayMs } from "./backoff.js";
import { LockCancelledError, LockTimeoutError, observeLocks } from "../local-files/locks.js";
import { IdentityLockBusyError, identityLockBusyMessage } from "../local-files/identity-fence.js";
import { RegistryReadInterruptedError } from "../local-files/store.js";
import type { IdentityPhase } from "../mcp/identity-state.js";
import { createMcpTrace, setActiveMcpTrace } from "../mcp/phase-trace.js";

interface ResolveRequest {
  readonly deadlineNs?:string;
  readonly attemptId?: string;
  readonly diagnosticKey?: string;
  readonly kind: "resolve_identity";
  readonly v: 1;
  readonly request: {
    readonly root: string;
    readonly host: string;
    readonly cwd: string;
    readonly explicitInstance?: string;
    readonly reclaimOnly?: boolean;
    readonly expectedInstance?: string;
    readonly name?: string;
    readonly scopes?: readonly string[];
    readonly declaredCapabilities?: readonly string[];
  };
  readonly budgetMs: number;
  /** Parent trace's attemptId so the child's L0 spans correlate (role=identity-child). */
  readonly traceAttemptId?: string;
}

type IdentityFailureCode =
  | "identity_timeout"
  | "identity_registry_read_interrupted"
  | "storage_readonly"
  | "storage_permission_denied"
  | "identity_worker_failed"
  | "identity_proof_failed"
  | "identity_storage_failed"
  | "session_open_failed"
  | "readiness_ack_failed";

function classify(err: unknown): { cause: IdentityFailureCode; message: string } {
  // Queueing behind a LIVE identity holder keeps its typed code and names the
  // holder, instead of collapsing into a bare "did not become ready" timeout.
  if (err instanceof IdentityLockBusyError) {
    return { cause: "identity_timeout", message: identityLockBusyMessage(err) };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof RegistryReadInterruptedError) return { cause: "identity_registry_read_interrupted", message };
  if (err instanceof LockCancelledError) {
    return { cause: "identity_timeout", message };
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EROFS") return { cause: "storage_readonly", message };
  if (code === "EACCES" || code === "EPERM") return { cause: "storage_permission_denied", message };
  if (err instanceof Error && err.cause === 'identity_storage_failed') return {cause:'identity_storage_failed',message};
  if (err instanceof Error && (err.name === "LockTimeoutError" || err.message === "mutation_lock_unavailable")) {
    return { cause: "identity_timeout", message };
  }
  // A generic durable-store write failure vs. an unexpected worker fault.
  if (code === "ENOSPC" || code === "EIO") return { cause: "identity_storage_failed", message };
  return { cause: "identity_worker_failed", message };
}

// IPC delivery is asynchronous: exiting right after process.send() can drop
// the final result under load ("identity worker exited without a result").
// Track the last send so the worker exits only once it has been flushed.
let lastSend: Promise<void> = Promise.resolve();
function send(message: unknown): void {
  lastSend = new Promise<void>((resolveSend) => {
    try {
      if (!process.send) { resolveSend(); return; }
      process.send(message, undefined, {}, () => resolveSend());
    } catch {
      /* the parent may have closed the channel; nothing more we can do */
      resolveSend();
    }
  });
}

const abort = new AbortController();
let handled = false;

process.on("message", (raw: unknown) => {
  const msg = raw as { kind?: string } | undefined;
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "cancel") {
    // Cooperative: stop before any NEW transaction. A transaction already under a
    // lock finishes; its `finally` releases the lock.
    abort.abort((msg as { reason?: string }).reason ?? "cancel");
    send({ kind: "cancel_ack", v: 1 });
    return;
  }
  if (msg.kind !== "resolve_identity" || handled) return;
  handled = true;
  const req = msg as ResolveRequest;
  // L0 (#249): relocate the identity/lock/registry instrumentation that used to
  // run on the parent. Installing a correlated `identity-child` trace (same
  // attemptId as the parent) makes resolveLiveIdentityAsync's provider/keys/
  // register/alias spans, the registry_read span, and the binding-lock spans
  // fire HERE (on the worker's stderr, which the parent forwards line by line),
  // instead of being silently lost when resolution moved off the parent loop.
  setActiveMcpTrace(
    createMcpTrace({
      role: "identity-child",
      ...(req.traceAttemptId !== undefined ? { attemptId: req.traceAttemptId } : {}),
      pid: process.pid
    })
  );
  const input: ResolveLiveIdentityInput = {
    root: req.request.root,
    host: req.request.host,
    cwd: req.request.cwd,
    ...(req.request.reclaimOnly ? { reclaimOnly: true } : {}),
    ...(req.request.expectedInstance ? { expectedInstance: req.request.expectedInstance } : {}),
    ...(req.request.explicitInstance !== undefined
      ? { explicitInstance: req.request.explicitInstance }
      : {}),
    ...(req.request.name !== undefined ? { name: req.request.name } : {}),
    ...(req.request.scopes !== undefined ? { scopes: req.request.scopes } : {}),
    ...(req.request.declaredCapabilities !== undefined
      ? { declaredCapabilities: req.request.declaredCapabilities }
      : {})
  };
  const budgetMs = Number.isFinite(req.budgetMs) && req.budgetMs >= 0 ? req.budgetMs : 20_000;
  const startNs = process.hrtime.bigint();
  const parentDeadline=req.deadlineNs && /^[0-9]{1,30}$/.test(req.deadlineNs)?BigInt(req.deadlineNs):undefined;
  const remainingMs = (): number =>
    Math.min(budgetMs - Number(process.hrtime.bigint() - startNs) / 1_000_000,
      parentDeadline===undefined ? Infinity : Number(parentDeadline-process.hrtime.bigint())/1_000_000);

  const cancellableDelay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (abort.signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      abort.signal.addEventListener("abort", onAbort, { once: true });
    });

  // Retry on CONTENTION (a live lock holder) until the budget, ceding the event
  // loop between attempts so an IPC cancel is honored; the parent's 20 s deadline
  // is authoritative. The delay between attempts grows exponentially with jitter
  // and the attempt count is bounded (see ./backoff.ts): a fixed 200 ms poll, once
  // per attached session, was what kept 19 workers at 88 % CPU while every one of
  // them queued on the same lock. A PERMANENT error (EROFS / EACCES / …) is NOT
  // retried — it is the failure. `reclaimOrMint*` stays the unique binding writer
  // across attempts; a contended attempt writes no binding (it releases the lock
  // first).
  // Shared across attempts: the mint candidate is generated once (no keypair
  // leak) and the expensive OUTSIDE-lock reads are parsed once (no re-parse of
  // the ~17 MB registry per retry under contention).
  const mintMemo: { value?: { instance: string; agentUuid: string } } = {};
  const prepCache: { prepared?: unknown } = {};
  let attempt = 0;
  let sequence = 0;
  // The last contention failure is what the bounded loop reports when it gives
  // up: rethrowing it keeps the typed busy code, the holder pid and its age
  // instead of degrading them into a bare "did not become ready".
  let lastContention: unknown;
  const resolveWithRetry = async () => {
    while (!abort.signal.aborted) {
      const budget = remainingMs();
      if (budget <= 0) throw lastContention ?? new LockTimeoutError("identity", undefined, budgetMs);
      if (attempt >= IDENTITY_WORKER_BACKOFF.maxAttempts) {
        throw lastContention ?? new LockTimeoutError("identity", undefined, budgetMs);
      }
      try {
        return await resolveLiveIdentityAsync(input, {
          signal: abort.signal,
          deadlineMs: budget,
          // Fail a contended registration fast so the identity lock is not held
          // through a long registry wait; the loop retries outside the section.
          registryLockTimeoutMs: 250,
          mintMemo,
          prepCache,
          attempt
          ,...(req.diagnosticKey && /^[0-9a-f]{64}$/.test(req.diagnosticKey) ? {diagnosticKey:Buffer.from(req.diagnosticKey,'hex')} : {}),
          onBlocker: (diagnostic,stabilityKey) => send({kind:'identity_observation',v:1,attemptId:req.attemptId ?? req.traceAttemptId ?? 'legacy-parent',sequence:++sequence,diagnostic,stabilityKey})
        });
      } catch (err) {
        if (abort.signal.aborted) throw err;
        const contention = err instanceof LockTimeoutError || (err instanceof Error && err.message === "mutation_lock_unavailable") || (err instanceof RegistryReadInterruptedError && attempt < 3);
        if (!contention || remainingMs() <= 0) throw err;
        lastContention = err;
        // Sleep on the holder: the backoff is the whole point, so this delay is
        // also the window in which an IPC cancel is observed.
        await cancellableDelay(identityWorkerBackoffDelayMs(attempt, Math.random()));
        attempt += 1;
      }
    }
    throw new LockCancelledError("identity", "cancelled");
  };

  let phase: IdentityPhase = 'worker';
  // Phase transitions only on REAL contention: a `wait` that follows a failed
  // acquisition attempt, and an `acquired` that resolves such a wait. An
  // uncontended acquisition (no preceding `wait` for that lock) never moves
  // the phase, so the sync staging fsync of a free lock cannot surface as
  // `registry_lock_wait` or overwrite a fence observation with `worker`.
  const contended = new Set<string>();
  const resolution = observeLocks(event => {
    if (event.event === 'wait') contended.add(event.lock);
    const next: IdentityPhase = event.event === 'wait'
      ? event.lock === 'registry' ? 'registry_lock_wait' : event.lock === 'identity' ? 'fence_wait' : phase
      : event.event === 'acquired' ? (contended.has(event.lock) ? 'worker' : phase) : phase;
    if (event.event === 'acquired') contended.delete(event.lock);
    if (next === phase) return;
    phase = next;
    send({ kind: 'identity_phase', v: 1, phase });
  }, async () => {
    if (req.attemptId !== undefined) { if (remainingMs() > 0) await new Promise<void>((resolve, reject) => { process.send!({ kind: "identity_started", v: 1 }, (sendError: Error | null) => sendError ? reject(sendError) : resolve()); }); if (remainingMs() <= 0) throw new LockTimeoutError("identity", undefined, budgetMs); send({ kind: "identity_admitted", v: 1 }); }
    return resolveWithRetry();
  });
  void resolution
    .then((identity) => {
      send({
        kind: "identity_resolved",
        v: 1,
        finishedNs: process.hrtime.bigint().toString(),
        identity: {
          instance: identity.instance,
          host: identity.host,
          ...(identity.workspace !== undefined ? { workspace: identity.workspace } : {}),
          ...(identity.name !== undefined ? { name: identity.name } : {}),
          action: identity.action,
          ...(identity.providerSessionId !== undefined
            ? { providerSessionId: identity.providerSessionId }
            : {}),
          ...(identity.providerSessionSource !== undefined
            ? { providerSessionSource: identity.providerSessionSource }
            : {}),
          // Paths only — the parent re-validates them against identityKeyPaths.
          privateKeyPath: identity.privateKeyPath ?? "",
          publicKeyPath: identity.publicKeyPath ?? "",
          ...(identity.migrationNotice !== undefined
            ? { migrationNotice: identity.migrationNotice }
            : {}),
          ...(identity.legacyInstance !== undefined
            ? { legacyInstance: identity.legacyInstance }
            : {}),
          // Only a locally-derived identity (no explicit --instance) may attest a
          // delegation; an explicit label never becomes an ownership attestation.
          delegationEligible: req.request.explicitInstance === undefined
        }
      });
    })
    .catch((err) => {
      const { cause, message } = classify(err);
      // The typed diagnostic travels with the error, never re-derived: the
      // crowded holder's pid and age are what makes `identity_lock_busy`
      // actionable by the parent (and at the MCP surface).
      const diagnostic=(err as {diagnostic?:unknown})?.diagnostic;
      const safeMessage=message.replaceAll(req.request.root,'<store-root>').replace(/\/(?:[^\s,;:]+\/)+[^\s,;:]+/g,'<path>');
      send({ kind: "identity_error", v: 1, cause, message:safeMessage, ...(diagnostic ? {diagnostic} : {}),
        ...(err instanceof IdentityLockBusyError ? { reasonCode: err.code, holderPid: err.holderPid, holderAgeMs: err.holderAgeMs } : {}) });
    })
    .finally(() => {
      // The worker's whole job is one resolution; exit so no orphan lingers to
      // start another transaction. Give the IPC a tick to flush.
      void Promise.race([lastSend, new Promise<void>((resolveWait) => { setTimeout(resolveWait, 2_000).unref?.(); })])
        .then(() => { setTimeout(() => process.exit(0), 10).unref?.(); });
    });
});

// If the parent's channel closes before a result, exit rather than linger.
process.on("disconnect", () => {
  abort.abort("disconnect");
  setTimeout(() => process.exit(0), 50).unref?.();
});

/**
 * The central that forked this worker is the ONLY thing that ever waits for it.
 * A channel event cannot cover every way that central can disappear: a parent
 * killed mid-flight, a central blocked in synchronous work that never processes
 * the channel, or a worker holding another live handle so the loop never drains.
 * None of those emit anything this process can act on, and a reparented worker
 * would sit inside the dead central's systemd scope forever, holding a full V8
 * heap. So the pid is re-read periodically: a changed getppid (reparented to
 * init or the user manager) or an unreachable parent means the worker is an
 * orphan, and it leaves at once. Overridable for tests only.
 */
const PARENT_CHECK_MS = 1_000;
// How long a cancelled resolution gets to finish its `finally` blocks and let
// the locks go. Well inside the parent's own deadline, and only a backstop.
const PARENT_GONE_GRACE_MS = 1_000;
const parentPid = process.ppid;
function parentGone(): boolean {
  if (process.ppid !== parentPid) return true;
  try {
    process.kill(parentPid, 0);
    return false;
  } catch (err) {
    // EPERM: the pid exists and is not ours to signal any more — not an orphan.
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}
const parentCheck = setInterval(() => {
  if (!parentGone()) return;
  abort.abort("parent_gone");
  // Unref'd: this timer must never keep a finished worker alive by itself.
  process.stderr.write("identity worker: parent gone, exiting\n");
  // Nothing is under a lock: the exit is immediate. A resolution already
  // running is cancelled cooperatively — its `finally` must release
  // `identity/.lock` and `registry/.lock` before this process goes away, so the
  // exit is only a bounded backstop for a transaction that never yields.
  if (!handled) process.exit(0);
  setTimeout(() => process.exit(0), PARENT_GONE_GRACE_MS).unref?.();
}, PARENT_CHECK_MS);
parentCheck.unref?.();

// A worker is spawned for ONE request. One spawned for a session whose identity
// is never requested (or whose request never lands) must not idle holding a
// process, a runtime and a live IPC channel: exit once no request is pending.
// The parent sends its request synchronously after fork, so this window only
// has to absorb channel/startup latency.
const IDLE_EXIT_MS = 2_000;
setTimeout(() => {
  if (handled) return;
  send({ kind: "identity_idle_exit", v: 1, reason: `no identity request within ${IDLE_EXIT_MS} ms` });
  void Promise.race([lastSend, new Promise<void>((resolveWait) => { setTimeout(resolveWait, 500).unref?.(); })])
    .then(() => process.exit(0));
}, IDLE_EXIT_MS).unref?.();
