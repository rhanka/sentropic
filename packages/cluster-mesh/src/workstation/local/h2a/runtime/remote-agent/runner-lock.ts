/**
 * H2A-RA r4 (BRIEF §3 "Startup rules", RED test RA-R4-01): the exclusive
 * runner lock.
 *
 * Exactly one local runner may own the keyring/runner pair at a time. A second
 * `up` must refuse rather than open a second trunk: two runners would publish
 * two catalogues for one node key and the broker would see one identity
 * claiming two links.
 *
 * Ownership is a HELD advisory record, not a bounded critical section. The
 * lock file therefore cannot be the store's own lock (`withLockSync` already
 * released that the moment `up` returned), so this module uses the record
 * layout that module documents — complete, fsynced, published by an exclusive
 * hard link, never replacing a live owner — and takes the exclusive-create
 * fallback where the filesystem cannot link.
 *
 * A killed worker cannot release its record, and nobody else can do it on its
 * behalf. So a record is reclaimed when, and only when, its owner is PROVEN
 * dead on this host (`ownerProvenDead`). Every doubt keeps the refusal, and the
 * operator still sees the holder.
 */

import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import { syncDirectory } from "../identity/durable.js";
import { withLockSync } from "../local-files/locks.js";
import { classifyLiveness, endedInThisBoot, liveRunnerProcess, makeLockRec, me, parseLockRec, type LockRec } from "../local-files/succession-lock.js";
import type { NodeKeyOptions } from "./keyring.js";
import { resolveNodeKeyDir } from "./keyring.js";

export const RUNNER_LOCK_FILENAME = ".runner.lock";
/** How long a competing `up` waits for an owner that is releasing right now. */
export const RUNNER_LOCK_WAIT_MS = 250 as const;
export const RUNNER_LOCK_POLL_MS = 20 as const;
/** Highest share list version this code reads and may write. */
export const SHARE_FILE_VERSION = 5;

export interface RunnerLockOwner {
  readonly pid: number;
  readonly hostname: string;
  readonly startedAt: string;
  readonly token: string;
  /**
   * Highest share list version the publisher can read. Absent from records
   * written before this field existed, which is how an older agent is told
   * apart from a current one.
   */
  readonly reads?: number;
}

export interface RunnerLockHandle {
  /** Path of the published record. */
  readonly path: string;
  /** The record this handle published, for status and tests. */
  readonly owner: RunnerLockOwner;
  /** Is the record still exactly this handle's? */
  held(): boolean;
  /** Removes the record only while it is still this handle's. Idempotent. */
  release(): void;
}

export type RunnerLockResult =
  | { readonly ok: true; readonly handle: RunnerLockHandle }
  | {
      readonly ok: false;
      readonly reason: "runner-lock-held" | "runner-lock-unavailable";
      readonly holder?: RunnerLockOwner;
      readonly message: string;
    };

/**
 * BRIEF §3: "exactly one runner owns the active keyring/runner lock". The lock
 * therefore sits in the KEYRING directory, next to the Ed25519 identity it
 * guards, not in the runtime `remote-control/` store: a lock in a second place
 * would let one runner hold the keyring while another held the store.
 */
export function resolveRunnerLockPath(options: NodeKeyOptions = {}): string {
  return join(resolveNodeKeyDir(options), RUNNER_LOCK_FILENAME);
}

/**
 * The record on disk. `provenance` (machine, boot, pid namespace, process start)
 * is what tells a live owner from a reused pid; versions before 0.48.2 did not
 * write it. It stays internal: `status` prints the owner, not the machine id.
 */
interface RunnerLockRecord extends RunnerLockOwner {
  readonly provenance?: LockRec | "malformed";
}

function parseProvenance(raw: unknown, pid: number): LockRec | "malformed" {
  try {
    const rec = parseLockRec(raw);
    return rec.pid === pid ? rec : "malformed";
  } catch {
    return "malformed";
  }
}

function parseOwner(raw: string): RunnerLockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec["pid"] !== "number" ||
    !Number.isSafeInteger(rec["pid"]) ||
    typeof rec["hostname"] !== "string" ||
    typeof rec["startedAt"] !== "string" ||
    typeof rec["token"] !== "string"
  ) {
    return null;
  }
  return {
    pid: rec["pid"],
    hostname: rec["hostname"],
    startedAt: rec["startedAt"],
    token: rec["token"],
    ...(typeof rec["reads"] === "number" && Number.isSafeInteger(rec["reads"]) && rec["reads"] >= 1 ? { reads: rec["reads"] } : {}),
    ...(rec["provenance"] !== undefined ? { provenance: parseProvenance(rec["provenance"], rec["pid"]) } : {})
  };
}

