import {
  currentExecution,
  withPresenceMutation,
  withPresenceMutationAsync,
  withWriterMutation,
  withWriterMutationAsync
} from '../handover/mutation.js';
import { execFileSync } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";

import {
  H2A_SESSION_DEFAULT_EXPIRY_MS,
  H2A_SESSION_STATES,
  H2A_WORK_STATUSES,
  isH2ASession,
  pickFreshSessions,
  type H2ALaunchContext,
  type H2ASession,
  type H2ASessionState,
  type H2AWorkStatus
} from "../../session.js";

import {
  canonicalAddress,
  localStorePaths,
  presenceFile,
  type LocalStorePaths
} from "./paths.js";
import { observeProcess } from "../handover/admission.js";
import { withLockSync } from "./locks.js";
import { sweepOrphanFiles } from "./orphan-gc.js";
import { randomBytes } from "node:crypto";
import { listRecipientHints, rememberRecipient } from "./recipient-hints.js";

// Concurrent session opens share this lock even for unrelated rows. Claims still fail fast.
const PRESENCE_GOVERNANCE_WAIT_MS = 250;
export function withGovernanceLock<T>(root: string, fn: () => T, timeoutMs = 0): T {
  const directory = join(realpathSync(root), "governance");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (realpathSync(directory) !== directory) throw new Error("invalid-governance-directory");
  return withLockSync(join(directory, ".lock"), fn, { timeoutMs, pollMs: 5 });
}

export interface PresenceWriteResult {
  /** Absolute path of the presence file on disk. */
  readonly path: string;
}

export class SessionSealRetryError extends Error {
  readonly code = "session_seal_unavailable";
  readonly retryable = true;

  constructor() {
    super("Could not preserve the session seal. Retry the session open.");
  }
}

/**
 * Reports which writer lock a presence update took or was refused, as it
 * happens. `nonBlocking` answers a refusal with "nothing to do", which a
 * heartbeat cannot tell apart from a fresh row; this is how it can.
 */
export type PresenceLockAttempt = (
  lock: "presence" | "mutation",
  outcome: "taken" | "refused"
) => void;

function ensurePresenceDir(paths: LocalStorePaths): void {
  mkdirSync(paths.presence, { recursive: true });
}

/**
 * The kernel boot id (`/proc/sys/kernel/random/boot_id`), i.e. the epoch this
 * process's pid belongs to. Undefined off-Linux or on any read failure: an
 * absent stamp must stay distinguishable from a value, so readers keep their
 * heartbeat rule rather than treating the record as dead.
 */
