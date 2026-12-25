/**
 * H2A-RA r4 (BRIEF §4 "Required `ready` fields", §8 native authorization,
 * §10 non-resurrection): the runner-authority checker lane A calls at the
 * native effect boundary.
 *
 * Authority is not a boolean derived from "is the process still alive". It is
 * one exact tuple — this runner, this trunk, this broker generation, this boot,
 * and a deadline that has not passed — stored durably so a restarted host reads
 * a revocation it did not witness, and so a store it cannot read is a refusal
 * rather than a stale positive.
 *
 * Two rules shape every entry point below:
 *
 * 1. FAIL CLOSED. A missing, unreadable, malformed or expired authority is
 *    `authority-invalid`. There is no default grant, and no cached positive
 *    that survives a revocation.
 * 2. ONE WAY. Every transition is terminal for the identity it revokes: an
 *    expired generation cannot be renewed by a delayed frame, and an invalid
 *    record keeps its `invalidatedReason` so a caller can report WHY instead of
 *    a bare "no".
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { bootRecordPath, clearBootRecord } from "../../../../link/boot-record.js";

import {
  isAbsoluteDeadlineMs,
  isCanonicalDecimalString,
  isOpaqueAsciiId,
  type RemoteRunnerAuthorityIds
} from "./authority-ids.js";
import type { ExclusionsLocationOptions } from "./exclusions.js";
import { resolveExclusionsDir } from "./exclusions.js";
import { readProcUptime } from "./lease-deadline.js";
import { readRunnerLockOwner } from "./runner-lock.js";
import type { NodeKeyOptions } from "./keyring.js";

export const RUNNER_AUTHORITY_FILENAME = "runner-authority.json";

/** Why a check answered no. Every value is reportable; none is a secret. */
export type RunnerAuthorityRefusal =
  | "authority-absent"
  | "authority-unavailable"
  | "authority-invalid"
  | "authority-expired"
  | "authority-generation-mismatch"
  | "authority-boot-mismatch"
  | "authority-trunk-mismatch"
  | "authority-runner-gone";

/** The durable record: the identity the whole workstation serves under. */
export interface RunnerAuthorityRecord extends RemoteRunnerAuthorityIds {
  /** Absolute deadline of this authority, SERVER epoch milliseconds. */
  readonly authorityExpiresAtMs: number;
  readonly version: 1;
  /** Stable per claim of the runner lock: a new runner is a new authority. */
  readonly runnerIncarnation: string;
  /** When this record was published (LOCAL epoch ms), for status only. */
  readonly issuedAtMs: number;
  /**
   * The calibration that makes `authorityExpiresAtMs` readable by a host whose
   * wall clock disagrees with the broker's: the server reading at publication,
   * and the suspend-aware boot uptime at that same instant. Both are required;
   * an authority that cannot be converted fails closed rather than being
   * compared against `Date.now()`.
   */
  readonly serverNowMs: number;
  readonly serverBootMs: number;
}

export type RunnerAuthorityState =
  | { readonly state: "valid"; readonly record: RunnerAuthorityRecord }
  | { readonly state: "invalid"; readonly reason: RunnerAuthorityRefusal };

export type RunnerAuthorityCheck =
  | { readonly valid: true; readonly record: RunnerAuthorityRecord }
  | { readonly valid: false; readonly reason: RunnerAuthorityRefusal };

/** What a caller must present to be authorized under the current authority. */
export interface RunnerAuthorityQuery extends RemoteRunnerAuthorityIds {}

export interface RunnerAuthorityStoreOptions extends ExclusionsLocationOptions {
  /** Injected for tests and for the qualified clock; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Suspend-aware boot uptime in milliseconds (`CLOCK_BOOTTIME`). Defaults to
   * `/proc/uptime`; returning `null` means "cannot tell", which fails closed.
   */
  readonly readBootMs?: () => number | null;
}

/** The default boot source: `CLOCK_BOOTTIME` via `/proc/uptime`. */
function defaultBootMs(): number | null {
  return readProcUptime()?.bootMs ?? null;
}

/**
 * The boot reading every authority deadline is measured on. Exported so the
 * trunk client extrapolates server time on the SAME clock the store judges it.
 */
export function readBootMs(options: RunnerAuthorityStoreOptions): number | null {
  try {
    const value = (options.readBootMs ?? defaultBootMs)();
    if (value === null || !Number.isFinite(value) || value < 0) return null;
    return Math.round(value);
  } catch {
    return null;
  }
}

