/**
 * RULING H2A-RA §2 (adopt minimal 2b): the cross-process control channel of
 * `h2a remote up`.
 *
 * WHY THIS EXISTS. Before it, `up` held the runner in the memory of the CLI
 * process, so `h2a remote down` in a SECOND process could not reach it: the
 * `up` link stayed open and the workstation kept serving. `down`, `kill`,
 * `off` and `status` are exactly the verbs an operator runs from a new
 * terminal, precisely when something has gone wrong, so module-local state is
 * the wrong place for the authority.
 *
 * The ruling rejects two shapes and adopts a third:
 *
 * - REJECTED: module-local foreground state in the short-lived CLI PID.
 * - REJECTED: a separate supervisor daemon with its own lifecycle to get
 *   wrong. The detached runner owns its trunk and its reconnect loop directly.
 * - ADOPTED: ONE detached Node worker (`remote __runner-worker`) plus a unix
 *   domain socket.
 *
 * The socket is the piece that makes the verbs work across processes, so its
 * permissions ARE the access control: mode `0600` inside a `0700` directory,
 * owned by the current user. Anything else and any local account could stop
 * the runner.
 *
 * SOCKET LOCATION -- a recorded DEVIATION from the ruling. §2.2 says "a short
 * hashed path under `XDG_RUNTIME_DIR` or `/tmp` to respect Linux `sun_path`
 * limits". This repository FORBIDS the host temp dir in product code
 * (`NO_HOST_TEMP_POLICY`, `packages/h2a-runtime/src/scoped-temp.mjs`), and its
 * established runtime-dir convention is `socketRuntimePath()`, which returns
 * `XDG_RUNTIME_DIR` when it is absolute and `/run/user/<uid>` otherwise. This
 * worker BINDS, so it asks the verified form, `writableSocketRuntimePath()`:
 * a convention that is merely computed can name a directory this process
 * cannot create below. That is what is used, with the scoped work temp dir as
 * the last resort. The
 * `/tmp` fallback is NOT implemented, because implementing it would violate
 * the repository's own security policy. Recorded for the architect.
 *
 * THE RECORD FILE. `{configDir}/remote-runner.json` (mode `0600`) carries
 * `{ pid, runnerId, socketPath }` and nothing else: no key material, no share
 * revision, no token. It is how a later process finds the socket, and it is
 * written atomically and fsynced before the worker reports success, so a
 * `down` racing the `up` either cannot see it yet or sees a complete one.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync
} from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// PORT-EDGE: inject (P8b)
import { tryGetH2aEntrypointPath } from "../../inject-ports.js";

import { syncDirectory } from "../identity/durable.js";
import type { ExclusionsLocationOptions } from "./exclusions.js";
import { resolveNodeKeyDir, type NodeKeyOptions } from "./keyring.js";
import { isRunnerLockOwnerDead, readRunnerLockOwner, resolveRunnerLockPath } from "./runner-lock.js";
import type { RemoteDrainReport } from "./up-runner.js";
import { writableSocketRuntimePath } from "../scoped-temp.mjs";

export const REMOTE_RUNNER_RECORD_FILENAME = "remote-runner.json" as const;
/** The keyring directory's own name for the socket, once relocated. */
export const REMOTE_RUNNER_SOCKET_DIRNAME = "h2a-remote-runner" as const;
export const REMOTE_RUNNER_SOCKET_FILENAME = "runner.sock" as const;
/** `sun_path` is 108 bytes on Linux including the terminating NUL. */
export const REMOTE_RUNNER_SOCKET_MAX_PATH_BYTES = 107 as const;
/** Ruling remote-738-socket §4: the refusal when no safe address fits. */
export const REMOTE_RUNNER_SOCKET_UNAVAILABLE =
  "remote runner socket unavailable: no safe Unix socket address fits" as const;

/** How long the controlling CLI waits for the worker's startup verdict. */
export const REMOTE_RUNNER_STARTUP_TIMEOUT_MS = 15_000 as const;

export interface RemoteRunnerRecord {
  readonly pid: number;
  readonly runnerId: string;
  readonly socketPath: string;
}

export interface RemoteRunnerRecordOptions extends NodeKeyOptions, ExclusionsLocationOptions {}

export function runnerSlot(options: RemoteRunnerRecordOptions): string | null {
  return readRunnerLockOwner(options)?.token ?? null;
}

function uid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/**
 * The control socket path. Deterministic from the config dir, so any later
 * process computes the SAME path without reading the record, and short enough
 * for `sun_path` regardless of how deep the config dir is.
 *
 * The directory name is derived from a digest of the config dir rather than the
 * config dir itself: a config dir under a deep home directory would otherwise
 * overflow the 107-byte budget, and libuv truncates silently instead of
 * failing, which puts the socket at a name nobody computes.
 *
 * THE DIGEST IS TAKEN FROM THE CANONICAL PATH AND IS ENV-INDEPENDENT (revue
 * delta D1). It was a 32-bit FNV-1a of the resolved config dir, computed from
 * `options.env ?? process.env`: the address therefore moved with the caller's
 * environment, and two lanes under one runtime root could be answered with a
 * path no worker had bound. `sha256(canonical).slice(0, 16)` is deterministic
 * across processes and cannot be collided by hand, which is what a `down` typed
 * in another terminal needs.
 *
 * The returned path is the canonical identity (§2) for discovery, the
 * record and cleanup, however long it is; over-budget paths are addressed
 * at bind/connect by `resolveSocketAddress`, never refused here.
 */