export function readKernelBootId(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** The kernel writes boot ids (and every writer here copies them verbatim) as
 * 8-4-4-4-12 lowercase hex digits; anything else proves nothing. */
const WELL_FORMED_BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isWellFormedBootId(value: unknown): value is string {
  return typeof value === "string" && WELL_FORMED_BOOT_ID_RE.test(value);
}

/**
 * True when a record names a boot that is not `current`. Both sides must be
 * known and well-formed: an unknown reader epoch or a malformed stamp proves
 * nothing, so the caller keeps its older rule instead of guessing death.
 */
function recordedUnderAnotherBoot(
  recorded: string | undefined,
  current: string | undefined,
): boolean {
  if (!isWellFormedBootId(recorded) || !isWellFormedBootId(current)) return false;
  return recorded !== current;
}

/** System boot time in ms epoch (now minus `/proc/uptime`); undefined when the
 * reader cannot prove it, which keeps the timestamp fallback out of force. */
function readBootTimeMs(): number | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const seconds = Number(readFileSync("/proc/uptime", "utf8").trim().split(/\s+/)[0]);
    return Number.isFinite(seconds) && seconds > 0 ? Date.now() - seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Atomically write a session's presence file under `<root>/.h2a/presence/`.
 * Uses a temp file + rename so concurrent readers always see a complete
 * JSON document (the session owns its own file, so writer contention is
 * not expected, but we keep the rename anyway for partial-write safety).
 */
type PersistedPresence = PresenceWriteResult & { persistedSession: H2ASession };

function writePresenceUnfenced(root: string, session: H2ASession, existing: H2ASession, canRenewWithoutGovernance: boolean): PersistedPresence | undefined;
function writePresenceUnfenced(root: string, session: H2ASession): PersistedPresence;
function writePresenceUnfenced(
  root: string,
  session: H2ASession,
  existing?: H2ASession,
  canRenewWithoutGovernance = false
): PersistedPresence | undefined {
  if (!isH2ASession(session)) {
    throw new TypeError("writePresence: argument is not a valid H2ASession");
  }
  const persistedSession: H2ASession = {
    ...session,
    // Stamped HERE, at every write, so the record always names the boot its
    // `pid` belongs to: a later reader treats a foreign boot id as proof the
    // process ended (a reboot, an OOM kill), never as liveness by recycled pid.
    // Mirrored records keep the origin's value: their pid is remote.
    ...(session.mirroredAt === undefined
      ? (() => {
          const bootId = readKernelBootId();
          // B8: stamp the process start time beside bootId when absent, so a
          // live legacy row heals at its next heartbeat. A present value is
          // never overwritten; mirrored rows keep the origin's stamp. Only the
          // row's own process vouches for itself: another writer (keepalive
          // refreshing a dead row whose pid was reused) must never stamp it.
          const startTime = session.pid !== undefined && session.pid === process.pid && session.startTime === undefined
            ? readProcFrame(session.pid, true)?.startTime
            : undefined;
          return {
            ...(bootId === undefined ? {} : { bootId }),
            ...(startTime === undefined ? {} : { startTime }),
          };
        })()
      : {}),
    ...(session.launchContext === undefined
      ? {}
      : {
          launchContext: {
            ...session.launchContext,
            resumeCommand:
              session.launchContext.resumeCommand ?? session.launchContext.command
          }
        })
  };
  const paths = localStorePaths(root);
  ensurePresenceDir(paths);
  const finalPath = presenceFile(paths, session.sessionId);
  // Classify the bytes we will publish: stamping a boot or normalizing a
  // launch context can turn a timestamp patch into a governance write.
  // Managed claim validation and deletes already share the presence lock.
  // An unmanaged store needs governance exclusion even for a heartbeat.
  const heartbeatOnly = canRenewWithoutGovernance && existing !== undefined &&
    isDeepStrictEqual(presenceWithoutLiveness(existing), presenceWithoutLiveness(persistedSession));
  const tmpPath = `${finalPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  const fd = openSync(tmpPath, "wx");
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(persistedSession, null, 2)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    // An update never recreates its target: a superseding owner may have deleted
    // the row during our lock wait. Only ENOENT confirms absence; other errors throw.
    const publish = () => {
      if (existing) {
        try { lstatSync(finalPath); } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw err;
        }
      }
      renameSync(tmpPath, finalPath);
      return true;
    };
    const renamed = heartbeatOnly ? publish() : withGovernanceLock(root, publish, PRESENCE_GOVERNANCE_WAIT_MS);
    if (!renamed) return undefined;
    // Keep addressing evidence independently of TTL, explicit close and reap.
    // Best-effort only: a failed hint must not prevent activation or heartbeat.
    rememberRecipient(root, session);
  } finally {
    // Includes serialization, write, close and rename failures. Never leave
    // our own partial publication behind for a future GC pass.
    try { unlinkSync(tmpPath); } catch { /* already renamed or best-effort */ }
  }
  return { path: finalPath, persistedSession };
}

function presenceWithoutLiveness({ heartbeatAt, lastMcpActivityAt, ...rest }: H2ASession) {
  return rest;
}

/** Read a presence file by session id. Returns undefined if absent or malformed. */
export function readPresence(
  root: string,
  sessionId: string
): H2ASession | undefined {
  const paths = localStorePaths(root);
  const file = presenceFile(paths, sessionId);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (raw.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!isH2ASession(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Delete a presence file. Idempotent: missing file is not an error.
 */
 function deletePresenceUnfenced(root: string, sessionId: string): void {
  const paths = localStorePaths(root);
  const file = presenceFile(paths, sessionId);
  // Preserve pre-upgrade publications too, before close or the janitor removes
  // their only addressing evidence. This never keeps the session live.
  const session = readPresence(root, sessionId);
  if (session) rememberRecipient(root, session);
  try {
    withGovernanceLock(root, () => unlinkSync(file), PRESENCE_GOVERNANCE_WAIT_MS);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

/** Re-read under mutation exclusion; a janitor snapshot is never delete authority. */
function deletePresenceIfCurrent(root: string, expected: H2ASession): boolean {
  return withWriterMutation(root, 'presence-janitor', () => {
    const current = readPresence(root, expected.sessionId);
    if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
    deletePresenceUnfenced(root, expected.sessionId);
    return true;
  }, { bothLocks: true });
}

export async function deletePresenceIfCurrentAsync(
  root: string,
  expected: H2ASession,
  options?: { timeoutMs?: number; nonBlocking?: boolean }
): Promise<boolean> {
  return withWriterMutationAsync(root, 'presence-janitor', () => {
    const current = readPresence(root, expected.sessionId);
    if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
    deletePresenceUnfenced(root, expected.sessionId);
    return true;
  }, { ...options, bothLocks: true });
}

export interface ListPresenceOptions {
  /** Reference instant; defaults to Date.now(). */
  readonly now?: number;
  /** Expiry window in ms; defaults to H2A_SESSION_DEFAULT_EXPIRY_MS. */
  readonly expiryMs?: number;
  /** Include expired sessions (default false). */
  readonly includeExpired?: boolean;
  /** Collect orphan temporary files (default true). Never deletes published presence. */
  readonly sweep?: boolean;
  /**
   * Kernel boot id the READER runs under (`readBootId`). undefined → read here,
   * once per pass. A record written under another boot describes a process that
   * cannot be running now (a reboot, an OOM kill before it), so it is dropped
   * even when its pid was recycled by an unrelated process. Explicit `null`
   * disables the proof (tests of the pre-boot rules, non-Linux hosts).
   */
  readonly bootId?: string | null | undefined;
  /** System boot time in ms epoch (`readBootTimeMs`); same semantics as `bootId`. */
  readonly bootTimeMs?: number | null | undefined;
}

export interface ListPresenceResult {
  readonly sessions: H2ASession[];
  readonly warnings: string[];
}

/** The epoch ONE presence pass judges records against (resolved once). */
interface PresenceEpoch {
  readonly bootId: string | undefined;
  readonly bootTimeMs: number | undefined;
}

function resolvePresenceEpoch(options: ListPresenceOptions): PresenceEpoch {
  const bootId = options.bootId === undefined ? readKernelBootId() : options.bootId ?? undefined;
  const bootTimeMs =
    options.bootTimeMs === undefined ? readBootTimeMs() : options.bootTimeMs ?? undefined;
  return { bootId, bootTimeMs };
}

/**
 * True when a presence record was written by a process that ended before this
 * boot. Two proofs, strongest first:
 *  - the record's `bootId` (stamped by `writePresence` at every write) differs
 *    from the reader's — a recycled pid cannot revive it;
 *  - the record carries no `bootId` (written before this field shipped): its
 *    last liveness evidence (`heartbeatAt`, else `startedAt`) predates the
 *    machine boot, so the process it names ended at the reboot.
 *
 * A MIRRORED record (`mirroredAt`) is exempt: its `pid` and its stamps are the
 * ORIGIN's, judged by the origin's clock and boot, and its freshness is its
 * heartbeat, exactly as before.
 */
export function presenceFromAnotherBoot(
  session: H2ASession,
  epoch: PresenceEpoch = resolvePresenceEpoch({}),
): boolean {
  if (session.mirroredAt !== undefined) return false;
  if (session.bootId !== undefined) {
    return isWellFormedBootId(session.bootId) && recordedUnderAnotherBoot(session.bootId, epoch.bootId);
  }
  const bootTimeMs = epoch.bootTimeMs;
  if (bootTimeMs === undefined || bootTimeMs <= 0) return false;
  const observed = Date.parse(session.heartbeatAt ?? "") || Date.parse(session.startedAt ?? "");
  if (Number.isNaN(observed) || observed === 0) return false;
  return observed < bootTimeMs;
}

/**
 * Read all presence files under `<root>/.h2a/presence/`, filter out malformed
 * files, and (by default) drop sessions whose heartbeat is older than
 * `expiryMs`. Only orphan temporary files are collected as a side-effect.
 * Published files are owned by their writer: unlinking an expired/malformed
 * snapshot by path can delete a heartbeat atomically published after the read.
 * Even a final stat/read check leaves that race open; filter without unlinking.
 */
export function listPresenceWithDiagnostics(
  root: string,
  options: ListPresenceOptions = {}
): ListPresenceResult {
  const paths = localStorePaths(root);
  const warnings: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(paths.presence);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { sessions: [], warnings };
    }
    throw err;
  }
  const now = options.now ?? Date.now();
  if (options.sweep !== false) sweepOrphanFiles(paths.presence, "presence", now);
  const expiryMs = options.expiryMs ?? H2A_SESSION_DEFAULT_EXPIRY_MS;
  const rawEpoch = resolvePresenceEpoch(options);
  const epoch: PresenceEpoch =
    options.bootTimeMs === undefined && options.now !== undefined &&
    rawEpoch.bootTimeMs !== undefined && options.now < rawEpoch.bootTimeMs
      ? { bootId: rawEpoch.bootId, bootTimeMs: undefined }
      : rawEpoch;
  const all: H2ASession[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const sid = entry.slice(0, -".json".length);
    const session = readPresence(root, sid);
    if (!session) {
      warnings.push(`presence ${entry} is malformed or unreadable`);
      continue;
    }
    // A record of a previous boot describes a process that ended at (or
    // before) the reboot. It is CLOSED: it stays out of every live listing.
    if (presenceFromAnotherBoot(session, epoch)) continue;
    all.push(session);
  }
  if (options.includeExpired) return { sessions: all, warnings };
  const fresh = pickFreshSessions(all, { now, expiryMs });
  return { sessions: fresh, warnings };
}

export function listPresence(
  root: string,
  options: ListPresenceOptions = {},
): H2ASession[] {
  return listPresenceWithDiagnostics(root, options).sessions;
}

/** Match presence against the calling process's local terminal ancestry. */
export function localSessionOwner(env: NodeJS.ProcessEnv): (session: H2ASession) => boolean {
  const ancestors = new Set<number>();
  for (let pid = process.ppid; pid > 1 && !ancestors.has(pid);) {
    ancestors.add(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch { break; }
  }
  const pane = env.TMUX_PANE;
  let panePid: number | undefined;
  if (pane && /^%\d+$/.test(pane)) {
    try {
      panePid = Number(execFileSync("tmux", ["display-message", "-p", "-t", pane, "#{pane_pid}"],
        { encoding: "utf8", timeout: 250, env, stdio: ["ignore", "pipe", "ignore"] }).trim());
    } catch { /* Fail closed if the pane cannot be resolved. */ }
  }
  return session => {
    if (session.mirroredAt !== undefined) return false;
    const nativePid = session.launchContext?.nativePty?.cliPid;
    if (nativePid !== undefined) return ancestors.has(nativePid);
    return panePid !== undefined && ancestors.has(panePid) && session.launchContext?.tmux?.pane === pane;
  };
}

export function listRecipientEvidence(root: string) {
  return [...listRecipientHints(root), ...listPresence(root, { includeExpired: true, sweep: false })];
}

/**
 * Fresh mirrored records carry remote PIDs. Probe only local owners.
 *
 * A record of a PREVIOUS boot has no live owner whatever `kill(pid, 0)` says:
 * the pid it names belongs to an epoch that ended, and a recycled pid would
 * otherwise make a dead session read as live. Mirrored records keep their
 * historical answer (their pid is the origin's).
 */
export function hasLivePresenceOwner(
  session: H2ASession,
  options: Pick<ListPresenceOptions, "bootId" | "bootTimeMs"> = {},
  pidAlive = defaultPidAlive,
): boolean {
  const cliPid = session.launchContext?.nativePty?.cliPid;
  if (session.mirroredAt !== undefined) return true;
  if (presenceFromAnotherBoot(session, resolvePresenceEpoch(options))) return false;
  return session.pid !== undefined && Number.isSafeInteger(session.pid) && pidAlive(session.pid) &&
    (cliPid === undefined || pidAlive(cliPid));
}

/**
 * Read, patch and publish an existing session inside the caller's writer turn.
 */
 function updatePresenceUnfenced(
  root: string,
  sessionId: string,
  patch: {
    heartbeatAt?: string;
    state?: H2ASessionState;
    workStatus?: H2AWorkStatus;
    launchContext?: H2ALaunchContext;
    lastMcpActivityAt?: string;
    /**
     * Display name (spec 2026-07-25-h2a-lane-addressing §D1b). Mutable at
     * runtime so a host-native rename converges into presence within one
     * heartbeat instead of staying stale until the host reconnects. UX only —
     * the routing key is the frozen `instance` handle, which never moves.
     * Pass only a non-empty value; omit to keep the current name.
     */
    name?: string;
  },
  canRenewWithoutGovernance: boolean
): H2ASession | undefined {
  const existing = readPresence(root, sessionId);
  if (!existing) return undefined;
  if (
    patch.state !== undefined &&
    !H2A_SESSION_STATES.includes(patch.state)
  ) {
    throw new TypeError(`updatePresence: unknown session state "${patch.state}"`);
  }
  if (
    patch.workStatus !== undefined &&
    !H2A_WORK_STATUSES.includes(patch.workStatus)
  ) {
    throw new TypeError(`updatePresence: unknown work status "${patch.workStatus}"`);
  }
  const next: H2ASession = {
    ...existing,
    ...(patch.heartbeatAt ? { heartbeatAt: patch.heartbeatAt } : {}),
    ...(patch.state ? { state: patch.state } : {}),
    ...(patch.workStatus ? { workStatus: patch.workStatus } : {}),
    ...(patch.launchContext ? { launchContext: patch.launchContext } : {}),
    ...(patch.lastMcpActivityAt
      ? { lastMcpActivityAt: patch.lastMcpActivityAt }
      : {}),
    // Empty-string guard: never blank out a name that is already correct.
    ...(patch.name ? { name: patch.name } : {})
  };
  return writePresenceUnfenced(root, next, existing, canRenewWithoutGovernance && patch.state === undefined)?.persistedSession;
}

/**
 * Default liveness probe: signal-0 to `pid`. `EPERM` means the process exists
 * but we lack permission (alive); `ESRCH` means no such process (dead).
 */
function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Reap presence files for the SAME `instance` whose owning process is provably
 * dead — the "false-live" left behind when a host (Claude Code / Codex) drops
 * the MCP stdio connection WITHOUT signalling the child: the process lingered
 * and its blind heartbeat kept the presence "live", so peers kept routing to an
 * agent that could no longer answer. A fresh `mcp-serve` boot calls this at
 * auto-open to clear the stale presence of a previous connection of the SAME
 * agent.
 *
 * Reaps an entry iff ALL hold:
 *  - same `instance` (an instance never migrates machines — it is keyed on the
 *    provider conversation — so the local pid probe is valid);
 *  - a DIFFERENT `sessionId` than `keepSessionId` (never reap the caller);
 *  - a numeric `pid` that `isAlive` reports dead.
 *
 * Best-effort: never throws. `isAlive` is injectable for deterministic tests.
 *
 * @returns the sessionIds that were reaped.
 */
export function reapDeadInstancePresence(
  root: string,
  instance: string,
  keepSessionId: string,
  isAlive: (pid: number) => boolean = defaultPidAlive,
  dryRun = false
): string[] {
  let all: H2ASession[];
  try {
    all = listPresence(root, { includeExpired: true });
  } catch {
    return [];
  }
  const reaped: string[] = [];
  for (const session of all) {
    if (session.instance !== instance) continue;
    if (session.sessionId === keepSessionId) continue;
    const pid = (session as { pid?: number }).pid;
    if (typeof pid !== "number") continue;
    if (isAlive(pid)) continue;
    try {
      if (dryRun || deletePresenceIfCurrent(root, session)) reaped.push(session.sessionId);
    } catch {
      // best-effort: a delete race is harmless (another booter reaped it)
    }
  }
  return reaped;
}

/**
 * Host-wide janitor: reap EVERY presence file whose owning process is provably
 * dead, regardless of instance. The safest possible reap — a dead process
 * cannot own a live session — but it assumes presence pids are local to this
 * machine (true for a single-host bus). On a bus shared across machines, scope
 * with `reapDeadInstancePresence` instead, since a remote pid would read as
 * dead here. Best-effort: never throws. `isAlive` is injectable for tests.
 *
 * @returns the reaped sessionIds (and, for reporting, their instances).
 */
export function reapAllDeadPresence(
  root: string,
  isAlive: (pid: number) => boolean = defaultPidAlive,
  dryRun = false
): Array<{ sessionId: string; instance: string; pid: number }> {
  let all: H2ASession[];
  try {
    all = listPresence(root, { includeExpired: true });
  } catch {
    return [];
  }
  const reaped: Array<{ sessionId: string; instance: string; pid: number }> = [];
  for (const session of all) {
    const pid = (session as { pid?: number }).pid;
    if (typeof pid !== "number") continue;
    if (isAlive(pid)) continue;
    try {
      if (dryRun || deletePresenceIfCurrent(root, session)) reaped.push({ sessionId: session.sessionId, instance: session.instance, pid });
    } catch {
      // best-effort
    }
  }
  return reaped;
}

type ReapedPresence = { sessionId: string; instance: string; pid: number };
export type PresenceJanitorOptions = {
  limit?: number;
  budgetMs?: number;
  periodMs?: number;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  /** Reader epoch (see ListPresenceOptions); `null` disables the previous-boot proof. */
  bootId?: string | null | undefined;
  bootTimeMs?: number | null | undefined;
};

/**
 * One bounded janitor slice: examines at most `limit` (default 50) presence
 * files after the `after` cursor and deletes the dead-pid ones under ONE lock
 * (the reapers above spawn two flocks per file), for at most `budgetMs` (default
 * 25: a delete rescans the recipient hints). `next` is set while files remain. */
export async function reapDeadPresenceBatch(
  root: string,
  options: PresenceJanitorOptions & { readonly after?: string | undefined } = {}
): Promise<{ reaped: ReapedPresence[]; next?: string }> {
  const { limit = 50, budgetMs = 25, after, isAlive = defaultPidAlive } = options;
  const reaped: ReapedPresence[] = [];
  let ids: string[];
  let cut: string | undefined; // last file handled when the time budget ends the slice early
  try {
    ids = readdirSync(localStorePaths(root).presence).filter((e) => e.endsWith(".json")).map((e) => e.slice(0, -5)).sort();
  } catch {
    return { reaped };
  }
  const start = after === undefined ? 0 : ids.findIndex((id) => id > after);
  const slice = start < 0 ? [] : ids.slice(start, start + limit);
  const epoch = resolvePresenceEpoch({
    ...(options.bootId !== undefined ? { bootId: options.bootId } : {}),
    ...(options.bootTimeMs !== undefined ? { bootTimeMs: options.bootTimeMs } : {}),
  });
  const dead = slice.flatMap((id) => {
    const session = readPresence(root, id);
    const pid = (session as { pid?: number } | undefined)?.pid;
    if (!session) return [];
    // A mirrored presence carries a REMOTE pid: never probe it locally.
    if (session.mirroredAt !== undefined) return [];
    // A record of a previous boot is dead even when its pid was recycled by a
    // live process: `isAlive` would otherwise keep it forever.
    if (presenceFromAnotherBoot(session, epoch)) {
      return typeof pid === "number" ? [{ id, session, pid }] : [];
    }
    return typeof pid === "number" && !isAlive(pid) ? [{ id, session, pid }] : [];
  });
  try {
    if (dead.length > 0) await withWriterMutationAsync(root, 'presence-janitor', () => {
      const deadline = performance.now() + budgetMs;
      for (const [index, { session, pid }] of dead.entries()) {
        if (index > 0 && performance.now() > deadline) return void (cut = dead[index - 1]!.id);
        // Re-read under exclusion: the snapshot is never delete authority.
        if (JSON.stringify(readPresence(root, session.sessionId)) !== JSON.stringify(session)) continue;
        deletePresenceUnfenced(root, session.sessionId);
        reaped.push({ sessionId: session.sessionId, instance: session.instance, pid });
      }
    }, { timeoutMs: 2000, bothLocks: true });
  } catch { /* best-effort: lock busy or admission closed; the next pass retries */ }
  const next = cut ?? (start + limit < ids.length ? slice[slice.length - 1] : undefined);
  return { reaped, ...(next !== undefined ? { next } : {}) };
}

/**
 * One full pass in bounded slices, yielding to the event loop between them.
 * Single runner per host: an atomic claim file per period slot (a dotfile no
 * lister reads). Returns undefined when another runner holds the slot.
 */
export async function runPresenceJanitorPass(root: string, options: PresenceJanitorOptions = {}): Promise<number | undefined> {
  const dir = localStorePaths(root).presence;
  const claim = `.janitor-${Math.floor((options.now?.() ?? Date.now()) / (options.periodMs ?? 600_000))}`;
  try {
    writeFileSync(join(dir, claim), `${process.pid}\n`, { flag: "wx" });
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".janitor-") && name !== claim) unlinkSync(join(dir, name));
    }
  } catch {
    return undefined; // slot already claimed, or no presence directory
  }
  let total = 0;
  for (let after: string | undefined, first = true; first || after !== undefined; first = false) {
    if (!first) await new Promise((resume) => setImmediate(resume));
    const batch = await reapDeadPresenceBatch(root, { ...options, after });
    total += batch.reaped.length;
    after = batch.next;
  }
  return total;
}

const presenceJanitors = new Set<string>();
/** Automatic janitor, once per root and process: first pass 30 s after boot, then every 10 min. */
export function startPresenceJanitor(root: string, options: PresenceJanitorOptions = {}): () => void {
  const key = resolve(root);
  if (presenceJanitors.has(key)) return () => {};
  presenceJanitors.add(key);
  const pass = () => void runPresenceJanitorPass(root, options).catch(() => undefined);
  const timers = [setTimeout(pass, 30_000), setInterval(pass, options.periodMs ?? 600_000)];
  for (const timer of timers) timer.unref();
  return () => {
    for (const timer of timers) clearTimeout(timer);
    presenceJanitors.delete(key);
  };
}

export async function reapDeadInstancePresenceAsync(
  root: string,
  instance: string,
  keepSessionId: string,
  isAlive: (pid: number) => boolean = defaultPidAlive
): Promise<string[]> {
  let all: H2ASession[];
  try {
    all = listPresence(root, { includeExpired: true });
  } catch {
    return [];
  }
  const reaped: string[] = [];
  for (const session of all) {
    if (session.instance !== instance) continue;
    if (session.sessionId === keepSessionId) continue;
    const pid = (session as { pid?: number }).pid;
    if (typeof pid !== "number") continue;
    if (isAlive(pid)) continue;
    try {
      if (await deletePresenceIfCurrentAsync(root, session)) reaped.push(session.sessionId);
    } catch {
      // best-effort: a delete race is harmless (another booter reaped it)
    }
  }
  return reaped;
}

export function writePresence(root: string, session: H2ASession): PresenceWriteResult {
  return withPresenceMutation(root, session.sessionId, session.instance, () => ({ path: writePresenceUnfenced(root, session).path }));
}

/** True when two rows name the same agent in the same workspace (canonical). */
export function sameInstanceWorkspace(left: H2ASession, right: H2ASession): boolean {
  const [leftId, rightId] = [left.workspace?.id, right.workspace?.id];
  return canonicalAddress(left.instance) === canonicalAddress(right.instance) &&
    (leftId === undefined || rightId === undefined ? leftId === rightId : canonicalAddress(leftId) === canonicalAddress(rightId));
}

export interface SupersedingWriteResult extends PresenceWriteResult {
  readonly superseded: readonly string[];
  readonly publishedSession?: H2ASession;
  readonly winner?: { row: H2ASession; birth: number };
  /** SessionId of a competing row owned by another LIVE process: nothing was written or deleted. */
  readonly liveConflict?: string;
}

/** `{ ppid, startTime }` of a live pid, or undefined when /proc cannot answer. */
export function readProcFrame(pid: number, strict = false): { ppid: number; startTime: number } | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/); // [0]=state, [1]=ppid, [19]=starttime
    const [ppid, startTime] = [Number(fields[1]), Number(fields[19])];
    if (strict && (!/^[RSDTtI]$/.test(fields[0]) || startTime <= 0)) return undefined;
    return Number.isInteger(ppid) && ppid > 0 && Number.isSafeInteger(startTime) ? { ppid, startTime } : undefined;
  } catch { return undefined; }
}

/** Pin the wrapper topology at arm time. Only the locked refusal can confirm a replacement. */
export function nativeReaderProof(root: string, reader: H2ASession, expiryMs: number) {
  const pty = reader.launchContext?.nativePty;
  const cliPid = pty?.cliPid;
  const boot = readKernelBootId();
  const self = readProcFrame(process.pid, true);
  const cli = cliPid && readProcFrame(cliPid, true);
  const wrapper = self && readProcFrame(self.ppid, true);
  if (!self || !cli || !wrapper || !cliPid || !pty || !isWellFormedBootId(boot) ||
      reader.pid !== process.pid || cliPid === reader.pid || cli.ppid !== self.ppid || self.ppid <= 1 ||
      !reader.host || !reader.workspace?.id.trim() || !reader.workspace.path || !isAbsolute(reader.workspace.path) ||
      (reader.startTime !== undefined && reader.startTime !== self.startTime)) return;
  const workspace = reader.workspace.path;
  const path = realpathSync(workspace);
  const host = reader.host.toLowerCase();
  const valid = (row: H2ASession, birth: number) => {
    const terminal = row.launchContext?.nativePty;
    const age = Date.now() - Date.parse(row.heartbeatAt);
    return row.mirroredAt === undefined && row.state === "live" && row.bootId === boot &&
      age >= 0 && age <= Math.min(expiryMs, H2A_SESSION_DEFAULT_EXPIRY_MS) && row.host?.toLowerCase() === host &&
      row.workspace?.path && isAbsolute(row.workspace.path) && realpathSync(row.workspace.path) === path &&
      terminal?.session === pty.session && terminal.cliPid === cliPid && hasLivePresenceOwner(row) &&
      (row.startTime === undefined || row.startTime === birth);
  };
  let observed: SupersedingWriteResult["winner"];
  let confirmed = false;
  return (winner?: SupersedingWriteResult["winner"]) => {
    const agent = readProcFrame(cliPid, true);
    const me = readProcFrame(process.pid, true);
    if (agent?.ppid !== self.ppid || agent.startTime !== cli.startTime || me?.ppid !== self.ppid ||
        me.startTime !== self.startTime || readProcFrame(self.ppid, true)?.startTime !== wrapper.startTime ||
        readKernelBootId() !== boot || realpathSync(workspace) !== path) return false;
    if (winner && !confirmed) {
      if (!valid(winner.row, winner.birth)) return false;
      confirmed = true;
    }
    const { sessions, warnings } = listPresenceWithDiagnostics(root, { includeExpired: true, sweep: false });
    const rows = sessions.filter(row => sameInstanceWorkspace(row, reader));
    if (warnings.length || rows.length !== 1) return false;
    const [candidate] = rows;
    const row = readPresence(root, candidate.sessionId);
    if (!row || row.sessionId !== candidate.sessionId || !sameInstanceWorkspace(row, reader)) return false;
    const pid = row.pid;
    const frame = pid && readProcFrame(pid, true);
    if (!pid || !frame || !valid(row, frame.startTime)) return false;
    if (row.sessionId === reader.sessionId) return !winner && !observed && pid === reader.pid;
    let ancestor = frame.ppid;
    for (let hop = 1; ancestor > 1 && ancestor !== cliPid && hop < 32; hop++)
      ancestor = readProcFrame(ancestor, true)?.ppid ?? 0;
    if (ancestor !== cliPid || pid === cliPid) return false;
    // Row loss can precede retirement. Pin what we saw but wait for the locked result.
    observed ??= { row, birth: frame.startTime };
    const matches = (pin: NonNullable<typeof observed>) => pin.row.sessionId === row.sessionId &&
      pin.row.pid === pid && pin.birth === frame.startTime && pin.row.startedAt === row.startedAt;
    if (!matches(observed)) return false;
    return winner ? matches(winner) : "waiting" as const;
  };
}

/** A `/proc/<pid>/<name>` field, or "" when unreadable (fail closed upstream). */
function readProcFile(pid: number, name: "cmdline" | "comm"): string {
  try { return readFileSync(`/proc/${pid}/${name}`, "utf8"); } catch { return ""; }
}

/** The live process that OWNS an attachment: its parent, or one hop further up
 * over the central bridge shim relay. A session manager or init parents
 * unrelated processes, so sharing it proves nothing. */
function hostParent(pid: number): { pid: number; startTime: number } | undefined {
  const self = readProcFrame(pid);
  if (self === undefined || self.ppid <= 1) return undefined;
  let [parentPid, frame] = [self.ppid, readProcFrame(self.ppid)];
  if (frame !== undefined && readProcFile(parentPid, "cmdline").includes("h2a-bridge-shim.mjs")) {
    [parentPid, frame] = frame.ppid > 1 ? [frame.ppid, readProcFrame(frame.ppid)] : [0, undefined];
  }
  const comm = readProcFile(parentPid, "comm").trim();
  return frame === undefined || comm === "systemd" || comm === "init" ? undefined : { pid: parentPid, startTime: frame.startTime };
}

/** Kernel `comm` of the one process some CLIs put between themselves and their MCP servers. */
const MCP_HELPERS: Readonly<Record<string, string>> = { codex: "codex", vibe: "vibe-app-server" };

/** Kernel frame of a local row's own live process, or undefined when unproven. */
function ownFrame(row: H2ASession): { ppid: number; startTime: number } | undefined {
  if (row.mirroredAt !== undefined || row.pid === undefined || !hasLivePresenceOwner(row)) return undefined;
  const frame = readProcFrame(row.pid, true);
  return frame && (row.startTime === undefined || row.startTime === frame.startTime) ? frame : undefined;
}

/** The `--wake native` reader: the launch wrapper forks it NEXT TO the CLI it names. */
function isLaunchReader(row: H2ASession): boolean {
  const pty = row.launchContext?.nativePty;
  if (!row.host || !pty?.cliPid || pty.cliPid === row.pid) return false;
  const [frame, cli] = [ownFrame(row), readProcFrame(pty.cliPid, true)];
  return frame !== undefined && cli !== undefined && cli.ppid > 1 && frame.ppid === cli.ppid &&
    !["systemd", "init"].includes(readProcFile(cli.ppid, "comm").trim());
}

/** The CLI's OWN MCP server: its direct child, or one known helper away. A mere
 * descendant is refused, because an agent started from the CLI's shell is one too. */
function isLaunchedMcp(row: H2ASession, reader: H2ASession): boolean {
  const [pty, own] = [reader.launchContext!.nativePty!, row.launchContext?.nativePty];
  const host = reader.host!.toLowerCase();
  if (row.sessionId === reader.sessionId || row.host?.toLowerCase() !== host ||
      !row.workspace?.path || row.workspace.path !== reader.workspace?.path ||
      canonicalAddress(row.workspace.id) !== canonicalAddress(reader.workspace.id) ||
      (own && (own.session !== pty.session || (own.cliPid ?? pty.cliPid) !== pty.cliPid))) return false;
  const frame = ownFrame(row);
  if (!frame || frame.ppid === pty.cliPid) return frame !== undefined;
  const helper = MCP_HELPERS[host];
  return helper !== undefined && readProcFile(frame.ppid, "comm").trim() === helper &&
    readProcFile(pty.cliPid!, "comm").trim() !== helper && readProcFrame(frame.ppid, true)?.ppid === pty.cliPid;
}

/**
 * Every row of the `h2a run` launch `row` belongs to, itself included. One
 * launch publishes two identities: the wrapper's reader and the agent's MCP
 * server. Only process parentage binds them; a terminal name is inherited by
 * unrelated sessions and an instance name proves nothing. Unproven → `[row]`.
 */
export function launchedSession(rows: readonly H2ASession[], row: H2ASession): H2ASession[] {
  const reader = isLaunchReader(row) ? row
    : rows.find(candidate => isLaunchReader(candidate) && isLaunchedMcp(row, candidate));
  if (!reader) return [row];
  return [row, ...rows.filter(other => other.sessionId !== row.sessionId &&
    (other.sessionId === reader.sessionId || isLaunchedMcp(other, reader)))];
}

/** The terminal `row` runs in; some hosts hide it from their MCP server, whose launch reader knows it. */
export function launchedTerminal(rows: readonly H2ASession[], row: H2ASession): string | undefined {
  const own = row.launchContext?.nativePty?.session ?? row.launchContext?.tmux?.session;
  return own ?? launchedSession(rows, row).find(isLaunchReader)?.launchContext?.nativePty?.session;
}

/** The #913 sibling proofs: kernel facts that hold only when both rows are two
 * attachments of ONE agent — two bridges under one host CLI (A), or a native
 * wrapper's reader with the CLI's own MCP (B). Any doubt keeps the pair foreign. */
function siblingAttachment(row: H2ASession, session: H2ASession): boolean {
  const [rowPid, sessionPid] = [row.pid, session.pid];
  if (rowPid === undefined || sessionPid === undefined) return false;
  const [rowFrame, sessionFrame] = [readProcFrame(rowPid), readProcFrame(sessionPid)];
  if (rowFrame === undefined || sessionFrame === undefined) return false;
  // The publisher's own pid must still be the incarnation it claims.
  if (session.startTime !== undefined && sessionFrame.startTime !== session.startTime) return false;
  const [rowParent, sessionParent] = [hostParent(rowPid), hostParent(sessionPid)];
  if (rowParent && sessionParent && rowParent.pid === sessionParent.pid && rowParent.startTime === sessionParent.startTime) return true;
  const rowCli = row.launchContext?.nativePty?.cliPid;
  const cliPid = rowCli ?? session.launchContext?.nativePty?.cliPid;
  const cli = cliPid === undefined ? undefined : readProcFrame(cliPid);
  if (cli === undefined) return false;
  // Below the CLI, or its wrapper-side reader: a SIBLING that reaches the CLI's
  // parent and claims that same CLI itself.
  const anchored = (pid: number, frame: { ppid: number }, ownCli: number | undefined) => {
    if (ownCli === cliPid && frame.ppid > 1 && frame.ppid === cli.ppid) return true;
    for (let hop = 0, at = pid; at > 1 && hop < 32; hop += 1) {
      if (at === cliPid) return true;
      at = readProcFrame(at)?.ppid ?? 0;
    }
    return false;
  };
  return anchored(rowPid, rowFrame, rowCli) && anchored(sessionPid, sessionFrame, session.launchContext?.nativePty?.cliPid);
}

/**
 * True when a fresh row belongs to a live process other than the publisher
 * (#913 fork guard): a provably dead handle — the pid, or the CLI a `stop`
 * killed while its wrapper lingers (#936) — is supersedable, as is another
 * boot; so is the same agent attaching twice (see `siblingAttachment`).
 * Anything else, including an unprovable incarnation, conflicts.
 */
function liveForeignOwner(row: H2ASession, session: H2ASession): boolean {
  if (row.mirroredAt !== undefined) return false;
  const cliPid = row.launchContext?.nativePty?.cliPid;
  if (cliPid !== undefined && !defaultPidAlive(cliPid)) return false;
  if (row.pid !== undefined && row.pid === session.pid &&
    (row.startTime === session.startTime ||
      (session.startTime === undefined && row.startTime === readProcFrame(row.pid, true)?.startTime)) &&
    (row.bootId === undefined || row.bootId === (session.bootId ?? readKernelBootId()))) return false;
  if (presenceFromAnotherBoot(row)) return false;
  const beat = Date.parse(row.heartbeatAt);
  if (row.state === "closed" || row.state === "expired" || !(beat > 0 && Date.now() - beat <= H2A_SESSION_DEFAULT_EXPIRY_MS)) return false;
  if (row.pid === undefined) return true;
  const observed = observeProcess(row.pid);
  if (observed.absent) return false;
  // A recycled pid is a dead incarnation; a live one claims the row below.
  if (observed.startTime !== undefined && row.startTime !== undefined && observed.startTime !== row.startTime) return false;
  // The same-pid allow above needs BOTH the startTime and the boot id (M1).
  if (session.pid === undefined || row.pid === session.pid) return true;
  // Two terminals never share an attachment: a coordinate both sides name and
  // disagree on is two agents.
  const [mine, theirs] = [row.launchContext, session.launchContext];
  const terminals = [[mine?.nativePty?.session, theirs?.nativePty?.session], [mine?.tmux?.pane, theirs?.tmux?.pane],
    [mine?.nativePty?.cliPid, theirs?.nativePty?.cliPid]];
  if (terminals.some(([left, right]) => left !== undefined && right !== undefined && left !== right)) return true;
  if (siblingAttachment(row, session)) return false;
  return observed.startTime !== undefined || defaultPidAlive(row.pid);
}

type PreparePresence = (session: H2ASession, previous: H2ASession | undefined) => H2ASession;

/**
 * Publish `session` and extinguish every older row for the same instance +
 * workspace, under ONE presence lock; `ifCurrent` refuses instead of superseding.
 */
function publishLocked(root: string, session: H2ASession, ifCurrent: boolean, prepare?: PreparePresence): SupersedingWriteResult {
  const { sessions, warnings } = listPresenceWithDiagnostics(root, { includeExpired: true, sweep: false });
  const rows = sessions.filter(row => row.sessionId !== session.sessionId && sameInstanceWorkspace(row, session));
  const previous = sessions.find(row => row.sessionId === session.sessionId);
  const publishedSession = prepare?.(session, previous);
  const next = publishedSession ?? session;
  const conflict = rows.find((row) => liveForeignOwner(row, next));
  if (conflict) {
    return { path: presenceFile(localStorePaths(root), conflict.sessionId), superseded: [], liveConflict: conflict.sessionId };
  }
  const superseded = rows.map((row) => row.sessionId);
  if (ifCurrent && superseded.length > 0) {
    const [row] = rows;
    const birth = rows.length === 1 && !warnings.length && row.pid && readProcFrame(row.pid, true)?.startTime;
    return { path: presenceFile(localStorePaths(root), session.sessionId), superseded,
      ...(birth ? { winner: { row, birth } } : {}) };
  }
  if (previous?.attachmentSeal && !next.attachmentSeal) throw new SessionSealRetryError();
  const { path, persistedSession } = writePresenceUnfenced(root, next);
  for (const sessionId of superseded) deletePresenceUnfenced(root, sessionId);
  return { path, superseded, ...(publishedSession ? { publishedSession: persistedSession } : {}) };
}

export function writePresenceSuperseding(root: string, session: H2ASession, prepare?: PreparePresence): SupersedingWriteResult {
  return withPresenceMutation(root, session.sessionId, session.instance, () => publishLocked(root, session, false, prepare));
}

export function writePresenceIfCurrent(root: string, session: H2ASession): SupersedingWriteResult {
  return withPresenceMutation(root, session.sessionId, session.instance, () => publishLocked(root, session, true));
}

export async function writePresenceAsync(
  root: string,
  session: H2ASession,
  options?: { timeoutMs?: number; nonBlocking?: boolean; waitMs?: number; onLockAttempt?: PresenceLockAttempt }
): Promise<PresenceWriteResult> {
  return withPresenceMutationAsync(root, session.sessionId, session.instance, () => ({ path: writePresenceUnfenced(root, session).path }), options);
}

export async function writePresenceSupersedingAsync(
  root: string,
  session: H2ASession,
  options?: { timeoutMs?: number; nonBlocking?: boolean; waitMs?: number; onLockAttempt?: PresenceLockAttempt; prepare?: PreparePresence }
): Promise<SupersedingWriteResult> {
  return withPresenceMutationAsync(root, session.sessionId, session.instance, () => publishLocked(root, session, false, options?.prepare), options);
}

export async function writePresenceIfCurrentAsync(
  root: string,
  session: H2ASession,
  options?: { timeoutMs?: number; nonBlocking?: boolean; waitMs?: number; onLockAttempt?: PresenceLockAttempt }
): Promise<SupersedingWriteResult> {
  return withPresenceMutationAsync(root, session.sessionId, session.instance, () => publishLocked(root, session, true), options);
}

export function deletePresence(...args: Parameters<typeof deletePresenceUnfenced>): ReturnType<typeof deletePresenceUnfenced> {
  const canonicalRoot = resolve(args[0]);
  const authority = currentExecution();
  const requireMutationLock = Boolean(authority?.root === canonicalRoot && !authority.cleanup);
  return withPresenceMutation(args[0], args[1], () => readPresence(args[0], args[1])?.instance, () => {
    deletePresenceUnfenced(...args);
    const active = currentExecution();
    if (active?.root === canonicalRoot && !active.cleanup) active.registry.releasePresence(active.token, args[1]);
  }, { requireMutationLock });
}

export async function deletePresenceAsync(
  root: string,
  sessionId: string,
  options?: { timeoutMs?: number; nonBlocking?: boolean }
): Promise<void> {
  const canonicalRoot = resolve(root);
  const authority = currentExecution();
  const requireMutationLock = Boolean(authority?.root === canonicalRoot && !authority.cleanup);
  return withPresenceMutationAsync(root, sessionId, () => readPresence(root, sessionId)?.instance, () => {
    deletePresenceUnfenced(root, sessionId);
    const active = currentExecution();
    if (active?.root === canonicalRoot && !active.cleanup) active.registry.releasePresence(active.token, sessionId);
  }, { ...options, requireMutationLock });
}

export function updatePresence(root: string, sessionId: string, patch: Parameters<typeof updatePresenceUnfenced>[2]): H2ASession | undefined {
  return withPresenceMutation(root, sessionId, () => readPresence(root, sessionId)?.instance,
    (canRenewWithoutGovernance: boolean) => updatePresenceUnfenced(root, sessionId, patch, canRenewWithoutGovernance));
}

export async function updatePresenceAsync(
  root: string,
  sessionId: string,
  patch: Parameters<typeof updatePresenceUnfenced>[2] | (() => Parameters<typeof updatePresenceUnfenced>[2]),
  options?: { timeoutMs?: number; nonBlocking?: boolean; waitMs?: number; onLockAttempt?: PresenceLockAttempt }
): Promise<H2ASession | undefined> {
  return withPresenceMutationAsync(
    root,
    sessionId,
    () => readPresence(root, sessionId)?.instance,
    (canRenewWithoutGovernance: boolean) => updatePresenceUnfenced(root, sessionId, typeof patch === "function" ? patch() : patch, canRenewWithoutGovernance),
    options
  );
}