export function pidIsAbsent(pid: number): boolean {
  if (pid <= 0) return false; // a group or a wildcard, never one process
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Is the owner of this record certainly gone? `false` means "alive or unknown".
 *
 * - Another hostname: unknown, whatever its pid looks like from here.
 * - No provenance (record of an earlier version): only an absent pid is a proof.
 *   A pid that exists may have been reused, but nothing in the record shows it.
 * - Provenance of this very boot and pid namespace: an absent pid is a proof, and
 *   so is a pid whose process started at another time (the pid was reused).
 * - Otherwise the store's own classifier decides, which adds one case: the same
 *   machine, rebooted since.
 */
function ownerProvenDead(record: RunnerLockRecord): boolean {
  if (record.hostname !== hostname()) return false;
  const seen = record.provenance;
  if (seen === undefined) return pidIsAbsent(record.pid);
  if (seen === "malformed") return false;
  return runnerIdentityEnded(seen);
}

export function runnerIdentityEnded(seen: LockRec): boolean {
  return endedInThisBoot(seen) || classifyLiveness(seen, me(), { protocol: "identity" }).verdict === "dead";
}

function readRecord(path: string): RunnerLockRecord | null {
  try {
    return parseOwner(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Snapshot only a live, start-verified worker before the kill flag can make it exit. */
export function liveRunnerIdentity(options: NodeKeyOptions, pid: number): LockRec | undefined {
  const owner = readRecord(resolveRunnerLockPath(options));
  const seen = owner?.provenance;
  if (!seen || seen === "malformed" || seen.pid !== pid || owner.hostname !== hostname() ||
      seen.token !== owner.token) return;
  return liveRunnerProcess(seen, me()) ? seen : undefined;
}

/** Is there a record whose owner is proven dead on this host? */
export function deadRunnerLock(options: NodeKeyOptions): RunnerLockOwner | undefined {
  const record = readRecord(resolveRunnerLockPath(options));
  return record && ownerProvenDead(record) ? record : undefined;
}

/**
 * The running agent, when it cannot read everything this version may write.
 * No agent, a dead owner, or an owner advertising `reads` up to
 * `SHARE_FILE_VERSION` answers `null`. A live record without `reads` (every
 * version before this field existed) and an unreadable record both count as
 * older: writing the current format for them would stop every share.
 */
export function outdatedAgent(options: NodeKeyOptions = {}): { readonly startedAt?: string } | null {
  let raw: string;
  try {
    raw = readFileSync(resolveRunnerLockPath(options), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : {};
  }
  const record = parseOwner(raw);
  if (record === null) return {};
  if (ownerProvenDead(record)) return null;
  if ((record.reads ?? 0) >= SHARE_FILE_VERSION) return null;
  return { startedAt: record.startedAt };
}

/** The exact refusal text for `on` / `autostart` while an older agent runs. */
export function outdatedAgentMessage(verb: "on" | "autostart", outdated: { readonly startedAt?: string }): string {
  const since = outdated.startedAt
    ? `${outdated.startedAt.replace("T", " ").replace(/(\.\d+)?Z$/, " UTC")}`
    : "an unknown date";
  return `h2a remote ${verb}: nothing was changed.\nThe Remote agent running since ${since} is an older version and cannot read the share list this command writes.\nWriting it would stop every session you share now. Restart the agent once, in a terminal on this workstation.\nThis ends the current shares:\n  h2a remote down\n  h2a remote up --confirm up\nThen share your sessions again.`;
}

/**
 * Remove the record of an owner proven dead on this host. Returns whether it was
 * removed.
 *
 * Two `up` can see the same dead record. Removals are serialized, and each one
 * proves the death again on the record it is about to remove: the second finds
 * the record its rival published meanwhile, and leaves it alone.
 */
export function removeDeadRunnerLock(options: NodeKeyOptions = {}): boolean {
  const path = resolveRunnerLockPath(options);
  if (!deadRunnerLock(options)) return false;
  try {
    return withLockSync(
      `${path}.reclaim`,
      () => {
        if (!deadRunnerLock(options)) return false;
        unlinkSync(path);
        syncDirectory(dirname(path));
        return true;
      },
      { timeoutMs: RUNNER_LOCK_WAIT_MS }
    );
  } catch {
    return false; // not reclaimed: the caller keeps refusing
  }
}

/** Report the current holder without claiming anything. */
export function readRunnerLockOwner(
  options: NodeKeyOptions = {}
): RunnerLockOwner | null {
  const record = readRecord(resolveRunnerLockPath(options));
  if (record === null) return null;
  const { provenance: _internal, ...owner } = record;
  return owner;
}

/**
 * Does a lock record exist at all? Distinct from `readRunnerLockOwner`, which
 * answers `null` for both "no record" and "unreadable record". The difference
 * matters: an absent record is claimable, an unreadable one belongs to someone
 * whose release we cannot see, so it is never waited out.
 */
function recordExists(options: NodeKeyOptions): boolean {
  return existsSync(resolveRunnerLockPath(options));
}

function publish(path: string, owner: RunnerLockOwner): "published" | "exists" {
  // The lock lives in the keyring directory, which a fresh node has not created
  // yet: publishing must not depend on the caller having made it first.
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch {
    // a parent that cannot be created is reported by the write below
  }
  const record: RunnerLockRecord = { ...owner, provenance: makeLockRec(owner.token) };
  const raw = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  const staging = `${path}.tmp-${owner.token}`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    writeFileSync(fd, raw);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(staging, path); // exclusive: never replaces an existing owner
    return "published";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "exists";
    if ((err as NodeJS.ErrnoException).code === "EPERM" || (err as NodeJS.ErrnoException).code === "ENOTSUP") {
      // Filesystem without hard links: exclusive-create is still a publish, and
      // a record that appeared meanwhile is still someone else's.
      let direct: number;
      try {
        direct = openSync(path, "wx", 0o600);
      } catch (fallbackErr) {
        if ((fallbackErr as NodeJS.ErrnoException).code === "EEXIST") return "exists";
        throw fallbackErr;
      }
      try {
        writeFileSync(direct, raw);
        fsyncSync(direct);
      } finally {
        closeSync(direct);
      }
      return "published";
    }
    throw err;
  } finally {
    try {
      // The link is the record now; the staging name is never visible as one.
      unlinkSync(staging);
    } catch {
      // ignore cleanup failure
    }
  }
}

export interface AcquireRunnerLockOptions extends NodeKeyOptions {
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => void;
  /**
   * Runs INSIDE the claim, once the record is published, before the handle is
   * returned. That is where a fresh `up` revokes every previous share (BRIEF
   * §3: a fresh up starts with zero shared entries): the record that makes this
   * claim the only runner and the revocation become the same event, and a claim
   * that LOSES never runs it — a refused `up` must not strip the shares of the
   * runner that is actually serving.
   */
  readonly onClaim?: () => void;
}

function heldRefusal(path: string, holder: RunnerLockOwner | null): RunnerLockResult {
  return {
    ok: false,
    reason: "runner-lock-held",
    ...(holder !== null ? { holder } : {}),
    message:
      `runner-lock-held: a local runner already owns ${path}` +
      (holder !== null ? ` (pid ${holder.pid} on ${holder.hostname})` : "") +
      "; run `h2a remote down` first"
  };
}

const defaultSleep = (ms: number): void => {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
};

/**
 * Claim the runner slot. A live record is a refusal, never a takeover. The
 * record of an owner proven dead on this host is removed first: the publication
 * below stays exclusive, so one claimant wins.
 */
export function acquireRunnerLock(options: AcquireRunnerLockOptions = {}): RunnerLockResult {
  const path = resolveRunnerLockPath(options);
  const waitMs = options.waitMs ?? RUNNER_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? RUNNER_LOCK_POLL_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  const owner: RunnerLockOwner = {
    pid: process.pid,
    hostname: hostname(),
    startedAt: new Date(startedAtMs).toISOString(),
    token: randomBytes(16).toString("hex"),
    reads: SHARE_FILE_VERSION
  };

  // Try BEFORE any side effect: a claim that cannot win must not act. Revoking
  // shares for an `up` that is then refused would let a refused `up` strip the
  // shares of the runner that is actually serving.
  for (;;) {
    const holder = readRunnerLockOwner(options);
    if (holder !== null) {
      if (removeDeadRunnerLock(options)) continue;
      if (now() - startedAtMs < waitMs) {
        sleep(pollMs);
        continue;
      }
      return heldRefusal(path, holder);
    }
    if (recordExists(options)) {
      // Present but unparseable: no owner to report, no release to wait for.
      return heldRefusal(path, null);
    }
    let published: "published" | "exists";
    try {
      published = publish(path, owner);
    } catch (err) {
      return {
        ok: false,
        reason: "runner-lock-unavailable",
        message: `runner-lock-unavailable: cannot publish ${path} (${
          err instanceof Error ? err.message : String(err)
        })`
      };
    }
    if (published === "published") break;
    if (now() - startedAtMs >= waitMs) return heldRefusal(path, readRunnerLockOwner(options));
    sleep(pollMs);
  }

  // The record is ours now, so the side effect that makes the claim true runs
  // OUTSIDE the wait loop: a losing `up` never reaches it, and a corrupt record
  // cannot replay it once per poll. A side effect that fails takes the record
  // back down with it -- a claim whose revocation did not happen must not be
  // visible as the active runner.
  try {
    options.onClaim?.();
  } catch (err) {
    if (readRunnerLockOwner(options)?.token === owner.token) {
      try {
        unlinkSync(path);
      } catch {
        // a claim that is already gone is the state we wanted
      }
    }
    return {
      ok: false,
      reason: "runner-lock-unavailable",
      message: `runner-lock-unavailable: claim side effect failed (${
        err instanceof Error ? err.message : String(err)
      })`
    };
  }

  const handle: RunnerLockHandle = {
    path,
    owner,
    held: () => readRunnerLockOwner(options)?.token === owner.token,
    release: () => {
      if (readRunnerLockOwner(options)?.token !== owner.token) return;
      try {
        unlinkSync(path);
      } catch {
        // a release that cannot unlink must not throw on a shutdown path
      }
    }
  };
  return { ok: true, handle };
}