export function remoteRunnerSocketPath(options: RemoteRunnerRecordOptions = {}): string {
  const env = options.env ?? process.env;
  const configDir = resolveConfigDir(options);
  const digest = canonicalDigest(configDir);
  const base = writableSocketRuntimePath(env);
  const dir = base !== undefined ? join(base, REMOTE_RUNNER_SOCKET_DIRNAME, digest) : undefined;
  const candidate =
    dir !== undefined
      ? join(dir, REMOTE_RUNNER_SOCKET_FILENAME)
      : // Last resort only, and still not the host temp dir: a scoped work
        // directory under the config dir, which is always owner-private.
        join(configDir, REMOTE_RUNNER_SOCKET_DIRNAME, digest, REMOTE_RUNNER_SOCKET_FILENAME);
  return candidate;
}

/**
 * `sha256(realpath(configDir))`, 16 hex chars.
 *
 * The REAL path, so the same directory reached through `..` or a symlink is the
 * same socket; and a crypto digest rather than a folded 32-bit one, so two
 * config dirs of one machine cannot be made to share an address.
 */
function canonicalDigest(configDir: string): string {
  let canonical = configDir;
  try {
    canonical = realpathSync(configDir);
  } catch {
    // A config dir that does not exist yet still gets a stable name: every
    // caller resolving the same string must land on the same socket.
    canonical = resolve(configDir);
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Transport address for a canonical path (§2/§3): direct at or under the
 * budget; over it on Linux, `/proc/self/fd/<fd>/<leaf>` for a directory
 * opened `O_DIRECTORY | O_NOFOLLOW` and `fstat`-validated. The caller owns
 * `fd` until bind/connect settles. All else is the §4 refusal.
 */
type SocketAddress =
  | { readonly ok: true; readonly address: string; readonly fd?: number }
  | { readonly ok: false; readonly reason: "socket-unavailable"; readonly message: string };

function socketUnavailable(detail: string): SocketAddress {
  return { ok: false, reason: "socket-unavailable", message: `${REMOTE_RUNNER_SOCKET_UNAVAILABLE}: ${detail}` };
}

function resolveSocketAddress(socketPath: string): SocketAddress {
  const bytes = Buffer.byteLength(socketPath, "utf8");
  if (bytes <= REMOTE_RUNNER_SOCKET_MAX_PATH_BYTES) return { ok: true, address: socketPath };
  if (process.platform !== "linux") {
    return socketUnavailable(
      `canonical path is ${bytes} > ${REMOTE_RUNNER_SOCKET_MAX_PATH_BYTES} bytes on ${process.platform} and no directory-fd addressing is verified there: ${socketPath}`
    );
  }
  const dir = dirname(socketPath);
  const leaf = basename(socketPath);
  if (leaf === "" || leaf === "." || leaf === ".." || leaf.includes("/")) {
    return socketUnavailable(`canonical path has no usable leaf name: ${socketPath}`);
  }
  let fd: number;
  try {
    fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (err) {
    return socketUnavailable(`cannot open socket directory ${dir} (${(err as Error).message}): ${socketPath}`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isDirectory()) throw new Error(`socket directory ${dir} is not a directory`);
    const currentUid = uid();
    if (currentUid !== undefined && info.uid !== currentUid) {
      throw new Error(`socket directory ${dir} is not owned by the effective UID`);
    }
    if ((info.mode & 0o777) !== 0o700) {
      throw new Error(`socket directory ${dir} has mode ${(info.mode & 0o777).toString(8)} instead of 0700`);
    }
    const alias = `/proc/self/fd/${fd}/${leaf}`;
    if (Buffer.byteLength(alias, "utf8") > REMOTE_RUNNER_SOCKET_MAX_PATH_BYTES) {
      throw new Error(`descriptor alias ${alias} exceeds the unix socket limit (${socketPath})`);
    }
    if (realpathSync(`/proc/self/fd/${fd}`) !== realpathSync(dir)) {
      throw new Error(`descriptor alias does not resolve to socket directory ${dir}`);
    }
    return { ok: true, address: alias, fd };
  } catch (err) {
    closeSocketFd(fd);
    return socketUnavailable(`${(err as Error).message}: ${socketPath}`);
  }
}

function closeSocketFd(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // already closed
  }
}

/**
 * The config dir the socket and the record are addressed with. `keyring.ts`
 * owns the ONE resolution (`resolveNodeKeyDir`): a private copy here is how the
 * socket and the keyring came to disagree about which env answered.
 */
function resolveConfigDir(options: RemoteRunnerRecordOptions): string {
  return resolveNodeKeyDir({
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  });
}

export function remoteRunnerRecordPath(options: RemoteRunnerRecordOptions = {}): string {
  return join(addressConfigDir(options), REMOTE_RUNNER_RECORD_FILENAME);
}

/** The config dir, resolved once for the record, the socket and the slot. */
function addressConfigDir(options: RemoteRunnerRecordOptions): string {
  return resolveConfigDir(options);
}

/**
 * Read the record, or `null`. A record that cannot be parsed is `null` rather
 * than a throw: the caller's fallbacks must be able to run, and a corrupt
 * record is the absence of a control channel, not a reason to crash a verb.
 *
 * An address the caller cannot even compute (an `env` without the `configDir`
 * resolved from it, see `resolveNodeKeyDir`) is the SAME absence, and reads the
 * same way: there is no control channel this caller may address.
 */
export function readRemoteRunnerRecord(
  options: RemoteRunnerRecordOptions = {}
): RemoteRunnerRecord | null {
  let path: string;
  try {
    path = remoteRunnerRecordPath(options);
  } catch {
    return null;
  }
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec["pid"] !== "number" || !Number.isSafeInteger(rec["pid"]) || rec["pid"] <= 0) {
    return null;
  }
  if (typeof rec["runnerId"] !== "string" || rec["runnerId"].length === 0) return null;
  if (typeof rec["socketPath"] !== "string" || rec["socketPath"].length === 0) return null;
  return { pid: rec["pid"], runnerId: rec["runnerId"], socketPath: rec["socketPath"] };
}

/**
 * Publish the record atomically: a fresh `0600` staging file, `fsync` on the
 * file, `rename` over the target, then `fsync` on the directory so the
 * replacement itself survives a crash. Returns false rather than throwing; a
 * worker that cannot publish its own address has not started.
 */
export function writeRemoteRunnerRecord(
  options: RemoteRunnerRecordOptions,
  record: RemoteRunnerRecord
): boolean {
  const path = remoteRunnerRecordPath(options);
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const staging = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const body = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    const fd = openSync(staging, "wx", 0o600);
    try {
      let offset = 0;
      while (offset < body.length) {
        const n = writeSync(fd, body, offset, body.length - offset);
        if (n <= 0) throw new Error("short write on runner record");
        offset += n;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staging, path);
    syncDirectory(dir);
    return true;
  } catch {
    return false;
  }
}

/** Remove the record — only while it still names the caller's own worker. */
export function clearRemoteRunnerRecord(
  options: RemoteRunnerRecordOptions,
  runnerId?: string
): void {
  const current = readRemoteRunnerRecord(options);
  if (runnerId !== undefined && current?.runnerId !== runnerId) return;
  const path = remoteRunnerRecordPath(options);
  try {
    rmSync(path, { force: true });
    syncDirectory(dirname(path));
  } catch {
    // a record that is already gone is the state we wanted
  }
}

/**
 * Prepare the socket's private directory and refuse anything that is not one:
 * the mode of this directory is what keeps another account from binding the
 * path first. A symlinked or foreign-owned directory is a refusal, never a
 * `chmod` (which would follow the link and change someone else's directory).
 */
export function prepareRemoteRunnerSocketDir(socketPath: string): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const dir = dirname(socketPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return { ok: false, reason: "socket-dir-unavailable" };
  }
  const info = lstatSync(dir);
  if (!info.isDirectory()) return { ok: false, reason: "socket-dir-not-a-directory" };
  if (info.isSymbolicLink()) return { ok: false, reason: "socket-dir-is-a-symlink" };
  const currentUid = uid();
  if (currentUid !== undefined && info.uid !== currentUid) {
    return { ok: false, reason: "socket-dir-not-owned" };
  }
  return { ok: true };
}

