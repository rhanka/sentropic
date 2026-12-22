/** Identity binding fence, FINAL v6 (A+B). Strict v2/v4 discrimination,
 * qualified death proofs, bounded legacy NSpid evidence, shared succession,
 * durable journal/slot repair before retirement, and monotone diagnostics.
 * Upgrade retains its own protocol bindings. No operator call or signal is
 * used by automatic recovery; every unsupported blocker waits for release.
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  constants,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  fstatSync,
  linkSync,
  lstatSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { sweepOrphanFiles } from "./orphan-gc.js";
import { neutralizedBindingTails, repairBindingSlots, prepareBindingSlots, type PreparedBindingSlots } from "../identity/binding-commit.js";
import { BindingCommitIntegrityError, BindingFenceStaleError } from "../identity/possession.js";
import { appendDurable, ensureDurableDirectory, syncDirectory, redactIdentityStorageError } from "../identity/durable.js";
import { captureLegacyLock, collectLegacyEvidence, legacyCaptureHeld, legacyCapacityExceeded, type LegacyCapture, type LegacyEvidenceResult } from './legacy-identity-evidence.js';

import {
  LockCancelledError,
  LockTimeoutError,
  logicalLockId,
  notifyObserver,
  type LockObservation
} from "./locks.js";
import {
  classifyLiveness,
  errnoOf,
  parseLegacyLockHolder,
  parseLockRec,
  procStartInfo,
  procIdentityStartInfo,
  publishLockRecord,
  readBootId,
  readHostId,
  readPidNs,
  readTimeNs,
  succPathFor,
  succeedDeadToken,
  type FenceElectionIo,
  type HostKind,
  type LegacyLockHolder,
  type LockRec,
  type PrefixLockLease,
  type PublishStatus,
  type BreakLockAsOperatorOptions,
  type OperatorBreakResult,
  type SelfIdent
} from "./succession-lock.js";

/** The one identity fence protocol (also carried by every v2 record). */
export const IDENTITY_BINDING_FENCE_PROTOCOL = "identity-binding-fence-v1";

/** New lock records are 0600 (R2). */
const LOCK_RECORD_MODE = 0o600;
/** Filesystems eligible for automatic recovery (R1); compared as f_type >>> 0. */
const QUALIFIED_FS_TYPES: ReadonlySet<number> = new Set([
  0xef53, // ext2/3/4
  0x58465342, // XFS
  0x9123683e, // Btrfs
  0xf2f52010 // F2FS
]);
/** `link(2)` failure codes that authorize the exclusive-create fallback (R2). */
const LINK_FALLBACK_CODES: ReadonlySet<string> = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
/** Read errors that are genuine storage failures (the wait aborts; R3). */
const STORAGE_READ_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS", "EIO", "ENOSPC", "ENOTDIR", "EISDIR"]);

const MACHINE_ID_RE = /^[0-9a-f]{32}$/;
const PLATFORM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PID_NS_RE = /^pid:\[\d+\]$/;
const TIME_NS_RE = /^time:\[\d+\]$/;
const PROC_START_RE = /^proc:[0-9]+$/;
const GEN_RE = /^[A-Za-z0-9_-]{12,128}$/;

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_MS = 50;
/** Suggested bounded retry delay for `interval` refusals (R7). */
const RETRY_AFTER_MS = 1000;
// One worker cancellation signal identifies one external attempt across retries.
const LEGACY_PASS_QUOTAS = new WeakMap<AbortSignal,{passes:number}>();

type RecordPlatform = "linux" | "darwin" | "win32" | "other";
type RecordPublication = "link" | "o-excl";

/** The v2 identity lock record (R2 contract). Strictly validated; never mixed
 *  with `hostname`/`startedAt`/`acquiredAt` or any unknown field. */
export interface IdentityLockRec {
  readonly recordVersion: 2;
  readonly protocol: typeof IDENTITY_BINDING_FENCE_PROTOCOL;
  readonly platform: RecordPlatform;
  readonly publication: RecordPublication;
  readonly hostKind: HostKind;
  readonly host: string | null;
  readonly boot: string | null;
  readonly ns: string | null;
  readonly timeNs: string | null;
  readonly pid: number;
  readonly start: string | null;
  readonly token: string;
  readonly fenceEpoch: string;
  readonly at: number;
  readonly target?: string;
  readonly operator?: true;
}

const V2_KEYS: ReadonlySet<string> = new Set([
  "recordVersion", "protocol", "platform", "publication", "hostKind", "host",
  "boot", "ns", "timeNs", "pid", "start", "token", "fenceEpoch", "at",
  "target", "operator"
]);

function recordPlatform(): RecordPlatform {
  const p = process.platform;
  return p === "linux" || p === "darwin" || p === "win32" ? p : "other";
}

/**
 * This process's fresh identity context (R2: renewed at every decision; the
 * machine-id falls back to /var/lib/dbus/machine-id when /etc/machine-id is
 * absent). Never memoized, unlike the upgrade path's `me()`.
 */
export function identitySelf(): SelfIdent {
  const host = readHostId({ machineIdPaths: ["/etc/machine-id", "/var/lib/dbus/machine-id"] });
  return {
    host: host.host,
    hostKind: host.hostKind,
    boot: readBootId(),
    ns: readPidNs(),
    timeNs: readTimeNs(),
    pid: process.pid,
    start: procStartInfo(process.pid)?.start ?? null
  };
}

/** Fresh 128-bit token; `token === fenceEpoch` (R2). */
function newIdentityToken(): string {
  return randomBytes(16).toString("hex");
}

function makeIdentityRecord(
  self: SelfIdent,
  token: string,
  target?: string,
  publication: RecordPublication = "link"
): IdentityLockRec {
  const platform = recordPlatform();
  // Outside Linux no anchor is given an artificial Linux format (R2): boot,
  // namespace, time namespace and start stay null there.
  return {
    recordVersion: 2,
    protocol: IDENTITY_BINDING_FENCE_PROTOCOL,
    platform,
    publication,
    hostKind: platform === 'linux' ? self.hostKind : 'weak',
    host: platform === 'linux' && self.hostKind === "machine-id" ? self.host : null,
    boot: platform === "linux" ? self.boot : null,
    ns: platform === "linux" ? self.ns : null,
    timeNs: platform === "linux" ? self.timeNs : null,
    pid: self.pid,
    start: platform === "linux" ? self.start : null,
    token,
    fenceEpoch: token,
    at: Date.now(),
    ...(target !== undefined ? { target } : {})
  };
}

function parseIdentityRecord(raw: unknown): IdentityLockRec | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (!Object.keys(o).every((key) => V2_KEYS.has(key))) return undefined;
  if (o.recordVersion !== 2 || o.protocol !== IDENTITY_BINDING_FENCE_PROTOCOL) return undefined;
  const platform = o.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32" && platform !== "other") return undefined;
  const publication = o.publication;
  if (publication !== "link" && publication !== "o-excl") return undefined;
  const hostKind = o.hostKind;
  if (hostKind !== "machine-id" && hostKind !== "weak") return undefined;
  if (hostKind === "machine-id") {
    if (typeof o.host !== "string") return undefined;
    if (platform === "linux" ? !MACHINE_ID_RE.test(o.host) : !PLATFORM_UUID_RE.test(o.host)) return undefined;
    if (platform === "linux" && /^0+$/.test(o.host)) return undefined;
  } else if (o.host !== null) return undefined;
  if (o.boot !== null && (typeof o.boot !== "string" || !BOOT_ID_RE.test(o.boot))) return undefined;
  if (o.ns !== null && (typeof o.ns !== "string" || !PID_NS_RE.test(o.ns))) return undefined;
  if (o.timeNs !== null && (typeof o.timeNs !== "string" || !TIME_NS_RE.test(o.timeNs))) return undefined;
  if (typeof o.pid !== "number" || !Number.isSafeInteger(o.pid) || o.pid <= 0) return undefined;
  if (o.start !== null && (typeof o.start !== "string" || !PROC_START_RE.test(o.start))) return undefined;
  if (typeof o.token !== "string" || !/^[0-9a-f]{32}$/.test(o.token)) return undefined;
  if (o.fenceEpoch !== o.token) return undefined;
  if (typeof o.at !== "number" || !Number.isFinite(o.at)) return undefined;
  if (o.target !== undefined && (typeof o.target !== "string" || !GEN_RE.test(o.target))) return undefined;
  if (o.operator !== undefined && (o.operator !== true || o.target === undefined)) return undefined;
  return {
    recordVersion: 2,
    protocol: IDENTITY_BINDING_FENCE_PROTOCOL,
    platform,
    publication,
    hostKind,
    host: o.host as string | null,
    boot: o.boot as string | null,
    ns: o.ns as string | null,
    timeNs: o.timeNs as string | null,
    pid: o.pid,
    start: o.start as string | null,
    token: o.token,
    fenceEpoch: o.token,
    at: o.at,
    ...(o.target !== undefined ? { target: o.target as string } : {}),
    ...(o.operator === true ? { operator: true } : {})
  };
}

/** Diagnostic view of what blocks an identity acquisition (never a raw machine-id). */
export type IdentityLockRead =
  | "absent"
  | "corrupt"
  | "unknown"
  | { kind: "io-error"; code: string }
  | { kind: "v2"; rec: IdentityLockRec; bytes: Buffer }
  | { kind: "adapter"; rec: LockRec; bytes: Buffer }
  | { kind: "legacy"; holder: LegacyLockHolder; bytes: Buffer; eligible?: boolean }
  | { kind: "cull"; bytes: Buffer };

const CULL_KEYS: ReadonlySet<string> = new Set(["protocol", "fenceEpoch", "pid", "acquiredAt"]);

/**
 * Reader for `identity/.lock` and its SUCC chain. Distinguishes (R6): the v2
 * record, the 0.98.5 succession format (adapter — publication link is
 * recognized, anchors are used as-is, never completed), the legacy binding
 * record, the historical cull fence, an explicit unknown version/protocol
 * (never downgraded), corruption, absence and I/O errors.
 */
export function readIdentityLock(path: string): IdentityLockRead {
  let bytes: Buffer;
  let fd:number|undefined;
  try {
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    if(!fstatSync(fd).isFile())return 'corrupt';
    bytes = readFileSync(fd);
  } catch (e) {
    const code = errnoOf(e);
    if (code === "ENOENT") return "absent";
    if(code==='ELOOP')return 'corrupt';
    return { kind: "io-error", code };
  }finally{if(fd!==undefined)closeSync(fd);}
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return "corrupt";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "corrupt";
  const o = parsed as Record<string, unknown>;
  const keys = Object.keys(o);
  if ("recordVersion" in o) {
    if (o.recordVersion === 2 && o.protocol === IDENTITY_BINDING_FENCE_PROTOCOL) {
      const rec = parseIdentityRecord(parsed);
      return rec ? { kind: "v2", rec, bytes } : "corrupt";
    }
    return "unknown";
  }
  const legacyKeys = new Set(["pid", "hostname", "startedAt", "protocol", "fenceEpoch"]);
  if ('protocol' in o && o.protocol !== IDENTITY_BINDING_FENCE_PROTOCOL) return 'unknown';
  if (keys.includes("pid") && keys.includes("hostname") && keys.includes("startedAt")
    && keys.every((key) => legacyKeys.has(key))) {
    try {
      const eligible = keys.length === 5 && Number.isInteger(o.pid) && (o.pid as number) >= 1 && (o.pid as number) <= 4194304
        && typeof o.hostname === 'string' && o.hostname.length > 0
        && typeof o.startedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(o.startedAt)
        && Number.isFinite(Date.parse(o.startedAt)) && new Date(o.startedAt).toISOString() === o.startedAt
        && typeof o.fenceEpoch === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(o.fenceEpoch)
        && bytes.equals(Buffer.from(JSON.stringify({pid:o.pid,hostname:o.hostname,startedAt:o.startedAt,protocol:o.protocol,fenceEpoch:o.fenceEpoch})));
      if (keys.length === 5 && !eligible) return 'corrupt';
      return { kind: "legacy", holder: parseLegacyLockHolder(parsed, bytes), bytes, eligible };
    } catch {
      return "corrupt";
    }
  }
  if (keys.length === CULL_KEYS.size && keys.every((key) => CULL_KEYS.has(key))) {
    return { kind: "cull", bytes };
  }
  if ('protocol' in o) return 'unknown';
  const required = ['host','boot','ns','timeNs','pid','start','token','at'];
  const allowed = new Set([...required, 'hostKind','target','operator']);
  if (!required.every(key => key in o) || !keys.every(key => allowed.has(key))) return 'corrupt';
  try {
    return { kind: "adapter", rec: parseLockRec(parsed), bytes };
  } catch {
    return "corrupt";
  }
}