export function resolveRunnerAuthorityPath(options: ExclusionsLocationOptions = {}, access: "read" | "write" = "read"): string {
  return bootRecordPath(join(resolveExclusionsDir(options), RUNNER_AUTHORITY_FILENAME), access, options.env);
}

/**
 * The keyring options the runner lock is addressed with. The authority store is
 * keyed by the store `configDir`; the lock lives beside the keyring, and both
 * resolve from the same `configDir`/`env` pair, so one option object addresses
 * the two records of one workstation.
 */
function keyOptions(options: RunnerAuthorityStoreOptions): NodeKeyOptions {
  return {
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  };
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseRecord(raw: string): RunnerAuthorityRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec["version"] !== 1) return null;
  // The shared parser is written for the share-scoped identity, which carries a
  // share revision; the runner authority is runner-scoped and has none, so the
  // generation/boot/trunk fields are validated with the same predicates here.
  if (!isCanonicalDecimalString(rec["brokerGeneration"])) return null;
  if (!isOpaqueAsciiId(rec["bootId"])) return null;
  if (!isOpaqueAsciiId(rec["trunkId"])) return null;
  if (!isNonEmpty(rec["runnerIncarnation"])) return null;
  if (typeof rec["issuedAtMs"] !== "number" || !Number.isSafeInteger(rec["issuedAtMs"])) return null;
  if (!isAbsoluteDeadlineMs(rec["authorityExpiresAtMs"])) return null;
  // Without both calibration fields the deadline is an absolute server stamp
  // this host cannot convert, so the record is not usable at all.
  if (!isAbsoluteDeadlineMs(rec["serverNowMs"])) return null;
  if (typeof rec["serverBootMs"] !== "number" || !Number.isSafeInteger(rec["serverBootMs"])) return null;
  if (rec["serverBootMs"] < 0) return null;
  // An extra field is a record this build cannot reason about: refuse it
  // rather than silently ignoring something another writer added.
  const expected = [
    "authorityExpiresAtMs",
    "bootId",
    "brokerGeneration",
    "issuedAtMs",
    "runnerIncarnation",
    "serverBootMs",
    "serverNowMs",
    "trunkId",
    "version"
  ];
  if (Object.keys(rec).some((key) => !expected.includes(key))) return null;
  return {
    version: 1,
    brokerGeneration: rec["brokerGeneration"] as string,
    bootId: rec["bootId"] as string,
    trunkId: rec["trunkId"] as string,
    runnerIncarnation: rec["runnerIncarnation"] as string,
    issuedAtMs: rec["issuedAtMs"],
    authorityExpiresAtMs: rec["authorityExpiresAtMs"],
    serverNowMs: rec["serverNowMs"],
    serverBootMs: rec["serverBootMs"]
  };
}