/**
 * THE SLOT IS `runner-lock.ts`, AND IT STAYS THE ONLY ONE (addendum Q1).
 *
 * The ruling first asked for a `flock` on `{configDir}/remote-runner.lock`. The
 * architect rejected it: `runner-lock.ts` already publishes `{configDir}/.runner.lock`
 * and `isRunnerAuthorityCurrent()` reads THAT record to decide
 * `authority-runner-gone`, so a second lock could disagree with it and refuse
 * the native authority of the worker that is actually serving.
 *
 * What a verb typed in another terminal needs is therefore not a lock but the
 * answer to one question: does a LIVE process hold the slot? A record whose
 * pid is gone is what a `SIGKILL`ed runner leaves behind, and no process can
 * release a lock on a dead process's behalf, so it must read as free -- which
 * is also what `RA-R4-14` requires of `down` and `status` after a crash.
 */
export function isRemoteRunnerSlotLive(options: RemoteRunnerRecordOptions = {}): boolean {
  const owner = readRunnerLockOwner({
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  });
  if (owner === null) return false;
  if (owner.pid === process.pid) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (err) {
    // `EPERM` means the pid exists but belongs to another user; it is still
    // alive, and a verb must not treat it as free.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A missing address cannot prove a stop while the slot is held. A surviving
// address alone warrants caution, never a signal.
export function runnerMayBeRunning(options: RemoteRunnerRecordOptions): boolean {
  if (existsSync(resolveRunnerLockPath(options))) return !isRunnerLockOwnerDead(options);
  if (!existsSync(remoteRunnerRecordPath(options))) return false;
  const record = readRemoteRunnerRecord(options);
  if (!record) return true;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The `{ op }` documents the control socket carries. No secrets, no shares. */
export type RemoteRunnerControlRequest =
  | { readonly op: "status" }
  | { readonly op: "stop"; readonly reason: string; readonly runnerId?: string }
  | { readonly op: "revoke-session"; readonly sid: string; readonly shareRevision?: string };

export type RemoteRunnerControlResponse =
  | {
      readonly ok: true;
      readonly op: string;
      readonly running: boolean;
      readonly runnerId?: string;
      readonly pid?: number;
      readonly state?: string;
      readonly ack?: boolean;
      /** On stop, ok confirms shutdown. Older workers omit the cleanup result. */
      readonly drained?: boolean;
      readonly timedOut?: RemoteDrainReport["timedOut"];
    }
  | { readonly ok: false; readonly op: string; readonly reason: string; readonly message?: string };

/** One request/response document per connection, newline-terminated JSON. */
const CONTROL_MAX_BYTES = 64 * 1024;

function encodeControl(doc: unknown): string {
  return `${JSON.stringify(doc)}\n`;
}

function parseControl(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface RunnerTarget extends RemoteRunnerRecordOptions {
  readonly expectedRunner?: Pick<RemoteRunnerRecord, "runnerId" | "pid"> | null;
  readonly expectedSlot?: string | null;
}

/** A vanished worker still needs its access closed. Only positive evidence
 * of a different owner protects the store from a targeted withdrawal. */
export function runnerChanged(options: RunnerTarget, current = readRemoteRunnerRecord(options)): boolean {
  const expected = options.expectedRunner;
  if (expected === undefined) return false;
  if (current && (current.runnerId !== expected?.runnerId || current.pid !== expected.pid)) return true;
  const owner = readRunnerLockOwner(options);
  return !!owner && ((!!expected && owner.pid !== expected.pid) ||
    (options.expectedSlot !== undefined && options.expectedSlot !== owner.token));
}

export interface RemoteRunnerControlClientOptions extends RunnerTarget {
  /** Bounded wait for one answer. The caller supplies the §2.3 deadline. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: () => void;
}

/**
 * Send ONE control document and wait at most `timeoutMs` for the answer.
 *
 * A missing record, a missing socket, a refused connection and a timeout are
 * all the same shape of answer: `{ ok: false, reason }`, so the caller can run
 * the bounded fallbacks of §2.3 instead of guessing which failure it got.
 */
export function sendRemoteRunnerControl(
  options: RemoteRunnerControlClientOptions,
  request: RemoteRunnerControlRequest
): Promise<RemoteRunnerControlResponse> {
  if (options.signal?.aborted) return Promise.resolve({ ok: false, op: request.op, reason: "timeout" });
  const record = readRemoteRunnerRecord(options);
  if (record === null) {
    return Promise.resolve({ ok: false, op: request.op, reason: "no-runner" });
  }
  if (request.op === "stop" && request.runnerId !== undefined && request.runnerId !== record.runnerId) {
    return Promise.resolve({ ok: false, op: request.op, reason: "runner-changed" });
  }
  const socketPath = record.socketPath;
  const resolved = resolveSocketAddress(socketPath);
  if (!resolved.ok) {
    // §4: no safe address is a refusal to surface, never an absent runner.
    return Promise.resolve({ ok: false, op: request.op, reason: resolved.reason, message: resolved.message });
  }
  return new Promise<RemoteRunnerControlResponse>((resolve) => {
    let settled = false;
    const finish = (answer: RemoteRunnerControlResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      socket.destroy();
      closeSocketFd(resolved.fd);
      resolve(answer);
    };
    let socket: Socket;
    try {
      socket = connect(resolved.address);
    } catch {
      closeSocketFd(resolved.fd);
      resolve({ ok: false, op: request.op, reason: "socket-error" });
      return;
    }
    const timer = setTimeout(
      () => finish({ ok: false, op: request.op, reason: "timeout" }),
      Math.max(1, options.timeoutMs)
    );
    timer.unref?.();
    const abort = () => finish({ ok: false, op: request.op, reason: "timeout" });
    options.signal?.addEventListener("abort", abort, { once: true });

    let buffered = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      const expected = options.expectedRunner ?? record;
      if (request.op === "stop" || options.expectedRunner) {
        const current = readRemoteRunnerRecord(options);
        if (options.expectedRunner === null || runnerChanged({ ...options, expectedRunner: expected }, current)) {
          return finish({ ok: false, op: request.op, reason: "runner-changed" });
        }
        if (!current) {
          return finish({ ok: false, op: request.op, reason: "no-runner" });
        }
      }
      socket.write(encodeControl(request.op === "stop" ? { ...request, runnerId: expected.runnerId } : request));
    });
    socket.on("data", (chunk: string) => {
      options.onProgress?.();
      buffered += chunk;
      if (buffered.length > CONTROL_MAX_BYTES) {
        finish({ ok: false, op: request.op, reason: "response-too-large" });
        return;
      }
      const newline = buffered.indexOf("\n");
      if (newline === -1) return;
      const parsed = parseControl(buffered.slice(0, newline));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        finish({ ok: false, op: request.op, reason: "malformed-response" });
        return;
      }
      finish(parsed as RemoteRunnerControlResponse);
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        op: request.op,
        reason: err.code === "ENOENT" ? "no-runner" : err.code === "ECONNREFUSED" ? "runner-gone" : "socket-error"
      });
    });
    socket.on("close", () => {
      finish({ ok: false, op: request.op, reason: "closed-without-answer" });
    });
  });
}