/** Chain-link view for the shared election engine; unknown formats fail closed. */
function identityChainView(path: string): LockRec | "absent" | "corrupt" {
  const read = readIdentityLock(path);
  if (read === "absent") return "absent";
  if (read === "unknown" || read === "corrupt" || read.kind === "io-error"
    || read.kind === "legacy" || read.kind === "cull") {
    return "corrupt";
  }
  if (read.kind === "adapter") return read.rec;
  return { ...identityLockView(read.rec), platform: read.rec.platform, publication: read.rec.publication } as LockRec;
}

/** LockRec-shaped view of a v2 record for the classifier (host may be null: weak). */
function identityLockView(rec: IdentityLockRec): LockRec {
  return {
    host: rec.host ?? "",
    hostKind: rec.hostKind,
    boot: rec.boot,
    ns: rec.ns,
    timeNs: rec.timeNs,
    pid: rec.pid,
    start: rec.start,
    token: rec.token,
    ...(rec.target !== undefined ? { target: rec.target } : {}),
    ...(rec.operator === true ? { operator: true } : {}),
    at: rec.at
  };
}

function identityVerdict(read: Exclude<IdentityLockRead, "absent" | { kind: "io-error" }>, self: SelfIdent): "dead" | "live" | "undecidable" {
  if (read === "corrupt" || read === "unknown" || read.kind === "legacy" || read.kind === "cull") {
    return "undecidable";
  }
  if(read.kind==='v2' && read.rec.platform!=='linux')return 'undecidable';
  const rec = read.kind === "v2" ? identityLockView(read.rec) : read.rec;
  return classifyLiveness(rec, self, { protocol: "identity" }).verdict;
}

/**
 * R1 filesystem guard: automatic recovery is authorized only when the REAL
 * identity directory sits on an explicitly whitelisted local filesystem.
 * tmpfs, NFS, SMB, FUSE, OverlayFS, virtiofs, 9p, ZFS and unknown types or a
 * statfs error all refuse it (wait for normal release instead).
 */
export function identityFsQualified(dir: string): boolean {
  try {
    return QUALIFIED_FS_TYPES.has(statfsSync(dir).type >>> 0);
  } catch {
    return false;
  }
}

function fsyncDirectory(dir: string): void {
  // Windows: no directory open/fsync is required or possible (R2 matrix).
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch (e) {
    const code = errnoOf(e);
    // Darwin: a documented incapacity is tolerated, never a masked failure.
    if (process.platform === "darwin" && (code === "EINVAL" || code === "ENOTSUP" || code === "EOPNOTSUPP")) return;
    throw e;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
    }
  }
}

function ensureIdentityDir(dir: string): void { ensureDurableDirectory(dir); }

/**
 * Publication (R2): tmp (wx, byte-count-checked write, fsync, close) then
 * `link(2)`, then a directory fsync. On a qualified link incapacity the
 * exclusive-create fallback registers `publication:"o-excl"` — such records
 * are never recovered automatically. EEXIST stays a contention signal; real
 * storage errors are never masked.
 */
export type IdentityPublishStatus = PublishStatus & { publication?: RecordPublication };

export function publishIdentityRecord(path: string, rec: IdentityLockRec, atomicOnly=false): IdentityPublishStatus {
  const pub = publishLockRecord(path, rec as unknown as LockRec, LOCK_RECORD_MODE);
  if (pub.status === "ok") {
    fsyncDirectory(dirname(path));
    return { ...pub, publication: "link" };
  }
  if (pub.status !== "error" || !LINK_FALLBACK_CODES.has(pub.code)) return pub;
  if(atomicOnly)return pub;
  const fallback = { ...rec, publication: "o-excl" as const };
  const data = JSON.stringify(fallback);
  let fd: number | undefined;
  try {
    fd = openSync(path, "wx", LOCK_RECORD_MODE);
    let truncated = false;
    try {
      const written = writeSync(fd, data);
      truncated = written !== Buffer.byteLength(data);
      if (!truncated) fsyncSync(fd);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
      fd = undefined;
    }
    if (truncated) {
      try {
        unlinkSync(path);
      } catch {
        // best-effort
      }
      return { status: "error", code: "ENOSPC" };
    }
    fsyncDirectory(dirname(path));
    return { status: "ok", publication: "o-excl" };
  } catch (e) {
    const code = errnoOf(e);
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
    }
    if (code === "EEXIST") return { status: "exists" };
    return { status: "error", code };
  }
}

// ---------------------------------------------------------------------------
// Diagnostics (R7): structured, bounded, expurgated. No raw machine-id and no
// absolute path ever reach a session surface.
// ---------------------------------------------------------------------------

let DIAGNOSTIC_KEY: Buffer | undefined;

/** Ephemeral per-process fingerprint key (R7; a standalone CLI uses its own). */
function diagnosticFingerprint(machineId: string, key?: Buffer): string {
  DIAGNOSTIC_KEY ??= randomBytes(32);
  return createHmac("sha256", key ?? DIAGNOSTIC_KEY)
    .update(`h2a-identity-diagnostic-v1\0${machineId}`)
    .digest("hex")
    .slice(0, 16);
}

export interface IdentityBlockerInfo {
  readonly blockerType: "LOCK" | "SUCC" | "unknown";
  readonly pid: number | "unknown";
  readonly machineClass: "local" | "other" | "unknown";
  readonly machineFingerprint?: string;
  readonly bootClass: "current" | "other" | "unknown";
  readonly ns: string | "unknown";
  readonly start: string | "unknown";
  readonly generation: string;
  readonly target: string | "unknown";
  readonly reasonCode: string;
  readonly reason: string;
  readonly retryCondition: "interval" | "blocker-change";
}

export interface IdentityLockDiagnostic extends IdentityBlockerInfo {
  readonly phase?: "registry_lock_wait" | "fence_wait" | "worker";
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly lock: string;
  readonly stable: boolean;
  readonly retryAfterMs?: number;
  /** R6 conditional literal, present only for a stable legacy blocker. */
  readonly legacyNote?: string;
  /** Operator command with a root placeholder, never an absolute path. */
  readonly command?: string;
  /**
   * Milliseconds the observed generation had been held at the LAST observation,
   * from the record's own `at`; absent when it carried no usable value. It only
   * quantifies a busy wait and never influences any verdict.
   */
  readonly holderAgeMs?: number;
}

const LEGACY_NOTE =
  "The same legacy lock was observed throughout this attempt. If its owner is active, "
  + "normal release will allow acquisition. If its owner has stopped, this format lacks "
  + "the provenance required for automatic recovery; retrying without a relevant change "
  + "cannot establish it.";

/**
 * Why an undecidable v2/adapter holder cannot be recovered. This mirrors the
 * classifier's gates (the verdict itself is never decided here) to name the
 * first missing/malformed/mismatched anchor precisely.
 */
function identityUndecidableReason(rec: LockRec, self: SelfIdent): { reasonCode: string; reason: string } {
  if (rec.hostKind !== "machine-id" || self.hostKind !== "machine-id") {
    return { reasonCode: "undecidable-weak-host", reason: "no strong machine identity (machine-id) is known on both sides" };
  }
  if (typeof rec.host !== "string" || !MACHINE_ID_RE.test(rec.host) || !MACHINE_ID_RE.test(self.host)) {
    return { reasonCode: "undecidable-machine", reason: "the machine identity is absent or malformed on one side" };
  }
  if (rec.host !== self.host) {
    return { reasonCode: "foreign-machine", reason: "the holder record belongs to a different machine" };
  }
  if (rec.ns === null || self.ns === null || !PID_NS_RE.test(rec.ns) || !PID_NS_RE.test(self.ns)) {
    return { reasonCode: "undecidable-namespace", reason: "the pid namespace is absent or malformed on one side" };
  }
  if (rec.ns !== self.ns) {
    return { reasonCode: "foreign-namespace", reason: "the holder record was written in a different pid namespace" };
  }
  if (rec.boot === null || self.boot === null || !BOOT_ID_RE.test(rec.boot) || !BOOT_ID_RE.test(self.boot)) {
    return { reasonCode: "undecidable-boot", reason: "the boot identity is absent or malformed on one side" };
  }
  // Same frame, live probe inconclusive: distinguish the start/zombie cases.
  if (rec.start === null) {
    return { reasonCode: "undecidable-start", reason: "the recorded process start time is unknown, so a live PID cannot be attributed" };
  }
  return { reasonCode: "undecidable-probe", reason: "the recorded process could not be proven alive or dead from this frame" };
}

function blockerFromRead(
  read: Exclude<IdentityLockRead, "absent" | { kind: "io-error" }>,
  self: SelfIdent,
  blockerType: "LOCK" | "SUCC",
  diagnosticKey?: Buffer
): IdentityBlockerInfo {
  const unknown: IdentityBlockerInfo = {
    blockerType,
    pid: "unknown",
    machineClass: "unknown",
    bootClass: "unknown",
    ns: "unknown",
    start: "unknown",
    generation: "unknown",
    target: "unknown",
    reasonCode: "corrupt-lock-record",
    reason: "the holder record is empty, unreadable or corrupted",
    retryCondition: "blocker-change"
  };
  if (read === "corrupt") return unknown;
  if (read === "unknown") {
    return { ...unknown, reasonCode: "unknown-record-version", reason: "the holder record carries an unknown version or protocol and is never downgraded" };
  }
  if (read.kind === "cull") {
    return { ...unknown, reasonCode: "cull-legacy-record", reason: "a historical cull fence has no recovery provenance and no break command" };
  }
  if (read.kind === "legacy") {
    return {
      ...unknown,
      pid: read.holder.pid,
      generation: read.holder.token,
      reasonCode: "legacy-generation-unsupported",
      reason: "legacy record is outside the supported automatic recovery class",
      retryCondition: "blocker-change"
    };
  }
  const isV2 = read.kind === "v2";
  const v2 = isV2 ? (read as { rec: IdentityLockRec }).rec : undefined;
  const view = isV2 ? identityLockView(v2 as IdentityLockRec) : (read as { rec: LockRec }).rec;
  const verdict = isV2 && v2?.platform!=='linux' ? 'undecidable' : classifyLiveness(view, self, { protocol: "identity" }).verdict;
  const machineClass: "local" | "other" | "unknown" =
    view.hostKind === "machine-id" && self.hostKind === "machine-id" && typeof view.host === "string" && MACHINE_ID_RE.test(view.host)
      ? view.host === self.host ? "local" : "other"
      : "unknown";
  const bootClass: "current" | "other" | "unknown" =
    view.boot !== null && self.boot !== null && BOOT_ID_RE.test(view.boot) && BOOT_ID_RE.test(self.boot)
      ? view.boot === self.boot ? "current" : "other"
      : "unknown";
  const base = {
    blockerType,
    pid: view.pid,
    machineClass,
    ...(machineClass !== "unknown" && typeof view.host === "string"
      ? { machineFingerprint: diagnosticFingerprint(view.host,diagnosticKey) }
      : {}),
    bootClass,
    ns: view.ns ?? "unknown",
    start: view.start ?? "unknown",
    generation: view.token,
    target: view.target ?? "unknown",
    ...(Number.isFinite(view.at) && view.at > 0 ? { holderAgeMs: Math.max(0, Math.round(Date.now() - view.at)) } : {})
  };
  if(isV2 && v2?.platform!=='linux')return {...base,reasonCode:'platform-unsupported',reason:'automatic identity recovery requires a Linux record and reader',retryCondition:'blocker-change'};
  if (verdict === "live") {
    return {
      ...base,
      reasonCode: "holder-live",
      reason: "the recorded holder process is alive; its normal release will allow acquisition",
      retryCondition: "interval" as const
    };
  }
  if (verdict === "dead") {
    if (isV2 && v2 && v2.publication === "o-excl") {
      return {
        ...base,
        reasonCode: "publication-o-excl",
        reason: "the holder record was published without atomic link publication and is never recovered automatically",
        retryCondition: "blocker-change" as const
      };
    }
    if (process.platform !== "linux" || (isV2 && v2 && v2.platform !== "linux")) {
      return {
        ...base,
        reasonCode: "platform-unsupported",
        reason: "automatic recovery is authorized on Linux only",
        retryCondition: "blocker-change" as const
      };
    }
    return {
      ...base,
      reasonCode: "fs-not-qualified",
      reason: "the identity directory's filesystem does not qualify for automatic recovery",
      retryCondition: "blocker-change" as const
    };
  }
  const { reasonCode, reason } = identityUndecidableReason(view, self);
  const foreign = reasonCode.startsWith("foreign-");
  return {
    ...base,
    reasonCode,
    reason,
    retryCondition: foreign ? "blocker-change" as const : "interval" as const
  };
}