function writeRecord(path: string, record: RunnerAuthorityRecord): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // mode already requested on creation
  }
  const staging = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(staging, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(staging, path);
  } catch (err) {
    try {
      rmSync(staging, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Publish the authority a fresh `up` serves under. Called once per runner
 * claim, after the lock is won and before any remote effect is accepted.
 *
 * `serverNowMs` is the broker's clock reading carried by `ready`; it is stored
 * next to the boot uptime at the same instant so a later reader can convert the
 * absolute server deadline without consulting a possibly-wrong wall clock.
 */
export function publishRunnerAuthority(
  input: RemoteRunnerAuthorityIds &
    RunnerAuthorityStoreOptions & {
      readonly runnerIncarnation?: string;
      /** Absolute deadline in SERVER time; `ready`-stamped once the broker names it. */
      readonly authorityExpiresAtMs: number;
      /** The server clock reading this deadline is expressed in. */
      readonly serverNowMs: number;
    }
): RunnerAuthorityState {
  const nowMs = (input.now ?? Date.now)();
  const bootMs = readBootMs(input);
  if (bootMs === null) {
    // No monotonic anchor means the deadline could only be compared against the
    // wall clock later, which is the bug this field exists to avoid.
    return { state: "invalid", reason: "authority-unavailable" };
  }
  const record: RunnerAuthorityRecord = {
    version: 1,
    brokerGeneration: input.brokerGeneration,
    bootId: input.bootId,
    trunkId: input.trunkId,
    runnerIncarnation: input.runnerIncarnation ?? randomUUID(),
    issuedAtMs: nowMs,
    authorityExpiresAtMs: input.authorityExpiresAtMs,
    serverNowMs: input.serverNowMs,
    serverBootMs: bootMs
  };
  if (
    !isCanonicalDecimalString(record.brokerGeneration) ||
    !isOpaqueAsciiId(record.bootId) ||
    !isOpaqueAsciiId(record.trunkId) ||
    !isAbsoluteDeadlineMs(record.authorityExpiresAtMs) ||
    !isAbsoluteDeadlineMs(record.serverNowMs)
  ) {
    return { state: "invalid", reason: "authority-invalid" };
  }
  try {
    writeRecord(resolveRunnerAuthorityPath(input, "write"), record);
  } catch {
    return { state: "invalid", reason: "authority-unavailable" };
  }
  return { state: "valid", record };
}

/**
 * Read the current record without judging it. `null` covers both "no record"
 * and "unreadable": callers that must distinguish use `checkRunnerAuthority`,
 * which fails closed on both.
 */
export function readRunnerAuthority(
  options: RunnerAuthorityStoreOptions = {}
): RunnerAuthorityState {
  const path = resolveRunnerAuthorityPath(options);
  if (!existsSync(path)) return { state: "invalid", reason: "authority-absent" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { state: "invalid", reason: "authority-unavailable" };
  }
  const record = parseRecord(raw);
  if (record === null) return { state: "invalid", reason: "authority-invalid" };
  return { state: "valid", record };
}

/**
 * THE check lane A calls at the native effect boundary (BRIEF §8): before the
 * actual PTY write, resize or stop dispatch, under the local share gate.
 *
 * It re-reads the store every time — a positive answer is never cached — and
 * refuses on an absent, unreadable or malformed record, a passed deadline, or
 * any identity the caller names that the record does not match. Identity
 * comparison is exact string equality: a generation is never coerced, and
 * `"07"` never matches `"7"`.
 */
export function isRunnerAuthorityCurrent(
  query: RunnerAuthorityQuery,
  options: RunnerAuthorityStoreOptions = {}
): RunnerAuthorityCheck {
  if (
    !query ||
    typeof query !== "object" ||
    !isCanonicalDecimalString(query.brokerGeneration) ||
    !isOpaqueAsciiId(query.bootId) ||
    !isOpaqueAsciiId(query.trunkId)
  ) {
    return { valid: false, reason: "authority-invalid" };
  }
  const read = readRunnerAuthority(options);
  if (read.state !== "valid") return { valid: false, reason: read.reason };
  const record = read.record;
  if (query.brokerGeneration !== record.brokerGeneration) {
    return { valid: false, reason: "authority-generation-mismatch" };
  }
  if (query.bootId !== record.bootId) {
    return { valid: false, reason: "authority-boot-mismatch" };
  }
  if (query.trunkId !== record.trunkId) {
    return { valid: false, reason: "authority-trunk-mismatch" };
  }
  // The deadline is a SERVER stamp. Comparing it to the local wall clock is off
  // by the workstation/broker clock difference, in whichever direction that
  // happens to point: a slow workstation would be granted effects past the
  // deadline. Advance the anchor by the suspend-aware boot uptime instead, and
  // fail closed when that anchor is unavailable or has gone backwards.
  const bootMs = readBootMs(options);
  if (bootMs === null || bootMs < record.serverBootMs) {
    return { valid: false, reason: "authority-unavailable" };
  }
  const serverNowMs = record.serverNowMs + (bootMs - record.serverBootMs);
  if (!Number.isFinite(serverNowMs) || serverNowMs >= record.authorityExpiresAtMs) {
    return { valid: false, reason: "authority-expired" };
  }
  // BRIEF §3: "a runner crash invalidates its native-host authority". A crash
  // leaves the record readable until its deadline, so the tuple alone would
  // keep granting effects to a runner that is gone. The lock record is the
  // durable evidence of which incarnation holds the slot: an authority whose
  // runner no longer owns it — or whose slot another runner has taken — is
  // invalid NOW, not at the deadline.
  if (readRunnerLockOwner(keyOptions(options))?.token !== record.runnerIncarnation) {
    return { valid: false, reason: "authority-runner-gone" };
  }
  return { valid: true, record };
}

/**
 * Fence every remote authority: `down`, a kill, an authority expiry or a clock
 * discontinuity. Removing the record — rather than flipping a flag inside it —
 * means a crash between the fence and its announcement cannot leave a readable
 * grant behind.
 */
export function invalidateRunnerAuthority(options: RunnerAuthorityStoreOptions = {}): boolean {
  return clearBootRecord(join(resolveExclusionsDir(options), RUNNER_AUTHORITY_FILENAME), options.env);
}

/** Host identity of this machine, for the status line only. */
export function runnerAuthorityHost(): string {
  return hostname();
}