export interface RemoteRunnerControlServerOptions extends RemoteRunnerRecordOptions {
  readonly runnerId: string;
  readonly socketPath: string;
  /**
   * What the worker does with one request. The worker owns the runner, so the
   * server hands the request back to it instead of re-implementing the
   * semantics here.
   */
  readonly handle: (
    request: RemoteRunnerControlRequest
  ) => RemoteRunnerControlResponse | Promise<RemoteRunnerControlResponse>;
  /**
   * H9 (ruling Q7): called once a reply has actually left the socket.
   *
   * The exit has to follow the answer, not race it: a worker that leaves while
   * its `{ ok: true, op: 'stop' }` is still in the socket buffer makes `down`
   * report a stop it never heard back from. This is the hook that orders the
   * two without the handler having to know about sockets.
   */
  readonly onAnswered?: (response: RemoteRunnerControlResponse) => void;
}

export interface RemoteRunnerControlServer {
  close(): void;
  readonly socketPath: string;
}

/**
 * Bind the control socket. The mode is set immediately after `listen` and
 * before any request can be accepted, and the socket is unlinked in `close`.
 */
export async function startRemoteRunnerControlServer(
  options: RemoteRunnerControlServerOptions
): Promise<{ readonly ok: true; readonly server: RemoteRunnerControlServer } | { readonly ok: false; readonly reason: string; readonly message?: string }> {
  const prepared = prepareRemoteRunnerSocketDir(options.socketPath);
  if (!prepared.ok) return prepared;
  // A stale socket from a crashed worker would make `listen` fail with
  // EADDRINUSE forever. Inside our own private directory, owned by us, an
  // existing socket is ours to replace.
  if (existsSync(options.socketPath)) {
    try {
      const info = lstatSync(options.socketPath);
      const currentUid = uid();
      if (!info.isSocket() || (currentUid !== undefined && info.uid !== currentUid)) {
        return { ok: false, reason: "socket-path-not-a-private-socket" };
      }
      rmSync(options.socketPath, { force: true });
    } catch {
      return { ok: false, reason: "socket-path-unavailable" };
    }
  }

  const resolved = resolveSocketAddress(options.socketPath);
  if (!resolved.ok) return { ok: false, reason: resolved.reason, message: resolved.message };
  let fdClosed = false;
  const closeFd = (): void => {
    if (fdClosed) return;
    fdClosed = true;
    closeSocketFd(resolved.fd);
  };

  const server: Server = createServer((socket) => {
    socket.setEncoding("utf8");
    let buffered = "";
    const answer = (response: RemoteRunnerControlResponse): void => {
      const answered = (): void => {
        try {
          options.onAnswered?.(response);
        } catch {
          // A caller's hook that throws must not keep the socket open.
        }
      };
      try {
        // `end(chunk, cb)`: the callback runs once the reply has been flushed,
        // which is the only moment at which handing the process to `exit` is
        // safe (H9, ruling Q7).
        socket.end(encodeControl(response), answered);
      } catch {
        answered();
      }
    };
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      if (buffered.length > CONTROL_MAX_BYTES) {
        answer({ ok: false, op: "unknown", reason: "request-too-large" });
        return;
      }
      const newline = buffered.indexOf("\n");
      if (newline === -1) return;
      const parsed = parseControl(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        answer({ ok: false, op: "unknown", reason: "malformed-request" });
        return;
      }
      const request = parsed as RemoteRunnerControlRequest;
      // A successor binds the same socket before it publishes its address.
      // Older clients omitted the identity. A supplied identity must match this listener.
      if (request.op === "stop" && request.runnerId !== undefined && request.runnerId !== options.runnerId) {
        answer({ ok: false, op: request.op, reason: "runner-changed" });
        return;
      }
      if (request.op !== "status" && request.op !== "stop" && request.op !== "revoke-session") {
        answer({ ok: false, op: String((request as { op?: unknown }).op), reason: "unknown-op" });
        return;
      }
      void Promise.resolve(options.handle(request)).then(answer, (err: unknown) => {
        answer({ ok: false, op: request.op, reason: "handler-failed", message: (err as Error)?.message });
      });
    });
    socket.on("error", () => {
      // A peer that drops mid-request is not a worker failure.
    });
  });

  const listening = await new Promise<{ ok: boolean; reason?: string }>((resolve) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      resolve({ ok: false, reason: err.code === "EADDRINUSE" ? "socket-in-use" : "socket-listen-failed" })
    );
    server.listen(resolved.address, () => resolve({ ok: true }));
  });
  if (!listening.ok) {
    server.close(() => closeFd());
    return { ok: false, reason: listening.reason ?? "socket-listen-failed" };
  }
  try {
    const { chmodSync } = await import("node:fs");
    chmodSync(options.socketPath, 0o600);
  } catch {
    server.close(() => closeFd());
    return { ok: false, reason: "socket-mode-unavailable" };
  }

  return {
    ok: true,
    server: {
      socketPath: options.socketPath,
      close(): void {
        try {
          // The directory fd stays open until libuv has finished with the
          // listening handle and the callback runs (§3).
          server.close(() => closeFd());
        } catch {
          closeFd();
        }
        try {
          rmSync(options.socketPath, { force: true });
        } catch {
          // a socket that is already gone is the state we wanted
        }
      }
    }
  };
}