/** R7 common literal; absent values render as "unknown". */
export function diagnosticMessage(d: IdentityLockDiagnostic): string {
  if (d.blockerType === "unknown" && d.reasonCode === d.phase && d.retryAfterMs !== undefined) return `Identity timeout after ${d.elapsedMs} ms (budget ${d.budgetMs} ms, phase ${d.phase}); no blocker observed. Retry is safe after ${d.retryAfterMs} ms.`;
  const unknown = "unknown";
  let text =
    `Identity unavailable after ${d.elapsedMs} ms; budget ${d.budgetMs} ms. `
    + `Lock: ${d.lock}. `
    + `Last observed blocker: ${d.blockerType}, pid=${d.pid === "unknown" ? unknown : d.pid}, `
    + `machine=${d.machineClass}${d.machineFingerprint ? `/${d.machineFingerprint}` : ""}, `
    + `boot=${d.bootClass}, namespace=${d.ns}, start=${d.start}, `
    + `generation=${d.generation}, target=${d.target}. `
    + `Automatic recovery is not authorized: ${d.reasonCode} — ${d.reason}.`;
  if (d.retryCondition === "interval" && d.retryAfterMs !== undefined) {
    text += ` Retry is possible after about ${d.retryAfterMs} ms.`;
  }
  if (d.legacyNote !== undefined) text += ` ${d.legacyNote}`;
  return text;
}

export class IdentityLockTimeoutError extends LockTimeoutError {
  readonly diagnostic: IdentityLockDiagnostic;

  constructor(lockPath: string, diagnostic: IdentityLockDiagnostic) {
    super(diagnostic.lock, undefined, diagnostic.budgetMs);
    this.name = "LockTimeoutError";
    this.diagnostic = diagnostic;
    this.message = diagnosticMessage(diagnostic);
  }
}

/**
 * Code every consumer may branch on. A spent budget while ANOTHER process
 * legitimately holds the identity fence is not the same failure as an empty
 * budget or an unrecoverable blocker: the caller queued behind a live holder,
 * nothing is broken, and the retry is a matter of the holder releasing. The
 * holder pid and its age at the last observation are carried so the operator
 * sees WHO to wait for instead of a bare timeout.
 */
export const IDENTITY_LOCK_BUSY = "identity_lock_busy";

/** `IdentityLockBusyError.code` — stable, never localized. */
export const IDENTITY_LOCK_BUSY_CODE = IDENTITY_LOCK_BUSY;

/**
 * The bounded wait behind the identity fence was spent while a LIVE holder kept
 * the lock (the queueing case). Subclasses `IdentityLockTimeoutError` so every
 * existing `instanceof LockTimeoutError` branch keeps its behaviour (transient,
 * retryable); only the `code` and the holder fields are new.
 */
export class IdentityLockBusyError extends IdentityLockTimeoutError {
  /** Stable machine-readable code: `identity_lock_busy`. */
  readonly code = IDENTITY_LOCK_BUSY_CODE;
  /** The live holder's pid (`"unknown"` when it could not be observed). */
  readonly holderPid: number | "unknown";
  /** Age of the held generation at the LAST observation, in ms (`"unknown"`). */
  readonly holderAgeMs: number | "unknown";

  constructor(lockPath: string, diagnostic: IdentityLockDiagnostic) {
    super(lockPath, diagnostic);
    this.name = "IdentityLockBusyError";
    this.holderPid = diagnostic.blockerType === "LOCK" && typeof diagnostic.pid === "number"
      ? diagnostic.pid : "unknown";
    this.holderAgeMs = typeof diagnostic.holderAgeMs === "number" ? diagnostic.holderAgeMs : "unknown";
    // The base message describes an unauthorized recovery; this is not one. A
    // caller that queued behind a live holder gets the stable token, WHO it waited
    // for, and for how long — never a bare "identity did not become ready".
    this.message = identityLockBusyMessage(this);
  }
}

/**
 * Reason codes of a holder this frame can never prove dead: the record exists,
 * its process was not shown to be gone, and the comparison that would prove a
 * recycled pid is unavailable (or forbidden, as across time namespaces). They are
 * queueing, exactly like `holder-live`.
 */
function identityUndecidableCode(reasonCode: string): boolean {
  return reasonCode.startsWith("undecidable-")
    || reasonCode === "foreign-machine" || reasonCode === "foreign-namespace";
}

/**
 * The busy error as the identity worker / MCP layer reports it: one stable
 * token, the holder pid and its age, so a caller that queued says so instead
 * of forwarding a bare "identity did not become ready within Nms".
 */
export function identityLockBusyMessage(busy: IdentityLockBusyError): string {
  return `${IDENTITY_LOCK_BUSY} (${busy.diagnostic.reasonCode}): identity lock held by pid=${busy.holderPid} `
    + `for ${busy.holderAgeMs} ms; budget ${busy.diagnostic.budgetMs} ms spent in the queue `
    + `(holder pid=${busy.holderPid})`;
}

// ---------------------------------------------------------------------------
// Acquisition.
// ---------------------------------------------------------------------------

/** Backoff schedule shared by WAITERS and the identity worker's own retries. */
export const IDENTITY_WAIT_BACKOFF = {
  /** First wait gap (ms), identical to the historical fixed poll. */
  baseMs: DEFAULT_POLL_MS,
  /** Hard cap on any single wait gap (ms). */
  capMs: 1_000,
  /** Gap growth factor per contiguous round on the SAME blocker. */
  factor: 2
} as const;

/**
 * Gap before the next acquisition round, in ms.
 *
 * A waiting acquirer used to re-read the fence and re-probe `/proc` every 50 ms
 * for the whole budget behind a live holder: ~400 rounds per worker, which is
 * what kept nineteen conductors at 88 % CPU. The gap now DOUBLES on each
 * contiguous round that observes the SAME blocker (so a blocker that changes
 * resets it: a new generation is re-read at once), is capped, and is JITTERED
 * over its upper half so waiters on one generation do not wake in lockstep and
 * re-collide. `jitterRatio = 0` is the bare schedule, which keeps it testable.
 */
export function identityWaitBackoffDelayMs(round: number, jitterRatio: number): number {
  const { baseMs, capMs, factor } = IDENTITY_WAIT_BACKOFF;
  const step = Math.min(capMs, baseMs * factor ** Math.min(Math.max(round, 0), 16));
  const floor = step > baseMs ? Math.ceil(step / 2) : step;
  const span = step - floor;
  const draw = Number.isFinite(jitterRatio) ? Math.min(Math.max(jitterRatio, 0), 1) : 0.5;
  return Math.max(baseMs, Math.min(capMs, step - Math.floor(draw * span)));
}

export interface IdentityFenceOptions {
  readonly onBlocker?: (info: IdentityBlockerInfo, stabilityKey: string) => void;
  readonly diagnosticKey?: Buffer;
  /** Monotone budget bounding the whole wait (default 5000 ms). */
  readonly timeoutMs?: number;
  /**
   * @deprecated Ignored: the wait gap is the jittered exponential
   * `IDENTITY_WAIT_BACKOFF` schedule (`backoffDelayMs` overrides it). Kept so an
   * existing caller compiles.
   */
  readonly pollMs?: number;
  /** L0 passive observation, same contract as the store locks. */
  readonly observe?: (event: LockObservation) => void;
  /**
   * Monotone clock the wait loop reads for its budget and its gaps (default
   * `performance.now`). Injected by tests so a wait costs no real time.
   */
  readonly now?: () => number;
  /**
   * How the wait loop sleeps for `ms` (default: block / `setTimeout`). Injected
   * by tests together with `now` to measure the rounds of a real queue.
   */
  readonly waitMs?: (ms: number) => void;
  /**
   * Gap before the next round (default `identityWaitBackoffDelayMs`, jittered
   * with `Math.random`). Injected by tests for a deterministic schedule.
   */
  readonly backoffDelayMs?: (round: number) => number;
  /** Cooperative cancellation while WAITING (async variant only). */
  readonly signal?: AbortSignal;
  /** Diagnostic label (default: the lock path relative to the store root). */
  readonly relativeLockPath?: string;
  /**
   * Operator quarantine only (`doctor --identity-quarantine --apply`): entry
   * names of identity/commits/ that this acquisition's journal repair leaves
   * untouched because the caller moves them aside under the same fence.
   */
  readonly excludeSlotNames?: readonly string[];
  /** Quarantine leaves historical lock archives untouched, including on refusal. */
  readonly preserveLockArchives?: true;
  /** Quarantine only renames selected slots and leaves the binding journal untouched. */
  readonly preserveBindingJournal?: true;
  /** The requesting binding, if any, which must wait for its own slot repair. */
  readonly bindingKeyHash?: string;
}

export interface IdentityFenceLease extends PrefixLockLease {
  beginMutation(): void;
  endMutation(): void;
  /** Durable-commit proof for the async fence deadline; commitBinding calls it only after its durable append. */
  markDurableCommit(): void;
  /** Publication actually used for this fence (o-excl is never recovered). */
  readonly publication: RecordPublication;
  /** True when acquisition recovered a provably dead previous holder. */
  readonly recovered: boolean;
  /**
   * Typed recovery diagnostic. Present only when the recovery quarantined a
   * previous-boot succession chain (`recovered-previous-boot-chain`).
   */
  readonly recoveryKind?: string;
}

interface BlockerObservation {
  info: IdentityBlockerInfo;
  /** Stability key (token for records; bytes+dev/ino for opaque formats). */
  readonly key: string;
}

function blockerKey(read: Exclude<IdentityLockRead, "absent" | { kind: "io-error" }>, lockPath: string): string {
  if (read === "corrupt" || read === "unknown") {
    const st=statOf(lockPath);
    return `${read}:${sha256Bytes(readBytesOf(lockPath))}:${st ? `${st.dev}/${st.ino}` : 'meta-unobserved'}`;
  }
  if (read.kind === "legacy" || read.kind === "cull") {
    const st = statOf(lockPath);
    return `${read.kind}:${sha256Bytes(read.bytes)}:${st ? `${st.dev}/${st.ino}/${st.uid}/${st.mode}/${st.nlink}/${st.mtimeMs}/${st.ctimeMs}` : "meta-unobserved"}`;
  }
  return `${read.kind}:${read.rec.token}`;
}

function readBytesOf(path: string): Buffer {
  let fd:number|undefined;
  try {
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    return fstatSync(fd).isFile()?readFileSync(fd):Buffer.alloc(0);
  } catch {
    return Buffer.alloc(0);
  }finally{if(fd!==undefined)closeSync(fd);}
}

function statOf(path: string): ReturnType<typeof statSync> | undefined {
  try {
    const st = lstatSync(path);
    return st;
  } catch {
    return undefined;
  }
}

function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type IdentityBlockerRead = Exclude<IdentityLockRead, "absent" | { kind: "io-error" }>;

interface SuccessionScan {
  readonly exhausted?:true;
  readonly blockingPath?: string;
  /** The LOCK holder that blocks (dead or not). */
  readonly lock: IdentityBlockerRead;
  /**
   * The SUCC link effectively blocking succession recovery, when the LOCK
   * holder is dead but a link of the chain is not (R4): the link is the real
   * blocker and is named in the diagnostic. "unknown" marks a chain that
   * failed (corrupt link, or depth 8 reached).
   */
  readonly blockingLink?: IdentityLockRead | "unknown";
}

/** Read the chain up to the SUCC effectively blocking (R4 readFirst). */
function scanSuccession(lockPath: string, self: SelfIdent, first: IdentityBlockerRead, legacyDead=false): SuccessionScan {
  if (first === "corrupt" || first === "unknown" || first.kind === "legacy" && !legacyDead || first.kind === "cull") {
    return { lock: first };
  }
  if (!legacyDead && identityVerdict(first, self) !== "dead") return { lock: first };
  // The LOCK holder is provably dead: walk the SUCC chain one link at a time.
  const generation = typeof first === 'object' && first.kind === 'legacy' ? first.holder.token : (first as {rec:LockRec}).rec.token;
  let t = generation;
  for (let depth = 0; depth < 8; depth++) {
    const path=succPathFor(lockPath,t);
    const link = readIdentityLock(path);
    if (link === "absent") return { lock: first };
    if (link === "corrupt" || link === "unknown" || link.kind === "io-error"
      || link.kind === "legacy" || link.kind === "cull") {
      return { lock: first, blockingLink: link, blockingPath:path };
    }
    if (link.rec.target !== generation || identityVerdict(link, self) !== "dead" || !recoveryAuthorized(link, dirname(lockPath))) return { lock: first, blockingLink: link, blockingPath:path };
    t = link.rec.token;
  }
  return { lock: first, blockingLink: "unknown", exhausted:true };
}