/**
 * §2.1: the foreground `up` spawns the detached worker and waits for its
 * startup verdict over an IPC pipe, then `disconnect()`s and `unref()`s.
 *
 * The environment travels through `spawn`'s `env`, never through argv and
 * never through a file: argv is world-readable in `/proc`, and a file would
 * have to be cleaned up on every failure path.
 */
export interface RemoteRunnerWorkerSpawnOptions {
  readonly root: string;
  readonly configDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The node executable running the current CLI. */
  readonly execPath?: string;
  /** The CLI entry the worker re-executes. REQUIRED: see `resolveRunnerWorkerEntry`. */
  readonly entry?: string;
  readonly startupTimeoutMs?: number;
  /** Hard ceiling on the worker's own lifetime. Defaults to the constant below. */
  readonly maxLifetimeMs?: number;
}

/**
 * THE WORKER'S ENTRY IS RESOLVED, NEVER INHERITED.
 *
 * `process.argv[1]` is the entry of the process that happens to be RUNNING --
 * the CLI when an operator types `h2a remote up`, but the TEST FILE when `up`
 * is driven in-process by `runCli` (r4q, r4s). Spawning that argv re-runs the
 * test file, which calls `up` again: a geometric fan-out of workers, one per
 * generation, which is what filled the lanes to 8 GB.
 *
 * So the entry is the CLI searched from this module's own installed location,
 * and `process.argv[1]` is NEVER read as a fallback.
 */
export const REMOTE_RUNNER_WORKER_ENTRY_ENV = "H2A_REMOTE_RUNNER_WORKER" as const;

/** Set in the worker's environment; a process carrying it must not spawn one. */
export const REMOTE_RUNNER_WORKER_MARKER = "1" as const;

/** The worker's own hard ceiling: a leaked worker dies instead of accumulating. */
export const REMOTE_RUNNER_MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;

/**
 * The CLI entry this installation can actually execute, or `undefined`.
 *
 * `candidate` is `import.meta.url` resolved to a real path, so the search starts
 * at the module that is RUNNING and not at the caller's $PWD. Both layouts are
 * covered (`dist/bin.js` and the `dist/bin-heavy.js` it re-exports through).
 */
export function resolveRunnerWorkerEntry(candidate?: string): string | undefined {
  // PORT-EDGE: inject (P8b): the registered entrypoint wins on the default
  // path; an explicit candidate keeps the verbatim ancestor walk.
  if (candidate === undefined) {
    const injected = tryGetH2aEntrypointPath();
    if (injected) {
      try {
        if (statSync(injected).isFile()) return injected;
      } catch {
        // not executable here: fall through to the ancestor walk
      }
    }
  }
  const from = candidate ?? import.meta.url;
  let start: string;
  try {
    start = from.startsWith("file:") ? fileURLToPath(from) : from;
  } catch {
    return undefined;
  }
  let dir = dirname(start);
  for (let depth = 0; depth < 8; depth += 1) {
    for (const name of ["bin.js", "bin-heavy.js"]) {
      const entry = join(dir, name);
      try {
        // T8c (P13): accept the entry only when its package proves to be
        // @sentropic/h2a — this walk now starts inside cluster-mesh's
        // dist, where a namesake bin would otherwise be spawned as the
        // h2a runner worker. Upstream's layout made the check needless.
        if (statSync(entry).isFile() && isH2aPackageEntry(entry)) return entry;
      } catch {
        // not here: keep looking
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function isH2aPackageEntry(entry: string): boolean {
  for (const pkgPath of [join(dirname(entry), "..", "package.json"), join(dirname(entry), "package.json")]) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
      return pkg.name === "@sentropic/h2a";
    } catch {
      continue;
    }
  }
  return false;
}

export interface RemoteRunnerWorkerStartup {
  readonly ok: boolean;
  readonly reason?: string;
  readonly message?: string;
  readonly pid?: number;
  readonly runnerId?: string;
}

/**
 * Spawn the detached worker and wait for its startup verdict.
 *
 * ASYNCHRONOUS BY NECESSITY. Node delivers IPC messages only while the event
 * loop turns, so no synchronous read can see the child's verdict: a blocking
 * wait reaches the deadline with the message already sitting in the pipe. This
 * is measured, not assumed -- an `Atomics.wait` loop over `child.channel` never
 * observes a message a plain `child.on("message")` receives immediately.
 *
 * The worker is `detached`, its stdout ignored and its stderr captured
 * (bounded) for the exit report, so the CLI's IPC channel is the only thing
 * that ties the two processes together. That channel is SEVERED after the
 * flushed verdict: the worker outlives `up`, and the parent-death guard stays
 * test-only. The CLI exits while the runner keeps serving.
 *
 * Every way this can end is a named result rather than a hang or a throw: the
 * spawn itself failed, the child exited before reporting, or the bound
 * (`REMOTE_RUNNER_STARTUP_TIMEOUT_MS`) expired.
 */
export function spawnRemoteRunnerWorker(
  options: RemoteRunnerWorkerSpawnOptions
): Promise<RemoteRunnerWorkerStartup> {
  // A worker never spawns a worker. The marker is inherited by the child's
  // whole environment, so re-entry is refused before `fork`, not after.
  if (process.env[REMOTE_RUNNER_WORKER_ENTRY_ENV] === REMOTE_RUNNER_WORKER_MARKER) {
    return Promise.resolve({
      ok: false,
      reason: "worker-cannot-spawn-worker",
      message: "a detached runner worker must not spawn another one"
    });
  }
  const entry =
    options.entry !== undefined && options.entry !== ""
      ? options.entry
      : resolveRunnerWorkerEntry();
  if (entry === undefined) {
    // Named refusal, NEVER a fallback to `process.argv[1]`: argv names the
    // caller, which in a test is the test file.
    return Promise.resolve({
      ok: false,
      reason: "worker-entry-unresolved",
      message: "the CLI entry to re-execute could not be resolved; pass an explicit `entry`"
    });
  }
  return new Promise<RemoteRunnerWorkerStartup>((resolve) => {
    // A new attempt clears what the previous one saw: an `up` must not quote a
    // worker that is no longer the one it is reporting about.
    lastWorkerVerdict = null;
    let child: ChildProcess;
    try {
      child = spawn(
        options.execPath ?? process.execPath,
        [
          entry,
          "remote",
          "__runner-worker",
          "--root",
          options.root,
          "--config-dir",
          options.configDir
        ],
        {
          detached: true,
          stdio: ["ignore", "ignore", "pipe", "ipc"],
          env: {
            ...options.env,
            [REMOTE_RUNNER_WORKER_ENTRY_ENV]: REMOTE_RUNNER_WORKER_MARKER
          } as NodeJS.ProcessEnv
        }
      );
    } catch (err) {
      resolve({ ok: false, reason: "worker-spawn-failed", message: (err as Error).message });
      return;
    }

    let settled = false;
    /**
     * On a FAILED settle the child is killed BEFORE it is unref'd. It is
     * `detached`, so it leads its own process group and a kill of this process
     * would never reach it: an unreaped child at this exact point is how the
     * workers accumulated until `systemd-oomd` took the lane.
     */
    const settle = (result: RemoteRunnerWorkerStartup): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!result.ok) {
        killRunnerWorkerProcessGroup(child.pid);
      }
      // Detach the CLI's end of the pipe: the worker must not be kept alive by,
      // nor wait on, a parent that is about to exit.
      child.removeAllListeners("message");
      child.removeAllListeners("close");
      child.removeAllListeners("error");
      try {
        child.unref();
        child.channel?.unref();
      } catch {
        // already detached
      }
      // The stderr pipe is a handle of its own: left open, it keeps `up` waiting
      // for as long as the worker lives. The worker expects the reader to go
      // (`tolerateClosedStderr`).
      child.stderr?.destroy();
      resolve(result);
    };

    // The worker's stderr is captured, bounded, so a death at import -- before
    // any verdict could travel the IPC pipe -- still names its cause in the
    // exit report below. Past the cap the stream keeps draining and is
    // discarded, so a starting worker is never blocked on a full pipe; the pipe
    // is closed once the startup has settled.
    let workerStderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (workerStderr.length < 8192) workerStderr = (workerStderr + chunk).slice(0, 8192);
    });

    const bound = options.startupTimeoutMs ?? REMOTE_RUNNER_STARTUP_TIMEOUT_MS;
    const timer = setTimeout(() => {
      settle({
        ok: false,
        reason: "worker-startup-timeout",
        message: `the detached runner did not report within ${bound} ms`
      });
    }, bound);
    timer.unref?.();

    child.on("error", (err) => {
      settle({ ok: false, reason: "worker-spawn-failed", message: err.message });
    });
    // `close`, not `exit`: piped stderr may still be in flight when `exit`
    // fires, and the first line is exactly what a death at import leaves.
    child.on("close", (code, signal) => {
      settle({
        ok: false,
        reason: "worker-exited",
        message:
          `the detached runner exited before reporting (code ${String(code)}, signal ${String(signal)})` +
          describeLastWorkerVerdict() +
          describeWorkerStderr(workerStderr)
      });
    });

    child.on("message", (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const msg = message as Record<string, unknown>;
      if (msg["kind"] !== "startup") return;
      // Kept even when the exit wins the race below, so a refusal the worker
      // named survives the pipe it was sent on.
      rememberWorkerVerdict(message);
      if (msg["ok"] === true) {
        settle({
          ok: true,
          ...(typeof msg["pid"] === "number" ? { pid: msg["pid"] } : {}),
          ...(typeof msg["runnerId"] === "string" ? { runnerId: msg["runnerId"] } : {})
        });
        return;
      }
      settle({
        ok: false,
        reason: typeof msg["reason"] === "string" ? msg["reason"] : "worker-refused",
        ...(typeof msg["message"] === "string" ? { message: msg["message"] } : {})
      });
    });
  });
}