function identityElectionIo(self: SelfIdent, lockPath?: string, ctx?: FenceLoopContext): FenceElectionIo {
  let electedPath: string | undefined; let electedToken: string | undefined; let target: string | undefined;
  const held = (): boolean => {
    if (!lockPath || !electedPath || !electedToken || !target) return false;
    const current=identitySelf();
    if(current.host!==self.host || current.hostKind!==self.hostKind || current.boot!==self.boot || current.ns!==self.ns || current.timeNs!==self.timeNs)return false;
    const original = identityChainView(lockPath); const elected = identityChainView(electedPath);
    return original !== 'absent' && original !== 'corrupt' && original.token === target
      && elected !== 'absent' && elected !== 'corrupt' && elected.token === electedToken && elected.target === target
      && readIdentityLock(succPathFor(lockPath, electedToken)) === 'absent';
  };
  return {
    ...(lockPath ? {beforeElection:(g:string):boolean=>{
      if(ctx && ctx.now()>=ctx.deadline)return false;
      // Quarantine moves successors before the lock. Until it moves the
      // lock last, an ordinary acquirer must not elect itself through a
      // temporarily shortened chain and replace the generation being moved.
      const recovery = readIdentityLock(join(dirname(lockPath), ".lock.prevboot-recovery"));
      if (recovery !== "absent") {
        if (typeof recovery === "object" && recovery.kind === "io-error") return false;
        if (identityVerdict(recovery, identitySelf()) !== "dead") return false;
      }
      const read=readIdentityLock(lockPath);
      // The election is authorized by the same proof the caller acted on: the
      // classifier's `dead`, or the waiter's between-round proof that the
      // recorded process is gone on this very generation. Re-read here so the
      // proof is bound to the record actually being elected over.
      const heldGenerationGone = ctx?.state.holderGone !== undefined
        && typeof read === 'object' && (read.kind === 'v2' || read.kind === 'adapter')
        && read.rec.token === ctx.state.holderGone.generation && holderProcessGone(read, self);
      return typeof read==='object' && (read.kind==='v2'||read.kind==='adapter') && read.rec.token===g
        && recoveryAuthorized(read,dirname(lockPath))
        && (identityVerdict(read,identitySelf())==='dead' || heldGenerationGone);
    }} : {}),
    makeRec: (s, token, target) => makeIdentityRecord(s, token, target) as unknown as LockRec,
    readRecord: identityChainView,
    classify: (r, s) => {
      const metadata = r as LockRec & { publication?: string; platform?: string };
      if (metadata.publication === 'o-excl' || metadata.platform && metadata.platform !== 'linux') return 'undecidable';
      return classifyLiveness(r, identitySelf(), { protocol: "identity" }).verdict;
    },
    publish: (path, rec) => {
      const pub = publishIdentityRecord(path, rec as unknown as IdentityLockRec, Boolean(rec.target));
      if (rec.target && pub.status === 'ok' && pub.publication !== 'link') return {status:'error',code:'ENOTSUP'};
      return pub;
    },
    onElected: (path, token, g) => { electedPath = path; electedToken = token; target = g; },
    ...(lockPath ? { beforeRetire: () => {
      if (!held() || ctx && ctx.now()>=ctx.deadline) {
        if(electedPath && electedToken && target)abandonOwnSuccessor(lockPath,electedPath,electedToken,target);
        return false;
      }
      // Preserve the dead holder's own record before it is unlinked. The bytes
      // are re-read here (never carried from an earlier round) so the archive is
      // the generation this election is retiring. A record that cannot be
      // archived is NOT retired: refuse the recovery and keep waiting. Every
      // refusal from here on abandons OUR OWN successor first — a refused
      // election that leaves its SUCC link behind blocks every peer.
      if (target) {
        const stale = readIdentityLock(lockPath);
        if (typeof stale !== "object" || stale.kind === "io-error" || stale.kind === "cull"
          || !stale.bytes || !archiveDeadHolderRecord(lockPath, target, stale.bytes)) {
          abandonOwnSuccessor(lockPath, electedPath!, electedToken!, target);
          return false;
        }
      }
      if (!ctx?.options.preserveBindingJournal) {
        try {
          repairBeforeRetire(lockPath, held, ctx!.slotReceipts!, electedPath!, electedToken!, target!);
        } catch (error) {
          abandonOwnSuccessor(lockPath, electedPath!, electedToken!, target!);
          throw error;
        }
      }
      return held();
    }, afterRetire: dir=>{syncDirectory(dir);if(ctx)ctx.recovered=true;} } : {}),
    lease: (_prefix, path, token) => makeIdentityLease(path, token, 'link', true)
  };
}

function abandonOwnSuccessor(lockPath:string,path:string,token:string,target:string):void {
  const read=readIdentityLock(path);
  if(typeof read!=='object' || read.kind!=='v2' || read.rec.token!==token || read.rec.target!==target || read.rec.pid!==process.pid)return;
  if(readIdentityLock(succPathFor(lockPath,token))!=='absent')return;
  unlinkSync(path);syncDirectory(dirname(path));
}

function recoveryAuthorized(first: { kind: "v2"; rec: IdentityLockRec } | { kind: "adapter"; rec: LockRec }, dir: string): boolean {
  if (process.platform !== "linux") return false;
  if (first.kind === "v2" && (first.rec.platform !== "linux" || first.rec.publication !== "link")) return false;
  // The 0.98.5 succession format publishes by synchronized tmp + link (R2
  // adapter): recognized as link, anchors used as-is.
  return identityFsQualified(dir);
}

function makeIdentityLease(lockPath: string, token: string, publication: RecordPublication, recovered: boolean, recoveryKind?: string): IdentityFenceLease {
  let done = false; let dirty = false;
  const stillHeld = (): boolean => { const read = identityChainView(lockPath); return !done && read !== 'absent' && read !== 'corrupt' && read.token === token; };
  const release = (): void => {
    process.off('exit', exit);
    if (done || dirty) return;
    if (stillHeld()) { unlinkSync(lockPath); syncDirectory(dirname(lockPath)); }
    done = true;
  };
  const exit = (): void => { try { release(); } catch { /* preserve barrier on storage failure */ } };
  process.on('exit', exit);
  return { acquired: true, token, stillHeld, release, publication, recovered,
    ...(recoveryKind !== undefined ? { recoveryKind } : {}),
    beginMutation: () => { if (!stillHeld()) throw new Error('identity fence lost'); dirty = true; }, endMutation: () => { dirty = false; }, markDurableCommit: () => { /* the async fence overrides this to record the proof; the sync fence applies its deadline unconditionally */ } };
}

/**
 * Typed diagnostic for a quarantined previous-boot succession chain.
 * The chain (LOCK + every SUCC link) provably belongs to another boot of
 * this same machine, so no live holder can own it; the files are moved
 * aside with a durable backup instead of being purged blindly.
 */
export const PREVIOUS_BOOT_CHAIN_RECOVERY_KIND = "recovered-previous-boot-chain";
const SAME_BOOT_CHAIN_RECOVERY_KIND = "recovered-dead-same-boot-chain";
/** Depth at which the succession scan fails closed (mirrors the R4 scan bound). */
const PREVIOUS_BOOT_CHAIN_DEPTH = 8;

export interface PreviousBootChainRecovery {
  readonly recovered: boolean;
  readonly reason: string;
  readonly backupDir?: string;
  readonly moved?: readonly string[];
}

function previousBootView(read: { kind: "v2"; rec: IdentityLockRec } | { kind: "adapter"; rec: LockRec }): LockRec {
  return read.kind === "v2" ? identityLockView(read.rec) : read.rec;
}

/**
 * True only when the record is provably from another boot of THIS machine:
 * strong machine identity known and equal on both sides, both boots present,
 * valid and different. Namespaces are deliberately NOT compared: they can
 * change across a reboot, and rule 3 already proves death before any probe.
 * A v2 record must also be a Linux `link` publication (o-excl is never
 * recovered); the 0.98.5 adapter format always publishes by link.
 */
function isPreviousBootRecord(
  read: { kind: "v2"; rec: IdentityLockRec } | { kind: "adapter"; rec: LockRec },
  self: SelfIdent
): boolean {
  if (process.platform !== "linux") return false;
  if (read.kind === "v2" && (read.rec.platform !== "linux" || read.rec.publication !== "link")) return false;
  const view = previousBootView(read);
  if (view.hostKind !== "machine-id" || self.hostKind !== "machine-id") return false;
  if (typeof view.host !== "string" || !MACHINE_ID_RE.test(view.host) || !MACHINE_ID_RE.test(self.host)) return false;
  if (view.host !== self.host) return false;
  if (view.boot === null || self.boot === null || !BOOT_ID_RE.test(view.boot) || !BOOT_ID_RE.test(self.boot)) return false;
  if (view.boot === self.boot) return false;
  return classifyLiveness(view, self, { protocol: "identity" }).verdict === "dead";
}

type SameBootDeathProof = { kind: "pid-absent" } | { kind: "start-mismatch"; recordedStart: string; observedStart: string };

/** Narrower than ordinary succession: no missing start, stale boot or zombie proof. */
function sameBootDeathProof(
  read: { kind: "v2"; rec: IdentityLockRec } | { kind: "adapter"; rec: LockRec }, self: SelfIdent
): SameBootDeathProof | undefined {
  if (process.platform !== "linux" || read.kind === "v2" && (read.rec.platform !== "linux" || read.rec.publication !== "link")) return undefined;
  const rec = previousBootView(read);
  if (rec.hostKind !== "machine-id" || self.hostKind !== "machine-id" || rec.host !== self.host
    || !MACHINE_ID_RE.test(rec.host) || /^0+$/.test(rec.host)
    || !rec.boot || !BOOT_ID_RE.test(rec.boot) || rec.boot !== self.boot
    || !rec.ns || !PID_NS_RE.test(rec.ns) || rec.ns !== self.ns
    || !rec.start || !PROC_START_RE.test(rec.start)) return undefined;
  let observed: ReturnType<typeof procIdentityStartInfo>;
  const verdict = classifyLiveness(rec, self, { protocol: "identity", probe: pid => {
    observed = procIdentityStartInfo(pid); return observed;
  } });
  if (verdict.verdict !== "dead") return undefined;
  if (verdict.datable && observed) return { kind: "start-mismatch", recordedStart: rec.start, observedStart: observed.start };
  // Same-boot rule 4 returns before the probe, only for ESRCH. A zombie
  // reaches the probe and is deliberately excluded from chain quarantine.
  if (!observed) return { kind: "pid-absent" };
  return undefined;
}

/**
 * Quarantine a succession chain left by a PREVIOUS BOOT of this machine.
 * Succeeds only when the LOCK and every SUCC link (up to the depth limit)
 * are provably previous-boot records of this same machine; any current-boot,
 * foreign, unknown, corrupt or unauthorized link keeps the refusal. The
 * originals are copied to a durable backup directory first, revalidated
 * byte-for-byte, then unlinked — never a blind purge.
 */
export function recoverPreviousBootSuccessionChain(
  lockPath: string,
  self: SelfIdent = identitySelf()
): PreviousBootChainRecovery {
  return recoverExhaustedSuccessionChain(lockPath, self, false);
}