/**
 * Why a pid must not be signalled from THIS process. `null` means it may.
 *
 * The record and the lock are files, and a file can name the process that is
 * reading it: a caller that hosts a runner in its own process (`up` in-process,
 * a library embedding the store, an MCP server that started the runner itself)
 * publishes `process.pid`, and `down`/`kill` then resolve "the runner" to the
 * caller. A `SIGKILL` to that pid, or to its process GROUP, is the caller
 * killing itself -- measured, not assumed: with the record and the lock naming
 * the caller's own pid and a socket that does not answer, the fallback signal
 * terminated the caller before it could report anything.
 *
 * `-pid` is the sharper hazard of the two, because `detached: true` is only
 * true for a spawned worker: for an in-process runner the negative pid is the
 * caller's OWN group, which takes down whatever else shares it.
 *
 * The group of a process is named by the pid of its LEADER, so `-pid` reaches
 * the caller's group exactly when the caller leads its group -- which is how a
 * lane here is started. `groupIdOf` reads the answer from the kernel rather than
 * inferring it from the pid, so a caller that does NOT lead its group is
 * refused on the real group number and not on a coincidence.
 */
export type RunnerSelfSignalRefusal = "own-pid" | "own-process-group";

/** The refusal for `pid`, or `null` when signalling it is not self-harm. */
export function refuseSelfSignal(pid: number): RunnerSelfSignalRefusal | null {
  if (pid === process.pid) return "own-pid";
  // The parent is not the runner either: the record is written by whichever
  // process ran the hand-off, and a child that reports `ppid` as "the runner"
  // is describing its own launcher.
  if (pid === process.ppid) return "own-pid";
  if (pid === groupIdOf(process.pid)) return "own-process-group";
  return null;
}

/** The process group of `pid`, read from `/proc`; the pid itself if unknown. */
function groupIdOf(pid: number): number {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    // `pid (comm) state ppid pgrp ...`: `comm` may contain spaces and parens,
    // so the fields after it are read from the LAST `)`.
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    const pgrp = Number.parseInt(fields[2] ?? "", 10);
    return Number.isSafeInteger(pgrp) && pgrp > 0 ? pgrp : pid;
  } catch {
    return pid;
  }
}

/**
 * Kill a detached worker AND its process group.
 *
 * `detached: true` gives the child its own group, so `kill(child.pid)` alone
 * leaves the `flock(1)` holder and anything the worker started behind, and a
 * plain `SIGTERM` to this process reaches none of them. The negative pid is the
 * group; the positive one is the fallback for a child that already left it.
 *
 * A pid that names this process, its group, or its parent is REFUSED rather
 * than signalled: no runner reached through a record may cost the caller its
 * own life (`refuseSelfSignal`).
 */