function recoverExhaustedSuccessionChain(lockPath: string, self: SelfIdent, sameBoot: boolean): PreviousBootChainRecovery {
  const dir = dirname(lockPath);
  const eligible = sameBoot ? (read: Parameters<typeof sameBootDeathProof>[0]) => Boolean(sameBootDeathProof(read, self))
    : (read: Parameters<typeof isPreviousBootRecord>[0]) => isPreviousBootRecord(read, self);
  const refused = sameBoot ? "chain-not-fully-dead-same-boot" : "chain-not-fully-previous-boot";
  if (!identityFsQualified(dir)) return { recovered: false, reason: "fs-not-qualified" };
  const first = readIdentityLock(lockPath);
  if (first === "absent") return { recovered: false, reason: "no-identity-lock" };
  if (first === "corrupt" || first === "unknown" || first.kind === "io-error"
    || first.kind === "legacy" || first.kind === "cull") {
    return { recovered: false, reason: refused };
  }
  if (!eligible(first)) return { recovered: false, reason: refused };
  const generation = first.rec.token;
  const collected: Array<{ path: string; bytes: Buffer; dev: number; ino: number }> = [];
  try {
    const st = statSync(lockPath);
    collected.push({ path: lockPath, bytes: first.bytes, dev: st.dev, ino: st.ino });
  } catch {
    return { recovered: false, reason: "chain-changed-during-recovery" };
  }
  let t = generation;
  for (let depth = 0; depth < PREVIOUS_BOOT_CHAIN_DEPTH; depth++) {
    const path = succPathFor(lockPath, t);
    const link = readIdentityLock(path);
    if (link === "absent") return { recovered: false, reason: "chain-not-exhausted" };
    if (link === "corrupt" || link === "unknown" || link.kind === "io-error"
      || link.kind === "legacy" || link.kind === "cull") {
      return { recovered: false, reason: refused };
    }
    if (link.rec.target !== generation || !eligible(link)) {
      return { recovered: false, reason: refused };
    }
    try {
      const st = statSync(path);
      collected.push({ path, bytes: link.bytes, dev: st.dev, ino: st.ino });
    } catch {
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
    t = link.rec.token;
  }
  // The chain must end here: a 9th link means a longer-than-depth chain —
  // never purge a partial chain. A previous-boot 9th link reports the
  // chain as not fully previous-boot (a bounded `succ-chain-exhausted`
  // blocker), never a bare retry that would spin to `no-observation`.
  const tailPath = succPathFor(lockPath, t);
  const tailRead = readIdentityLock(tailPath);
  if (tailRead !== "absent") {
    if (typeof tailRead === "object" && tailRead.kind === "io-error") {
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
    if (tailRead === "corrupt" || tailRead === "unknown"
      || (typeof tailRead === "object" && (tailRead.kind === "legacy" || tailRead.kind === "cull"))) {
      return { recovered: false, reason: "chain-not-fully-previous-boot" };
    }
    if (typeof tailRead === "object" && (tailRead.kind === "v2" || tailRead.kind === "adapter")) {
      if (tailRead.rec.target !== generation) {
        return { recovered: false, reason: "chain-not-fully-previous-boot" };
      }
      if (eligible(tailRead)) {
        // An extra previous-boot link beyond the depth bound (or a
        // pre-round-3 election residue, which lived on this path): refuse
        // without purging — the caller reports `succ-chain-exhausted`.
        return { recovered: false, reason: "chain-not-fully-previous-boot" };
      }
      if (tailRead.kind === "v2" && (tailRead.rec.platform !== "linux" || tailRead.rec.publication !== "link")) {
        return { recovered: false, reason: "chain-not-fully-previous-boot" };
      }
      const tailView = previousBootView(tailRead);
      if (tailView.hostKind === "machine-id" && self.hostKind === "machine-id" && tailView.host === self.host) {
        // A current-boot election record from a peer recoverer: back off.
        return { recovered: false, reason: "chain-changed-during-recovery" };
      }
      return { recovered: false, reason: "chain-not-fully-previous-boot" };
    }
    return { recovered: false, reason: "chain-not-fully-previous-boot" };
  }
  // Elect ONE recoverer atomically with link(2) on a dedicated election file
  // OUTSIDE the `.succ.*` namespace BEFORE any backup or unlink — mirroring
  // succeedDeadToken/retireDeadToken. A claim published on the tail path
  // would survive a crash between link(2) and unlink as a 9th link and wedge
  // every later attempt (refusal → bare retry → `no-observation`); the
  // sidecar file can only ever block a racing peer, never the chain walk.
  // Losers back off; only the holder may back up and unlink.
  const electionPath = join(dir, ".lock.prevboot-recovery");
  let claimToken = newIdentityToken();
  let electionLease: PrefixLockLease | undefined;
  const claimPub = publishIdentityRecord(electionPath, makeIdentityRecord(self, claimToken), true);
  if (claimPub.status !== "ok") {
    // A peer recoverer may hold (or have crashed holding) the election:
    // steal it only when its holder is provably dead (identity rule 3/4 via
    // classifyLiveness), otherwise back off.
    let holderDead = false;
    const existing = readIdentityLock(electionPath);
    if (typeof existing === "object" && (existing.kind === "v2" || existing.kind === "adapter")) {
      try {
        holderDead = classifyLiveness(previousBootView(existing), self, { protocol: "identity" }).verdict === "dead";
      } catch {
        holderDead = false;
      }
    }
    if (!holderDead) {
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
    // Recover the election through the same generation-fenced succession
    // protocol. A check followed by a bare unlink could remove a peer's
    // fresh claim when two recoverers observed the same dead sidecar.
    const next = typeof existing === "object" && (existing.kind === "v2" || existing.kind === "adapter")
      ? succeedDeadToken(dir, electionPath, existing.rec.token, self, identityElectionIo(self)) : "retry";
    if (next === "retry" || !next.acquired) {
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
    const claimed = readIdentityLock(electionPath);
    if (typeof claimed !== "object" || claimed.kind !== "v2") { next.release(); return { recovered: false, reason: "chain-changed-during-recovery" }; }
    claimToken = claimed.rec.token;
    // The shared lease installs an exit listener; its release also checks
    // this generation before unlinking the election file.
    electionLease = next;
  }
  let electionHeld = true;
  const releaseElection = (): void => {
    if (!electionHeld) return;
    electionHeld = false;
    try {
      if (electionLease) electionLease.release();
      else {
        const current = readIdentityLock(electionPath);
        if (typeof current === "object" && current.kind === "v2" && current.rec.token === claimToken) unlinkSync(electionPath);
      }
    } catch {
      // best-effort
    }
    try {
      syncDirectory(dir);
    } catch {
      // best-effort
    }
  };
  const removeBackup = (backupDir: string): void => {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  };
  // Durable backup BEFORE removal: one directory holding byte copies. Only
  // the elected recoverer reaches this point, so concurrent recoveries
  // never leave duplicate backup directories.
  const at = new Date().toISOString();
  const backupDir = join(dir, sameBoot
    ? `.stale-aside-${at.replace(/[-:.]/g, "")}-${randomBytes(8).toString("hex")}`
    : `.identity-prevboot-chain-backup-${randomBytes(8).toString("hex")}`);
  try {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  } catch {
    releaseElection();
    return { recovered: false, reason: "backup-failed" };
  }
  try {
    for (const item of collected) {
      const dest = join(backupDir, item.path.slice(dir.length + 1));
      const fd = openSync(dest, "w", 0o600);
      try {
        const written = writeSync(fd, item.bytes);
        if (written !== item.bytes.length) throw new Error("short backup write");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    if (sameBoot) {
      const entries = collected.map(item => {
        const read = readIdentityLock(item.path);
        const proof = typeof read === "object" && (read.kind === "v2" || read.kind === "adapter") ? sameBootDeathProof(read, self) : undefined;
        if (!proof) throw new Error("same-boot proof changed");
        return { name: basename(item.path), record: JSON.parse(item.bytes.toString("utf8")), proof };
      });
      const receipt = Buffer.from(JSON.stringify({ at, actor: self, reason: SAME_BOOT_CHAIN_RECOVERY_KIND, entries }, null, 2) + "\n");
      const fd = openSync(join(backupDir, "receipt.json"), "wx", 0o600);
      try {
        if (writeSync(fd, receipt) !== receipt.length) throw new Error("short receipt write");
        fsyncSync(fd);
      } finally { closeSync(fd); }
    }
    syncDirectory(backupDir);
  } catch {
    removeBackup(backupDir);
    releaseElection();
    return { recovered: false, reason: "backup-failed" };
  }
  // Revalidate every original before unlinking, with NO ENOENT shortcut: an
  // ENOENT here means the chain changed under us (a peer hold cannot exist
  // while we hold the election, so a vanished file is a live-owner change).
  // A changed generation must never lose a live owner's lock.
  const recheckItem = (item: { path: string; bytes: Buffer; dev: number; ino: number }): boolean => {
    try {
      const st = statSync(item.path);
      if (st.dev !== item.dev || st.ino !== item.ino) return false;
      if (!readFileSync(item.path).equals(item.bytes)) return false;
      return true;
    } catch {
      return false;
    }
  };
  for (const item of collected) {
    if (!recheckItem(item)) {
      removeBackup(backupDir);
      releaseElection();
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
  }
  try {
    const electionCheck = readIdentityLock(electionPath);
    if (typeof electionCheck !== "object" || electionCheck.kind !== "v2" || electionCheck.rec.token !== claimToken) {
      removeBackup(backupDir);
      releaseElection();
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
  } catch {
    removeBackup(backupDir);
    releaseElection();
    return { recovered: false, reason: "chain-changed-during-recovery" };
  }
  // Unlink with a per-item recheck immediately before each unlink (TOCTOU
  // close). The .lock path is reoccupiable by a fresh live owner, so it is
  // unlinked LAST; .succ.* paths are never reoccupied. After the first
  // unlink the backup is kept for forensics even on abort.
  const succItems = collected.slice(1);
  const lockItem = collected[0];
  for (const item of succItems) {
    if (!recheckItem(item)) {
      try {
        syncDirectory(dir);
      } catch {
        // best-effort
      }
      releaseElection();
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
    try {
      if (sameBoot) renameSync(item.path, join(backupDir, basename(item.path)));
      else unlinkSync(item.path);
    } catch (e) {
      if (errnoOf(e) !== "ENOENT") {
        try {
          syncDirectory(dir);
        } catch {
          // best-effort
        }
        releaseElection();
        return { recovered: false, reason: `error:${errnoOf(e)}` };
      }
      try {
        syncDirectory(dir);
      } catch {
        // best-effort
      }
      releaseElection();
      return { recovered: false, reason: "chain-changed-during-recovery" };
    }
  }
  if (!recheckItem(lockItem)) {
    try {
      syncDirectory(dir);
    } catch {
      // best-effort
    }
    releaseElection();
    return { recovered: false, reason: "chain-changed-during-recovery" };
  }
  try {
    if (sameBoot) renameSync(lockItem.path, join(backupDir, basename(lockItem.path)));
    else unlinkSync(lockItem.path);
  } catch (e) {
    if (errnoOf(e) !== "ENOENT") {
      try {
        syncDirectory(dir);
      } catch {
        // best-effort
      }
      releaseElection();
      return { recovered: false, reason: `error:${errnoOf(e)}` };
    }
    try {
      syncDirectory(dir);
    } catch {
      // best-effort
    }
    releaseElection();
    return { recovered: false, reason: "chain-changed-during-recovery" };
  }
  // releaseElection() already fsyncs the directory (persisting both the
  // chain unlink and the election release): no second syncDirectory here.
  if (sameBoot) syncDirectory(backupDir);
  releaseElection();
  return { recovered: true, reason: sameBoot ? SAME_BOOT_CHAIN_RECOVERY_KIND : PREVIOUS_BOOT_CHAIN_RECOVERY_KIND,
    backupDir, moved: collected.map((c) => c.path.slice(dir.length + 1)) };
}

/** Doctor/repair entry point; legacy name retained for existing callers. */
export function repairIdentityPreviousBootChainForRoot(root: string, self: SelfIdent = identitySelf()): PreviousBootChainRecovery {
  return recoverProvablyDeadSuccessionChain(join(root, "identity", ".lock"), self);
}

function recoverProvablyDeadSuccessionChain(lockPath: string, self: SelfIdent): PreviousBootChainRecovery {
  const previous = recoverPreviousBootSuccessionChain(lockPath, self);
  return previous.recovered || previous.reason !== "chain-not-fully-previous-boot" ? previous
    : recoverExhaustedSuccessionChain(lockPath, self, true);
}

export function repairIdentityJournal(dir: string, held: () => boolean, slots:PreparedBindingSlots): ReadonlySet<string> {
  if (!held()) throw new Error('identity repair election lost');
  neutralizeBindingsTail(join(dir, 'bindings.jsonl'), held, ({ offset, sha256 }) => {
    // Persist the distinction before the separator becomes visible. On retry,
    // the same offset and digest give the same marker, even after a crash.
    const markers = neutralizedBindingTails(dir);
    ensureDurableDirectory(markers);
    appendDurable(join(markers, `${offset}.${sha256}`), '', held);
  });
  attestBindingsTailDurable(join(dir, 'bindings.jsonl'));
  if (!held()) throw new Error('identity repair election lost');
  return repairBindingSlots(dir, held, slots);
}

function repairBeforeRetire(lockPath: string, held: () => boolean, slots: PreparedBindingSlots,
  electionPath: string, electionToken: string, target: string): void {
  try {
    repairIdentityJournal(dirname(lockPath), held, slots);
  } catch (error) {
    if (error instanceof BindingFenceStaleError) abandonOwnSuccessor(lockPath, electionPath, electionToken, target);
    throw error;
  }
}

/**
 * Archive the record of ONE provably dead holder before it is retired.
 *
 * Ordinary same-boot recovery unlinks the stale `.lock`; without this the record
 * naming the dead pid, boot and start — the evidence an operator needs after an
 * incident — is simply destroyed. The bytes are written verbatim to a 0600 file
 * named `.lock.dead.<generation>` beside the fence and fsynced before the
 * recovery is allowed to unlink the original, so a crash between the two leaves
 * the archive, never a lost record. A failure to archive REFUSES the recovery:
 * the caller then keeps waiting, which is the safe direction.
 *
 * Publication is ATOMIC, exactly like `publishLockRecord`: a private tmp is
 * written and fsynced, then `link(2)`-ed into place. Creating the archive path
 * directly would leave a truncated `.lock.dead.<gen>` behind whenever the write
 * or the fsync failed; the next attempt would then receive `EEXIST`, treat the
 * debris as "already archived", and retire the live `.lock` with NO intact
 * archive beside it — the evidence lost silently, which is what this function
 * exists to prevent.
 *
 * Only a dead-holder recovery reaches here (`beforeRetire` runs after the
 * election proved the holder dead and every SUCC link absent), so a LIVE holder's
 * lock is never archived, and never touched by a mere timeout.
 */
function archiveDeadHolderRecord(lockPath: string, generation: string, bytes: Buffer): boolean {
  if (!GEN_RE.test(generation)) return false;
  const dir = dirname(lockPath);
  const archivePath = join(dir, `.lock.dead.${generation}`);
  const tmp = join(dir, `.lock.dead.${generation}.tmp.${process.pid}.${Date.now()}`);
  try {
    const fd = openSync(tmp, "wx", LOCK_RECORD_MODE);
    try {
      if (writeSync(fd, bytes) !== bytes.length) throw new Error("short archive write");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, archivePath);
    } catch (error) {
      // A previous recovery already archived this very generation: the record is
      // preserved, which is the whole requirement.
      if (errnoOf(error) !== "EEXIST") return false;
    }
  } catch {
    // Whatever the failure (ENOSPC, EIO, EACCES, EEXIST on the tmp name), the
    // recovery is refused and NO partial archive is left behind.
    return false;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // best-effort: the tmp never becomes the evidence
    }
  }
  syncDirectory(dir);
  return true;
}

function repairForLease(ctx: FenceLoopContext, lease: IdentityFenceLease): void {
  if (ctx.options.preserveBindingJournal) return;
  lease.beginMutation();
  let isolated: ReadonlySet<string>;
  try {
    isolated = repairIdentityJournal(ctx.dir, lease.stillHeld, ctx.slotReceipts!);
  } catch (error) {
    // Stale preparation is detected before replay starts. Any tail separator
    // has already been synced, so release the fence and prepare again.
    if (error instanceof BindingFenceStaleError) lease.endMutation();
    throw error;
  }
  lease.endMutation();
  const key = ctx.options.bindingKeyHash;
  if (key && isolated.has(key)) {
    throw new BindingCommitIntegrityError(`pending slot for binding ${key} lacks a valid possession proof. Inspect with doctor --identity-quarantine.`);
  }
}

/** Identity operator uses the same election and repair barrier; upgrade stays separate. */
export function breakIdentityLockAsOperator(lockPath: string, options: BreakLockAsOperatorOptions): OperatorBreakResult {
  const read = readIdentityLock(lockPath);
  if (read === 'absent' || read === 'corrupt' || read === 'unknown' || read.kind === 'io-error' || read.kind === 'cull') return {broken:false,reason:read === 'absent' ? 'absent' : 'corrupt',legacyRecords:0};
  const legacyRecords = read.kind === 'legacy' ? 1 : 0;
  const token = read.kind === 'legacy' ? read.holder.token : read.rec.token;
  const result = {token,pid:read.kind === 'legacy' ? read.holder.pid : read.rec.pid,legacyRecords} as const;
  if (token !== options.expectToken) return {...result,broken:false,reason:'token-mismatch'};
  const verdict = read.kind === 'legacy' ? 'undecidable' : identityVerdict(read, identitySelf());
  if (verdict === 'live') return {...result,broken:false,reason:'live'};
  if (verdict === 'undecidable' && !options.assertDead) return {...result,broken:false,reason:'assert-dead-required'};
  const before = statSync(lockPath);
  const same = (): boolean => { try { const st=statSync(lockPath);return st.dev===before.dev && st.ino===before.ino && readFileSync(lockPath).equals(read.bytes); } catch {return false;} };
  let electedPath=''; let electedToken='';
  const held = (): boolean => { const rec=identityChainView(electedPath);return same() && rec!=='absent' && rec!=='corrupt' && rec.token===electedToken && rec.target===token && readIdentityLock(succPathFor(lockPath,electedToken))==='absent'; };
  const io = identityElectionIo(identitySelf());
  const chainRead = io.readRecord;
  io.readRecord = path => path===lockPath && read.kind==='legacy' && same()
    ? {host:'',hostKind:'weak',boot:null,ns:null,timeNs:null,pid:read.holder.pid,start:null,token,at:0} : chainRead(path);
  io.makeRec = (self,t,g) => ({...makeIdentityRecord(self,t,g),operator:true}) as unknown as LockRec;
  io.onElected = (path,t) => {electedPath=path;electedToken=t;};
  const slots=prepareBindingSlots(dirname(lockPath));
  io.beforeRetire = () => {if(!held()){abandonOwnSuccessor(lockPath,electedPath,electedToken,token);return false;}repairBeforeRetire(lockPath,held,slots,electedPath,electedToken,token);return held();};
  io.afterRetire = syncDirectory;
  io.retireOnly = true;
  const next=succeedDeadToken(dirname(lockPath),lockPath,token,identitySelf(),io);
  if(next==='retry')return {...result,broken:false,reason:'token-mismatch'};
  return {...result,broken:next.acquired,...(!next.acquired ? {reason:next.reason as OperatorBreakResult['reason']} : {})};
}

interface AcquireOutcome {
  readonly lease?: IdentityFenceLease;
  readonly blocker?: BlockerObservation;
  /**
   * The record this round ALREADY read for the blocking holder, when it read one.
   * The gone-observer decides on these bytes instead of reading the fence a
   * second time (a second disk read plus a second `/proc` probe per round).
   */
  readonly holderRead?: Exclude<IdentityLockRead, "absent" | { kind: "io-error" }>;
  readonly retry?: boolean;
}

function unreadableBlocker(code: string): BlockerObservation {
  return {
    key: `io-error:${code}`,
    info: {
      blockerType: "unknown",
      pid: "unknown",
      machineClass: "unknown",
      bootClass: "unknown",
      ns: "unknown",
      start: "unknown",
      generation: "unknown",
      target: "unknown",
      reasonCode: "holder-unreadable",
      reason: "the holder record could not be read",
      retryCondition: "interval"
    }
  };
}

/**
 * One acquisition attempt round. Returns a lease, the blocker observation to
 * wait on, or a retry signal. Never throws for contention; storage errors
 * propagate (errno preserved for the worker's cause classification).
 */
/**
 * `kill(pid, 0)` narrowed to the ONE answer that is proof: ESRCH. Every other
 * outcome (a signal delivered, EPERM, an unexpected errno) returns false —
 * "cannot prove gone", never "prove it dead".
 */
/**
 * Waiter-side dead-holder re-check, run between poll rounds.
 *
 * The classifier refuses to decide whenever an anchor cannot be compared (an
 * unreadable time namespace, a start from another source, an EPERM probe), and
 * a wait then lasted the whole budget after the holder had plainly exited. This
 * answers only when the recorded process is GONE, and it answers EXACTLY what
 * `classifyIdentityLiveness` answers: the proof it may act on is the
 * classifier's `dead` verdict, nothing weaker.
 *
 * In particular there is NO start-comparison shortcut here. Under
 * `time_namespaces(7)`, `/proc/<pid>/stat` field 22 is relative to the READER's
 * time namespace, so two processes in different time namespaces read two
 * different `proc:` values for the SAME live process. A recorded-vs-observed
 * start difference therefore proves a recycled pid only when both values share
 * one time base — which is precisely the `self.timeNs !== null &&
 * rec.timeNs === self.timeNs` condition the classifier enforces, and which this
 * function must never bypass: a false death proof steals a LIVE holder's fence.
 *
 * It stays a reason to re-read and elect (never a direct mutation): the caller
 * re-reads the generation and re-runs the full recovery path before acting.
 */
function holderProcessGone(
  read: { kind: "v2"; rec: IdentityLockRec } | { kind: "adapter"; rec: LockRec },
  self: SelfIdent
): boolean {
  if (process.platform !== "linux") return false;
  if (read.kind === "v2" && (read.rec.platform !== "linux" || read.rec.publication !== "link")) return false;
  const rec = read.kind === "v2" ? identityLockView(read.rec) : read.rec;
  return classifyLiveness(rec, self, { protocol: "identity" }).verdict === "dead";
}

function acquireIdentityRound(lockPath: string, dir: string, self: SelfIdent, ctx: FenceLoopContext): AcquireOutcome {
  const read = readIdentityLock(lockPath);
  if (typeof read === "object" && read.kind === "io-error") {
    if (STORAGE_READ_CODES.has(read.code)) {
      const err = new Error(`identity fence read failed: ${read.code}`);
      (err as NodeJS.ErrnoException).code = read.code;
      throw err;
    }
    // Transient read failure: treat as a blocker we cannot name yet.
    return { blocker: unreadableBlocker(read.code) };
  }
  if (read === "absent") {
    if (!ctx.options.preserveBindingJournal) ctx.slotReceipts=prepareBindingSlots(dir,ctx.options.excludeSlotNames);
    fenceTimedOut(ctx);
    const tok = newIdentityToken();
    const rec = makeIdentityRecord(self, tok);
    const pub = publishIdentityRecord(lockPath, rec);
    if (pub.status === "ok") {
      return { lease: makeIdentityLease(lockPath, tok, pub.publication ?? "link", ctx.recovered===true, ctx.recoveryKind) };
    }
    if (pub.status === "exists" || pub.status === "retry") return { retry: true };
    const err = new Error(`identity fence publish failed: ${pub.code}`);
    (err as NodeJS.ErrnoException).code = pub.code;
    throw err;
  }
  if (typeof read === 'object' && read.kind === 'legacy' && read.eligible) {
    if (!ctx.legacyAttempt) {
      const captured = captureLegacyLock(lockPath,read.bytes,read.holder,self);
      ctx.legacyAttempt={generation:read.holder.token};
      if ('fd' in captured) {
        ctx.legacyAttempt.capture=captured;
        ctx.legacyAttempt.result = identityFsQualified(dir) && process.platform==='linux' ? legacyPass(ctx,captured)
          : {dead:false,reasonCode:'fs-not-qualified',reason:'identity filesystem or platform is not recovery qualified',structural:true};
      } else ctx.legacyAttempt.result=captured;
    }
    const attempt=ctx.legacyAttempt;
    let evidence=attempt.result!;
    if(evidence.limit==='processes' && attempt.capture) {
      const exceeded=legacyCapacityExceeded(attempt.capture,ctx.deadline,identitySelf);
      if(exceeded!==true)ctx.state.stable=false;
      evidence={...evidence,structural:exceeded===true && ctx.state.stable};
    }
    if (attempt.generation!==read.holder.token || attempt.capture && !legacyCaptureHeld(attempt.capture,identitySelf())) {
      evidence={dead:false,reasonCode:'legacy-observation-changed',reason:'legacy file or current frame changed'};
    }
    if (evidence.dead && attempt.capture && !attempt.confirmed) {
      const scan=scanSuccession(lockPath,self,read,true);
      if(scan.blockingLink===undefined) {
        if (!ctx.options.preserveBindingJournal) ctx.slotReceipts=prepareBindingSlots(dir,ctx.options.excludeSlotNames);
        fenceTimedOut(ctx);
        const capture=attempt.capture;
        const g=read.holder.token;
        const io=identityElectionIo(self);
        io.beforeElection=()=>legacyCaptureHeld(capture,identitySelf()) && ctx.now()<ctx.deadline;
        const chainRead=io.readRecord;
        io.readRecord=path=>path===lockPath && legacyCaptureHeld(capture,identitySelf())
          ? {host:'',hostKind:'weak',boot:null,ns:null,timeNs:null,pid:read.holder.pid,start:null,token:g,at:0}:chainRead(path);
        let electionPath='';let electionToken='';
        const held=():boolean=>{const link=chainRead(electionPath);return legacyCaptureHeld(capture,identitySelf()) && link!=='absent' && link!=='corrupt' && link.token===electionToken && link.target===g && readIdentityLock(succPathFor(lockPath,electionToken))==='absent';};
        io.onElected=(path,token)=>{electionPath=path;electionToken=token;};
        io.beforeRetire=()=>{
          attempt.confirmed=true;
          const confirmation=legacyPass(ctx,capture);
          if(!confirmation.dead || !held()) {
            attempt.result=confirmation.dead ? {dead:false,reasonCode:'legacy-observation-changed',reason:'election changed before repair'}:confirmation;
            abandonOwnSuccessor(lockPath,electionPath,electionToken,g);
            return false;
          }
          try{fenceTimedOut(ctx);}catch(e){abandonOwnSuccessor(lockPath,electionPath,electionToken,g);throw e;}
          try {
            if (!ctx.options.preserveBindingJournal) repairBeforeRetire(lockPath, held, ctx.slotReceipts!, electionPath, electionToken, g);
          } catch (error) {
            if (error instanceof BindingFenceStaleError) attempt.confirmed = false;
            throw error;
          }
          return held();
        };
        io.afterRetire=dir=>{syncDirectory(dir);ctx.recovered=true;};
        const next=succeedDeadToken(dir,lockPath,g,self,io);
        if(next==='retry')return {retry:true};
        if(next.acquired)return {lease:next as IdentityFenceLease};
        if(next.reason?.startsWith('error:')) {
          const code=next.reason.slice(6);
          if(LINK_FALLBACK_CODES.has(code))attempt.result={dead:false,reasonCode:'fs-no-atomic-publish',reason:'succession requires atomic link publication',structural:true};
          else throw Object.assign(new Error('identity succession storage failure'),{code});
        }
        evidence=attempt.result!;
      } else if(scan.exhausted) {
        return {blocker:{key:`${read.holder.token}:chain-exhausted`,info:{...blockerFromRead(read,self,'SUCC',ctx.options.diagnosticKey),reasonCode:'succ-chain-exhausted',reason:'succession chain depth limit (8) reached',retryCondition:'blocker-change'}}};
      } else if(scan.blockingLink==='unknown' || scan.blockingLink==='corrupt') {
        return {blocker:{key:`${read.holder.token}:${blockerKey(scan.blockingLink,scan.blockingPath!)}`,info:blockerFromRead(scan.blockingLink,self,'SUCC',ctx.options.diagnosticKey)}};
      } else if(scan.blockingLink !== 'absent'
        && typeof scan.blockingLink==='object' && scan.blockingLink.kind!=='io-error') {
        return {blocker:{key:`${read.holder.token}:${blockerKey(scan.blockingLink,scan.blockingPath!)}`,info:blockerFromRead(scan.blockingLink,self,'SUCC',ctx.options.diagnosticKey)}};
      } else evidence={dead:false,reasonCode:'succession-contested',reason:'legacy succession is blocked'};
    }
    const base=blockerFromRead(read,self,'LOCK',ctx.options.diagnosticKey);
    return {blocker:{key:`${blockerKey(read,lockPath)}:${evidence.reasonCode}`,info:{...base,reasonCode:evidence.reasonCode,reason:evidence.reason,
      retryCondition:evidence.structural?'blocker-change':'interval'}},holderRead:read};
  }
  // A blocker exists: classify fresh, then decide recovery or wait (R3/R4).
  const scan = scanSuccession(lockPath, self, read);
  if (scan.blockingLink === undefined) {
    // The LOCK itself is the effective blocker. Dead + authorized ⇒ recovery.
    // Dead is either the classifier's verdict or the waiter's between-round
    // proof that the recorded process is gone, on this very generation.
    const waiterProvedGone = ctx.state.holderGone !== undefined
      && typeof read === "object" && (read.kind === "v2" || read.kind === "adapter")
      && read.rec.token === ctx.state.holderGone.generation
      && holderProcessGone(read, self);
    if (typeof read === "object" && (read.kind === "v2" || read.kind === "adapter")
      && (identityVerdict(read, self) === "dead" || waiterProvedGone) && recoveryAuthorized(read, dir)) {
      // The election re-verifies the generation it is electing over; keep the
      // waiter's proof available to it (it is bound to that same generation).
      const g = read.rec.token;
      if (!ctx.options.preserveBindingJournal) ctx.slotReceipts=prepareBindingSlots(dir,ctx.options.excludeSlotNames);
      fenceTimedOut(ctx);
      const next = succeedDeadToken(dir, lockPath, g, self, identityElectionIo(self, lockPath,ctx));
      ctx.state.holderGone = undefined;
      if (next === "retry") return { retry: true };
      if (next.acquired) {
        return { lease: next as IdentityFenceLease };
      }
      if (next.reason !== undefined && next.reason.startsWith("error:")) {
        const code = next.reason.slice("error:".length);
        if(LINK_FALLBACK_CODES.has(code))return {blocker:{key:blockerKey(read,lockPath),info:{...blockerFromRead(read,self,'LOCK',ctx.options.diagnosticKey),reasonCode:'fs-no-atomic-publish',reason:'succession requires atomic link publication',retryCondition:'blocker-change'}}};
        const err = new Error(`identity fence recovery failed: ${code}`);
        (err as NodeJS.ErrnoException).code = code;
        throw err;
      }
      // busy: a rival live successor won the election; dead-undecidable: the
      // chain is not walkable. Both wait for a relevant change (R4).
      return {
        blocker: {
          key: blockerKey(read, lockPath),
          info: {
            ...blockerFromRead(read, self, "LOCK",ctx.options.diagnosticKey),
            reasonCode: "succession-contested",
            reason: "another live successor won the election for the dead holder",
            retryCondition: "interval"
          }
        }
      };
    }
    return {
      blocker: {
        key: blockerKey(read, lockPath),
        info: blockerFromRead(read, self, "LOCK",ctx.options.diagnosticKey)
      },
      holderRead: read
    };
  }
  if (scan.exhausted) {
    // Retain previous-boot recovery; a same-boot chain additionally requires
    // an absent PID or changed /proc start for EVERY record. Unsupported
    // chains keep the bounded refusal, with no blind purge.
    const recovery = recoverProvablyDeadSuccessionChain(lockPath, self);
    if (recovery.recovered) {
      ctx.recovered = true;
      ctx.recoveryKind = recovery.reason;
      return { retry: true };
    }
    // A peer already recovered or replaced the chain between the scan and
    // the recovery attempt: the stale read must retry, never wedge on a
    // succ-chain-exhausted blocker built from it — but ONLY when a fresh
    // re-read proves something actually changed (lock absent or generation
    // replaced). When nothing changed, fall through to the chain-exhausted
    // blocker instead of spinning hot until the deadline reports
    // `no-observation`.
    if (recovery.reason === "no-identity-lock"
      || recovery.reason === "chain-not-exhausted"
      || recovery.reason === "chain-changed-during-recovery") {
      try {
        const fresh = readIdentityLock(lockPath);
        const readToken = (read as { rec?: { token?: string } })?.rec?.token;
        if (fresh === "absent") return { retry: true };
        if (typeof fresh === "object" && (fresh.kind === "v2" || fresh.kind === "adapter")
          && readToken !== undefined && fresh.rec.token !== readToken) {
          return { retry: true };
        }
      } catch {
        return { retry: true };
      }
    }
    return {
      blocker: {
        key: "chain-exhausted",
        info: {
          ...blockerFromRead(read, self, "LOCK",ctx.options.diagnosticKey),
          blockerType: "SUCC",
          reasonCode: "succ-chain-exhausted",
          reason: "the succession chain reached its depth limit; no blind purge is performed",
          retryCondition: "blocker-change"
        }
      }
    };
  }
  if (scan.blockingLink === "absent") {
    // Settled between the scan and here: re-evaluate from scratch.
    return { retry: true };
  }
  const link = scan.blockingLink;
  if (link === "corrupt" || link === 'unknown' || (typeof link === "object" && link.kind !== "io-error")) {
    return {
      blocker: {
        key: `SUCC@${blockerKey(read,lockPath)}:${blockerKey(link, scan.blockingPath!)}`,
        info: blockerFromRead(link, self, "SUCC",ctx.options.diagnosticKey)
      }
    };
  }
  const code = typeof link === "object" && link.kind === "io-error" ? link.code : "EIO";
  return { blocker: { key: `SUCC@link-io:${code}`, info: unreadableBlocker(code).info } };
}

function defaultRelativeLockPath(lockPath: string): string {
  return `${basename(dirname(lockPath))}/${basename(lockPath)}`;
}

interface WaitState {
  firstKey?: string;
  lastKey?: string;
  stable: boolean;
  firstInfo?: IdentityBlockerInfo;
  lastInfo?: IdentityBlockerInfo;
  holderGone?: { readonly generation: string };
}

function observeBlocker(state: WaitState, blocker: BlockerObservation): void {
  blocker={...blocker,key:`${blocker.key}:${blocker.info.reasonCode}`};
  if (state.firstKey === undefined) {
    state.firstKey = blocker.key;
    state.firstInfo = blocker.info;
  }
  if (state.lastKey !== undefined && state.lastKey !== blocker.key) {
    state.stable = false;
  }
  state.lastKey = blocker.key;
  state.lastInfo = blocker.info;
}

function timeoutDiagnostic(
  lockPath: string,
  state: WaitState,
  startedAt: number,
  budgetMs: number,
  relative: string
): IdentityLockTimeoutError {
  const info = state.lastInfo ?? state.firstInfo;
  const stable = state.stable && state.lastKey !== undefined && !state.lastKey.includes('meta-unobserved') && info?.reasonCode!=='holder-unreadable';
  const isStableLegacy = stable && info?.reasonCode === "legacy-generation-unsupported";
  const isB = info?.blockerType==='LOCK' && info.generation.startsWith('legacy-') && !isStableLegacy;
  const diagnostic: IdentityLockDiagnostic = {
    elapsedMs: Math.round(performance.now() - startedAt),
    budgetMs,
    lock: relative,
    stable,
    ...(info
      ? { ...info, retryCondition: stable ? info.retryCondition : 'interval' as const }
      : {
        blockerType: "unknown" as const,
        pid: "unknown" as const,
        machineClass: "unknown" as const,
        bootClass: "unknown" as const,
        ns: "unknown" as const,
        start: "unknown" as const,
        generation: "unknown",
        target: "unknown" as const,
        reasonCode: "no-observation",
        reason: "no holder record could be observed during this attempt",
        retryCondition: "interval" as const
      }),
    ...(info && info.retryCondition === "interval" ? { retryAfterMs: RETRY_AFTER_MS } : {}),
    ...(isStableLegacy
      ? {
        legacyNote: LEGACY_NOTE,
        command: `h2a identity unlock --root <validated-store-root> --token ${info.generation} --assert-dead`
      }
      : {})
    ,...(isB ? {legacyNote:`Legacy identity lock retained: independent recovery evidence is incomplete (${info.reasonCode}). Normal release may still allow acquisition.`} : {})
  };
  // Queueing is its own failure, not a bare timeout: the LOCK is either held by
  // a holder the classifier found ALIVE, or held by a holder this frame can
  // NEVER prove dead (different time namespace, unknown start, foreign
  // namespace, EPERM probe). Both are "wait, do not repair": NOTHING is broken
  // in the store, and no amount of retrying inside this budget changes it.
  // Recovery never follows a mere timeout — this error only names WHO the caller
  // queued behind, so the operator sees the holder and its age.
  if (info?.blockerType === "LOCK" && (info.reasonCode === "holder-live" || identityUndecidableCode(info.reasonCode))) {
    return new IdentityLockBusyError(lockPath, diagnostic);
  }
  return new IdentityLockTimeoutError(lockPath, diagnostic);
}

/** Common per-round state shared by the sync and async acquisition loops. */
interface FenceLoopContext {
  recovered?:boolean;
  recoveryKind?: string;
  slotReceipts?:PreparedBindingSlots;
  quota: {passes:number};
  legacyAttempt?: { generation: string; capture?: LegacyCapture; result?: LegacyEvidenceResult; confirmed?: boolean };
  readonly options: IdentityFenceOptions;
  readonly lockPath: string;
  readonly dir: string;
  readonly relative: string;
  readonly lock: string;
  readonly observe?: (event: LockObservation) => void;
  readonly startedAt: number;
  readonly deadline: number;
  /** Monotone clock of this loop (`options.now` or `performance.now`). */
  readonly now: () => number;
  /** Holder record reads performed by the wait loop (one per round). */
  holderReads: number;
  /** Stability key of the previous round (the "same blocker" test). */
  waitKey?: string;
  /** Contiguous rounds observed on `waitKey`. */
  waitRound: number;
  readonly state: WaitState;
  attempts: number;
}

function newLoopContext(lockPath: string, options: IdentityFenceOptions): FenceLoopContext {
  const dir = dirname(lockPath);
  ensureIdentityDir(dir);
  if (!options.preserveLockArchives) sweepOrphanFiles(dir, "identity");
  const observe = options.observe;
  const quota=options.signal ? LEGACY_PASS_QUOTAS.get(options.signal) ?? {passes:0} : {passes:0};
  if(options.signal)LEGACY_PASS_QUOTAS.set(options.signal,quota);
  const now = options.now ?? (() => performance.now());
  const started = now();
  return {
    quota,
    options,
    lockPath,
    dir,
    relative: options.relativeLockPath ?? defaultRelativeLockPath(lockPath),
    lock: logicalLockId(lockPath),
    ...(observe ? { observe } : {}),
    startedAt: started,
    deadline: started + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    now,
    holderReads: 0,
    waitRound: 0,
    state: { stable: true },
    attempts: 0
  };
}

function legacyPass(ctx: FenceLoopContext,capture:LegacyCapture):LegacyEvidenceResult {
  if(ctx.quota.passes>=2)return {dead:false,reasonCode:'legacy-inventory-incomplete',reason:'legacy inventory attempt quota exhausted'};
  ctx.quota.passes++;
  return collectLegacyEvidence(capture,ctx.deadline,identitySelf);
}

/** Throw the bounded R7 diagnostic when the budget is spent; else return. */
function fenceTimedOut(ctx: FenceLoopContext): void {
  if (ctx.now() < ctx.deadline) return;
  notifyObserver(ctx.observe, {
    lock: ctx.lock,
    event: "timeout",
    waitMs: ctx.now() - ctx.startedAt,
    attempts: ctx.attempts,
    holderReads: ctx.holderReads
  });
  throw timeoutDiagnostic(
    ctx.lockPath,
    ctx.state,
    ctx.startedAt,
    ctx.deadline - ctx.startedAt,
    ctx.relative
  );
}

/**
 * Gap before the next round: exponential on a CONTIGUOUS blocker (the same
 * stability key observed again), reset to the base gap as soon as the blocker
 * changes — a new generation is re-read at once — capped and jittered. A dead
 * holder is reclaimed on the FIRST round, so this only ever spaces out rounds
 * that observed a holder the classifier called undecidable or alive: the
 * queueing shape that used to burn the CPU at a fixed 50 ms.
 */
function nextWaitGapMs(ctx: FenceLoopContext): number {
  const key = ctx.state.lastKey;
  ctx.waitRound = key !== undefined && key === ctx.waitKey ? ctx.waitRound + 1 : 0;
  ctx.waitKey = key;
  const remaining = Math.max(0, ctx.deadline - ctx.now());
  const gap = ctx.options.backoffDelayMs?.(ctx.waitRound)
    ?? identityWaitBackoffDelayMs(ctx.waitRound, Math.random());
  return Math.max(0, Math.min(gap, remaining));
}

/** Synchronous identity fence (CLI / sync binding writer). */
export function withIdentityFenceSync<T>(
  lockPath: string,
  fn: (lease: IdentityFenceLease) => T,
  options: IdentityFenceOptions = {}
): T {
  try{return withIdentityFenceSyncInternal(lockPath,fn,options);}catch(error){throw redactIdentityStorageError(error);}
}

function withIdentityFenceSyncInternal<T>(
  lockPath: string,
  fn: (lease: IdentityFenceLease) => T,
  options: IdentityFenceOptions
): T {
  const ctx = newLoopContext(lockPath, options);
  const sleep = options.waitMs ?? ((ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  });
  try {
  // `wait` fires only when a round actually fails by contention (live holder or
  // retry), never before an uncontended first round.
  let waited = false;
  let lease: IdentityFenceLease | undefined;
  for (;;) {
    fenceTimedOut(ctx);
    const outcome = acquireIdentityRoundOnce(ctx);
    if (outcome !== undefined) {
      lease = outcome;
      break;
    }
    if (!waited) { waited = true; notifyObserver(ctx.observe, { lock: ctx.lock, event: "wait" }); }
    fenceTimedOut(ctx);
    // Back off on the SAME blocker instead of re-polling at a fixed rate: the
    // fence record and /proc are re-read once per round, and the round count
    // behind a live holder is what used to cost the whole machine's CPU.
    sleep(nextWaitGapMs(ctx));
  }
  const acquiredAt = ctx.now();
  try {
    repairForLease(ctx, lease);
    fenceTimedOut(ctx);
    const result=fn(lease);
    fenceTimedOut(ctx);
    return result;
  } finally {
    lease.release();
    notifyObserver(ctx.observe, {
      lock: ctx.lock,
      event: "released",
      holdMs: ctx.now() - acquiredAt
    });
  }
  } finally { if(ctx.legacyAttempt?.capture)closeSync(ctx.legacyAttempt.capture.fd); }
}

/** Asynchronous identity fence (the identity worker's binding transaction). */
export async function withIdentityFence<T>(
  lockPath: string,
  fn: (lease: IdentityFenceLease) => T | Promise<T>,
  options: IdentityFenceOptions = {}
): Promise<T> {
  try{return await withIdentityFenceInternal(lockPath,fn,options);}catch(error){throw redactIdentityStorageError(error);}
}

async function withIdentityFenceInternal<T>(
  lockPath: string,
  fn: (lease: IdentityFenceLease) => T | Promise<T>,
  options: IdentityFenceOptions
): Promise<T> {
  const ctx = newLoopContext(lockPath, options);
  const signal = options.signal;
  try {
  // Same lazy `wait` as the sync variant above: real contention only.
  let waited = false;
  let lease: IdentityFenceLease | undefined;
  for (;;) {
    fenceTimedOut(ctx);
    if (signal?.aborted) {
      notifyObserver(ctx.observe, {
        lock: ctx.lock,
        event: "timeout",
        waitMs: ctx.now() - ctx.startedAt,
        attempts: ctx.attempts,
        holderReads: ctx.holderReads
      });
      throw new LockCancelledError(lockPath, String(signal.reason ?? "aborted"));
    }
    const outcome = acquireIdentityRoundOnce(ctx);
    if (outcome !== undefined) {
      lease = outcome;
      break;
    }
    if (!waited) { waited = true; notifyObserver(ctx.observe, { lock: ctx.lock, event: "wait" }); }
    fenceTimedOut(ctx);
    // Same jittered, capped, exponential gap as the sync loop: one record read
    // and one /proc probe per round, never a fixed 50 ms re-poll of a live holder.
    const gap = nextWaitGapMs(ctx);
    // Cooperative cancellation between poll attempts only; a transaction
    // already entered under the fence finishes (released in the finally). An
    // injected `waitMs` REPLACES the timer entirely (a test's clock advances when
    // it is asked to wait, and no real time passes).
    const injected = ctx.options.waitMs;
    if (injected !== undefined) {
      if (signal?.aborted) continue;
      injected(gap);
    } else if (signal !== undefined) {
      if (signal.aborted) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, gap);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, gap));
    }
  }
  const acquiredAt = ctx.now();
  try {
    repairForLease(ctx, lease);
    fenceTimedOut(ctx);
    let durableCommit = false; const monitoredLease: IdentityFenceLease = { ...lease, markDurableCommit: () => { durableCommit = true; } }; // durableCommit only when commitBinding marks it after its durable append; a bare begin/end pair never sets it
    const result = await fn(monitoredLease); if (!durableCommit) fenceTimedOut(ctx); return result;
  } finally {
    lease.release();
    notifyObserver(ctx.observe, {
      lock: ctx.lock,
      event: "released",
      holdMs: ctx.now() - acquiredAt
    });
  }
  } finally { if(ctx.legacyAttempt?.capture)closeSync(ctx.legacyAttempt.capture.fd); }
}

/**
 * One acquisition round inside a loop context: the lease on success, undefined
 * when the round must wait (blocker observed) or immediately re-run (retry).
 */
function acquireIdentityRoundOnce(ctx: FenceLoopContext): IdentityFenceLease | undefined {
  ctx.attempts += 1;
  const self = identitySelf();
  const outcome = acquireIdentityRound(ctx.lockPath, ctx.dir, self, ctx);
  if (outcome.lease !== undefined) {
    notifyObserver(ctx.observe, {
      lock: ctx.lock,
      event: "acquired",
      waitMs: ctx.now() - ctx.startedAt,
      attempts: ctx.attempts
    });
    return outcome.lease;
  }
  if (outcome.blocker !== undefined) {
    observeBlocker(ctx.state, outcome.blocker);
    observeHolderGone(ctx, self, outcome.holderRead);
    ctx.options.onBlocker?.(outcome.blocker.info, outcome.blocker.key);
  } else ctx.state.stable = false;
  return undefined;
}

/**
 * Record, for the NEXT round, that the holder observed right now is gone.
 *
 * The decision is taken on the record the round ALREADY read (`read`), so the
 * proof is bound to the generation it was taken on — a waiter never carries a
 * stale generation into a recovery — and the wait costs ONE disk read and ONE
 * `/proc` probe per round instead of two of each, which is half of what a fixed
 * 50 ms poll was burning.
 */
function observeHolderGone(
  ctx: FenceLoopContext,
  self: SelfIdent,
  read: Exclude<IdentityLockRead, "absent" | { kind: "io-error" }> | undefined
): void {
  const info = ctx.state.lastInfo;
  ctx.holderReads += 1;
  if (info === undefined || info.blockerType !== "LOCK"
    || typeof read !== "object" || (read.kind !== "v2" && read.kind !== "adapter")
    || read.rec.token !== info.generation) {
    ctx.state.holderGone = undefined;
    return;
  }
  ctx.state.holderGone = holderProcessGone(read, self) ? { generation: read.rec.token } : undefined;
}

// ---------------------------------------------------------------------------
// R5 — non-destructive tail neutralization for the shared binding journal.
// ---------------------------------------------------------------------------

export interface TailNeutralized {
  readonly offset: number;
  readonly length: number;
  readonly sha256: string;
}

const TAIL_CHUNK = 64 * 1024;

function readRange(fd: number, start: number, end: number): Buffer {
  const buffer = Buffer.alloc(end - start);
  let read = 0;
  while (read < buffer.length) {
    const n = readSync(fd, buffer, read, buffer.length - read, start + read);
    if (n === 0) throw new Error("binding journal changed during read");
    read += n;
  }
  return buffer;
}

/**
 * Terminate an unterminated final suffix of the journal with exactly one
 * appended `\n` (R5). No byte before the suffix is ever rewritten or removed;
 * the operation is idempotent. `offset`/`length` are in bytes, `sha256` covers
 * the ORIGINAL suffix without the added separator; no content is exposed.
 */
export function neutralizeBindingsTail(file: string, held: () => boolean = () => true,
  beforeSeparate?: (tail: TailNeutralized) => void): TailNeutralized | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r+");
  } catch (e) {
    if (errnoOf(e) === "ENOENT") return undefined;
    throw e;
  }
  try {
    const before = fstatSync(fd);
    if (before.size === 0) return undefined;
    // Locate the last line feed (bounded reverse scan).
    let lastNl = -1;
    for (let probe = before.size; probe > 0 && lastNl === -1;) {
      const start = Math.max(0, probe - TAIL_CHUNK);
      const chunk = readRange(fd, start, probe);
      const idx = chunk.lastIndexOf(10);
      if (idx !== -1) lastNl = start + idx;
      probe = start;
    }
    const suffixStart = lastNl === -1 ? 0 : lastNl + 1;
    const st1 = fstatSync(fd);
    if (st1.dev !== before.dev || st1.ino !== before.ino || st1.size !== before.size) {
      // Possession/inode changed under us: re-read fresh, apply nothing stale.
      return neutralizeBindingsTail(file, held, beforeSeparate);
    }
    if (suffixStart >= st1.size) return undefined; // already terminated: no-op
    const suffix = readRange(fd, suffixStart, st1.size);
    const st2 = fstatSync(fd);
    if (st2.dev !== st1.dev || st2.ino !== st1.ino || st2.size !== st1.size) {
      return neutralizeBindingsTail(file, held, beforeSeparate);
    }
    const tail = { offset: suffixStart, length: st2.size - suffixStart, sha256: sha256Bytes(suffix) };
    beforeSeparate?.(tail);
    // Append exactly one separator, byte-count checked, then fsync file + dir.
    const appendFd = openSync(file, "a");
    try {
      const pathStat = statSync(file); const appendStat = fstatSync(appendFd);
      if (!held() || pathStat.dev !== before.dev || pathStat.ino !== before.ino || appendStat.ino !== before.ino || pathStat.size !== before.size) throw new Error('binding journal changed before neutralization');
      const written = writeSync(appendFd, "\n");
      if (written !== 1) {
        const err = new Error("binding journal separator short write");
        (err as NodeJS.ErrnoException).code = "ENOSPC";
        throw err;
      }
      fsyncSync(appendFd);
    } finally {
      try {
        closeSync(appendFd);
      } catch {
        // best-effort
      }
    }
    fsyncDirectory(dirname(file));
    return tail;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
    }
  }
}

/**
 * Attest the journal's durability after a recovery (R5 idempotence): a visible
 * separator whose previous fsync is unattested is fsynced now, content-free.
 */
export function attestBindingsTailDurable(file: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r+");
    fsyncSync(fd);
  } catch (e) {
    if (errnoOf(e) === "ENOENT") return;
    throw e;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
    }
  }
  fsyncDirectory(dirname(file));
}