export function killRunnerWorkerProcessGroup(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  if (refuseSelfSignal(pid) !== null) return false;
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    // no group of that id (the child never left ours, or it is already gone)
  }
  try {
    process.kill(pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/**
 * The worker's stderr is a pipe to `up`, which returns long before the worker
 * ends. From then on a write fails with `EPIPE`, and an unhandled stream error
 * would take a serving worker down over a diagnostic nobody reads.
 */
export function tolerateClosedStderr(): void {
  process.stderr.on("error", () => undefined);
}

/** The worker's half of the startup pipe: one verdict, then stop talking. */
export function reportRemoteRunnerStartup(message: Record<string, unknown>, onFlushed?: () => void): void {
  if (typeof process.send !== "function") return;
  try {
    // `onFlushed` fires once the parent has received the verdict, so the
    // caller severs the pipe only after an acknowledged handoff.
    if (onFlushed !== undefined) process.send({ kind: "startup", ...message }, onFlushed);
    else process.send({ kind: "startup", ...message });
  } catch {
    // no parent listening: this worker was not started by `up`
    onFlushed?.();
  }
}

/**
 * The worker's OWN verdict, kept on the parent's side of the pipe.
 *
 * A worker that refuses reports `{ok: false, reason}` and then leaves with 1
 * (`exitRefusedRunnerWorker`). Both messages are queued on the same channel, so
 * the parent normally reads the verdict before the exit. When it does not -- the
 * child's exit can be delivered first, and the reason is then lost with the
 * pipe -- `up` used to say only "exited before reporting (code 1)", which names
 * the wiring as the suspect when the worker had in fact named its own refusal.
 *
 * So the last verdict SEEN is remembered here, and the exit message repeats it.
 * It holds a refusal code and the worker's own explanation (a socket path, a
 * keyring state): no secret, no share, nothing the operator cannot already read
 * by typing the verb again. Cleared when a spawn begins, so a later `up` cannot
 * quote an earlier worker.
 */
let lastWorkerVerdict: { readonly reason: string; readonly message?: string } | null = null;

function rememberWorkerVerdict(message: unknown): void {
  if (!message || typeof message !== "object") return;
  const msg = message as Record<string, unknown>;
  if (msg["kind"] !== "startup" || msg["ok"] !== false) return;
  const reason = typeof msg["reason"] === "string" ? msg["reason"] : undefined;
  if (reason === undefined) return;
  lastWorkerVerdict = {
    reason,
    ...(typeof msg["message"] === "string" ? { message: msg["message"] } : {})
  };
}

/**
 * The first line the worker wrote to stderr, as a message suffix. A worker
 * that dies at import -- a preload refusal, a missing module -- never reaches
 * the IPC verdict, so this is the only cause its parent can quote. Bounded
 * and single-line: diagnostics, never a log channel.
 */
function describeWorkerStderr(buffered: string): string {
  const line = buffered
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (line === undefined) return "";
  const shown = line.length > 200 ? `${line.slice(0, 200)}...` : line;
  return `; worker stderr: ${shown}`;
}

/** What the parent saw the worker say before it left, as a message suffix. */
export function describeLastWorkerVerdict(): string {
  const verdict = lastWorkerVerdict;
  if (verdict === null) return "";
  return (
    `; the worker had reported: ${verdict.reason}` +
    (verdict.message !== undefined ? ` (${verdict.message})` : "")
  );
}

/** Test-only guard. Production workers disconnect after startup and outlive their parent. */
export function installRunnerWorkerParentDeathHandler(options: {
  readonly parentPid?: number;
  readonly onDie: (reason: string) => void;
  readonly pollMs?: number;
  readonly testOnly?: boolean;
}): () => void {
  if (options.testOnly !== true) return () => {};
  const parentPid = options.parentPid ?? process.ppid;
  let armed = true;
  const die = (reason: string): void => {
    if (!armed) return;
    armed = false;
    try {
      options.onDie(reason);
    } finally {
      process.exit(0);
    }
  };
  const onDisconnect = (): void => die("parent-gone");
  const onHangup = (): void => die("sighup");
  const onTerminate = (): void => die("sigterm");
  process.on("disconnect", onDisconnect);
  process.on("SIGHUP", onHangup);
  process.on("SIGTERM", onTerminate);
  const poll = setInterval(() => {
    // `process.ppid` changes to 1 once the parent is reaped, and a reparented
    // worker is by definition an orphan.
    if (process.ppid !== parentPid || process.ppid === 1) die("parent-gone");
  }, options.pollMs ?? 1_000);
  poll.unref?.();
  return () => {
    armed = false;
    clearInterval(poll);
    process.removeListener("disconnect", onDisconnect);
    process.removeListener("SIGHUP", onHangup);
    process.removeListener("SIGTERM", onTerminate);
  };
}

/**
 * A worker may not outlive `maxLifetimeMs`. The timer is NOT unref'd: a worker
 * that has parked on an empty promise must be woken by something, and this is
 * the last line of defence between a leak and an OOM.
 * Ready replaces the default ceiling with hardExpiresAt and preserves injected test bounds.
 */
export function installRunnerWorkerLifetimeDeadline(options: {
  readonly onDie: (reason: string) => void | Promise<void>;
  readonly maxLifetimeMs?: number;
  readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}): () => void {
  const set = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clear = options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const maxDelay = 2_147_483_647;
  let remaining = options.maxLifetimeMs ?? REMOTE_RUNNER_MAX_LIFETIME_MS;
  const fire = (): void => {
    if (remaining > maxDelay) {
      remaining -= maxDelay;
      timer = set(fire, Math.min(remaining, maxDelay));
      return;
    }
    // A serving worker must finish its bounded drain before exiting.
    let pending: Promise<void> | void = undefined;
    try {
      pending = options.onDie("lifetime-exceeded");
    } finally {
      if (pending) void pending.finally(() => process.exit(0));
      else process.exit(0);
    }
  };
  let timer = set(fire, Math.min(remaining, maxDelay));
  return () => clear(timer);
}

/** Host identity, for the record's operator-facing message only. */
export function remoteRunnerHost(): string {
  return hostname();
}
