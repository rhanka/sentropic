/**
 * Session opt-in allowlist — default-deny, bound to the exact triple
 * `(sid, hostGeneration, incarnation)` (MONDAY.md r3b `§4.3.4`, BRIEF §5).
 *
 * Stored beside `exclusions.json` under the same `<configDir>/remote-control/`
 * directory: `share-allowlist.json` (0600, v1 terminal, v2 live, v3 history, v4 resume evidence, atomic rename under
 * the SHARED `.exclusions.lock` used by `off` / `on`). Directory mode is 0700.
 *
 * A missing file means an empty allowlist: nothing is shared. A corrupt or
 * unreadable file fails closed with `share-allowlist-unavailable`.
 *
 * r3b owner decision (`OC-S4`): an entry carries no isolation hash. Any local
 * session of the owner can be opted in; exclusions remain an additional deny.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  statSync
} from "node:fs";
import { join } from "node:path";
import { cliHost, type Cli } from "../../../../conversation/adapters/contract.js";
import { HISTORY_CONSENT } from "../../../../conversation/consent.js";
import { drainHandoffs, WITHDRAWAL_PENDING } from "../../../../conversation/handoff.js";
import { STORES_UNCHANGED } from "../../../../conversation/read-gate.js";

import { replaceDurably } from "../identity/durable.js";
import { LockTimeoutError, withLockSync } from "../local-files/locks.js";
// The public link shares this store. Its exclusion reader uses the same
// files and aliases without importing the local presence and server stack.
import {
  isSidExcluded,
  readExclusions,
  resolveExclusionsDir,
  validateSessionTarget,
  type ExclusionsLocationOptions
} from "../../../../link/exclusions.js";
import { isShareRevision } from "./authority-ids.js";
import {
  isRemoteControlEnabled,
  isRemoteControlKilledByEnv,
  REMOTE_CONTROL_DISABLED_MESSAGE,
  REMOTE_CONTROL_DISABLED_REASON,
  REMOTE_CONTROL_OFF_ENV
} from "./flag.js";
import { outdatedAgent } from "./runner-lock.js";
import { isCanonicalCatalogueSid, nativeCatalogueSid } from "./wire-ids.js";

export const SHARE_MODE_OPT_IN = "opt-in" as const;
export const SHARE_ALLOWLIST_FILENAME = "share-allowlist.json";

export interface StoredShareOptInEntry {
  readonly sid: string;
  readonly hostGeneration: string;
  readonly incarnation: string;
  readonly optedInAt: string;
  /**
   * Fresh 128-bit base64url value minted on every successful opt-in (BRIEF
   * r4 §5.3). A channel, lease or frame bound to a previous revision is
   * invalid the moment a new one is written.
   */
  readonly shareRevision: string;
  readonly liveChatRevision?: string;
  /** V3. Require both this exact live-chat share and the current local terms. */
  readonly historyRevision?: string;
  readonly historyConsent?: typeof HISTORY_CONSENT;
  readonly captureConsent?: CaptureConsent;
  /** Local continuity evidence only. Never an independent grant. */
  readonly claudeProof?: string;
  /** Former native IDs can only withdraw or exclude the moved grant. */
  readonly priorSids?: readonly string[];
}

/** Mint the 128-bit base64url revision of one successful opt-in. */
export function mintShareRevision(): string {
  return randomBytes(16).toString("base64url");
}

const reservedRevisions = new WeakSet<{ readonly revision: string }>();

/** Pin adapter evidence to a locally minted revision before the consent prompt. */
export function reserveShareRevision(): { readonly revision: string } {
  const reservation = Object.freeze({ revision: mintShareRevision() });
  reservedRevisions.add(reservation);
  return reservation;
}

export type CaptureConsent = { readonly tool: Exclude<Cli, "claude">; readonly proof: string };

function isCaptureConsent(value: unknown): value is CaptureConsent {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { tool, proof } = value as Record<string, unknown>;
  return cliHost(tool) !== null && tool !== "claude" && validProof(proof);
}

export interface StoredShareAllowlistFile {
  readonly version: 1 | 2 | 3 | 4 | 5;
  readonly entries: readonly StoredShareOptInEntry[];
  /** A destination withdrawn before a move must stay closed on later polls. */
  readonly withdrawnSids?: readonly string[];
}

export interface ShareTriple {
  readonly sid: string;
  readonly hostGeneration: string;
  readonly incarnation: string;
}

export interface ShareAllowlistOptions extends ExclusionsLocationOptions {
  readonly now?: () => number;
}

export type ShareAllowlistReadResult =
  | { readonly ok: true; readonly file: StoredShareAllowlistFile }
  | { readonly ok: false; readonly reason: "share-allowlist-unavailable"; readonly message: string };

export type ShareOptInResult =
  | { readonly ok: true; readonly entry: StoredShareOptInEntry; readonly replaced: boolean }
  | {
      readonly ok: false;
      readonly reason:
        | "killed-by-env"
        | "remote-control-disabled"
        | "invalid-session"
        | "excluded"
        | "exclusion-state-unavailable"
        | "agent-outdated"
        | "share-allowlist-unavailable";
      readonly message: string;
    };

export type ShareOptOutResult =
  | { readonly ok: true; readonly sessionId: string; readonly removed: boolean; readonly entries: readonly StoredShareOptInEntry[] }
  | { readonly ok: false; readonly reason: "invalid-session" | "share-allowlist-unavailable" | "deny-unconfirmed" | "agent-outdated"; readonly message: string };

export type ShareRevokeAllResult =
  | { readonly ok: true; readonly revoked: number; readonly entries: readonly StoredShareOptInEntry[] }
  | { readonly ok: false; readonly reason: "share-allowlist-unavailable" | "deny-unconfirmed"; readonly message: string };

export type ShareGateFailureReason =
  | "excluded"
  | "catalogue-stale"
  | "stale-incarnation"
  | "stale-share-revision"
  | "share-mode-not-opt-in"
  | "share-allowlist-unavailable";

export type ShareGateResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: ShareGateFailureReason;
    };

/** The gate's answer, in the vocabulary the terminal bridges already speak. */
export type ShareGateDecision = ShareGateResult;

/**
 * BRIEF §3 "Startup rules": `H2A_REMOTE_SHARE_MODE=opt-in` behavior is
 * required and there is no permissive default.
 *
 * `opt-in` is therefore the only mode this build implements, and it is what
 * every environment resolves to — including an unset one. The parameter is kept
 * so a caller reads the mode through this single function instead of the
 * environment, which is what makes "no other mode" checkable rather than
 * aspirational.
 */
export function resolveShareMode(env: Readonly<Record<string, string | undefined>> = process.env): typeof SHARE_MODE_OPT_IN {
  return SHARE_MODE_OPT_IN;
}

export function resolveShareAllowlistFilePath(options: ExclusionsLocationOptions = {}): string {
  return join(resolveExclusionsDir(options), SHARE_ALLOWLIST_FILENAME);
}

// Writers replace the file or advance its ctime on a repeated withdrawal.
// Compare the snapshot under the write lock after asynchronous inventory lookup.
export function shareStoreStamp(options: ExclusionsLocationOptions): string {
  const file = statSync(resolveShareAllowlistFilePath(options), { bigint: true, throwIfNoEntry: false });
  return file ? [file.dev, file.ino, file.ctimeNs].join(":") : "absent";
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // mode already requested on creation
  }
}

function atomicWriteJson0600(dir: string, targetPath: string, payload: unknown, onRenamed?: () => void): boolean {
  ensurePrivateDir(dir);
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  // The writer holds .exclusions.lock through both scans and both syncs.
  // Cancel old sends first. Wait only after releasing the lock because
  // a sender can itself be waiting for that lock.
  drainHandoffs(dir, "immediate");
  replaceDurably(tmpPath, targetPath, body, onRenamed);
  return drainHandoffs(dir, "immediate");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Keep the v1 layout readable by terminal-only installations whenever possible.
function shareFile(entries: readonly StoredShareOptInEntry[], withdrawnSids?: readonly string[]): StoredShareAllowlistFile {
  const version = entries.some(e => e.captureConsent) ? 5 : withdrawnSids?.length || entries.some(e => e.claudeProof) ? 4 : entries.some(e => e.historyRevision) ? 3 :
    entries.some(e => e.liveChatRevision !== undefined) ? 2 : 1;
  return { version, entries, ...(withdrawnSids?.length && { withdrawnSids }) };
}

function validProof(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function parseShareAllowlistFile(raw: string): StoredShareAllowlistFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "version" && key !== "entries" && key !== "withdrawnSids") return null;
  }
  const version = obj["version"];
  if ((version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5) || !Array.isArray(obj["entries"])) return null;
  const entries: StoredShareOptInEntry[] = [];
  for (const item of obj["entries"] as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const live = version !== 1 && Object.hasOwn(rec, "liveChatRevision");
    if (live && rec["liveChatRevision"] !== rec["shareRevision"]) return null;
    const history = version >= 3 && Object.hasOwn(rec, "historyRevision");
    const proof = version >= 4 && Object.hasOwn(rec, "claudeProof") ? rec["claudeProof"] : undefined;
    if (proof !== undefined && !validProof(proof)) return null;
    const capture = rec["captureConsent"];
    if (Object.hasOwn(rec, "captureConsent") &&
        (version !== 5 || !isCaptureConsent(capture) || !history || proof)) return null;
    const prior = rec["priorSids"];
    if (prior !== undefined && (!proof || !Array.isArray(prior) || !prior.every(isCanonicalCatalogueSid) ||
        prior.includes(rec["sid"]) || new Set(prior).size !== prior.length)) return null;
    if (history && (!live || rec["historyRevision"] !== rec["shareRevision"])) return null;
    // Missing or unfamiliar terms invalidate only this conversation grant.
    // Keep validating the identity and both revisions before dropping it.
    const agreed = history && rec["historyConsent"] === HISTORY_CONSENT;
    const keys = Object.keys(rec).filter(key =>
      !(live && key === "liveChatRevision") && !(history && key === "historyRevision") &&
      !(capture && key === "captureConsent") && !(version >= 3 && key === "historyConsent") && !(proof && (key === "claudeProof" || key === "priorSids"))).sort();
    if (keys.length !== 5) return null;
    if (
      keys[0] !== "hostGeneration" ||
      keys[1] !== "incarnation" ||
      keys[2] !== "optedInAt" ||
      keys[3] !== "shareRevision" ||
      keys[4] !== "sid"
    ) {
      return null;
    }
    if (!isNonEmptyString(rec["sid"]) || !isCanonicalCatalogueSid(rec["sid"])) return null;
    if (!isNonEmptyString(rec["hostGeneration"]) || !isNonEmptyString(rec["incarnation"])) return null;
    if (!isNonEmptyString(rec["optedInAt"])) return null;
    // A half-written or hand-edited revision is not a revision: the store
    // refuses rather than authorizing on a malformed identity.
    if (!isShareRevision(rec["shareRevision"])) return null;
    entries.push({
      sid: rec["sid"],
      hostGeneration: rec["hostGeneration"],
      incarnation: rec["incarnation"],
      optedInAt: rec["optedInAt"],
      shareRevision: rec["shareRevision"],
      ...(proof && { claudeProof: proof }),
      ...(prior && { priorSids: prior }),
      ...(isCaptureConsent(capture) && { captureConsent: capture }),
      ...(agreed ? { historyRevision: rec["shareRevision"], historyConsent: HISTORY_CONSENT } : {}),
      ...(live ? { liveChatRevision: rec["shareRevision"] } : {})
    });
  }
  // V5 is emitted only for stores containing a tool-pinned grant.
  if (version === 5 && !entries.some(entry => entry.captureConsent)) return null;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.sid)) return null;
    seen.add(entry.sid);
  }
  const withdrawnSids = obj["withdrawnSids"];
  if (withdrawnSids !== undefined && (version < 4 || !Array.isArray(withdrawnSids) ||
      !withdrawnSids.every(id => isCanonicalCatalogueSid(id) && !seen.has(id)))) return null;
  return { version, entries, ...(withdrawnSids && { withdrawnSids }) };
}

function readShareAllowlistUnlocked(filePath: string): ShareAllowlistReadResult {
  if (!existsSync(filePath)) {
    return { ok: true, file: { version: 1, entries: [] } };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      ok: false,
      reason: "share-allowlist-unavailable",
      message: `share-allowlist-unavailable: cannot read the allowlist (${
        err instanceof Error ? err.message : String(err)
      })`
    };
  }
  const parsed = parseShareAllowlistFile(raw);
  if (!parsed) {
    return {
      ok: false,
      reason: "share-allowlist-unavailable",
      message: "share-allowlist-unavailable: allowlist file is corrupt or unsupported"
    };
  }
  return { ok: true, file: parsed };
}

export function readShareAllowlist(options: ExclusionsLocationOptions = {}): ShareAllowlistReadResult {
  return readShareAllowlistUnlocked(resolveShareAllowlistFilePath(options));
}

/** Exact triple match: same `sid`, same host generation, same incarnation. */
export function isShareOptedIn(file: StoredShareAllowlistFile, triple: ShareTriple): boolean {
  return file.entries.some(
    (e) =>
      e.sid === triple.sid &&
      e.hostGeneration === triple.hostGeneration &&
      e.incarnation === triple.incarnation
  );
}

/**
 * Does the store hold the entry's exact triple? `triple` carries the
 * `hostGeneration` name the store uses; the catalogue calls the same value
 * `generation`.
 */
export function isShareEntryOptedIn(file: StoredShareAllowlistFile, triple: ShareTriple): boolean {
  return isShareOptedIn(file, triple);
}

/**
 * The share gate for ONE session, run under the shared remote-control lock.
 *
 * The effect runs inside the critical section (`enqueue`) rather than after it,
 * so a revocation that commits meanwhile cannot be followed by an unchecked
 * PTY mutation. Exclusions stay an additional deny; the allowlist is the
 * authorization the gate reads -- a missing entry refuses.
 */
export function withShareGateDecision(
  input: ExclusionsLocationOptions & {
    readonly sid: string;
    readonly hostGeneration: string;
    readonly incarnation: string;
    readonly aliases?: readonly string[];
    /**
     * The revision the arriving frame names. When present it must equal the
     * entry's current revision: a frame issued for a superseded share is
     * refused here, inside the critical section, before any PTY effect.
     */
    readonly shareRevision?: string;
    readonly liveChat?: true;
    readonly captureTool?: Cli | null;
    readonly captureCurrent?: () => boolean;
    /** Recheck freshness after waiting for the lock and verifying the share. */
    readonly catalogueStale?: () => boolean;
  },
  enqueue: () => void,
  /**
   * The mode resolver, injectable so a test can pin that the gate reads it at
   * all. Production never passes one: `resolveShareMode` is total.
   */
  mode: { readonly resolveMode?: (env: Readonly<Record<string, string | undefined>>) => string } = {}
): ShareGateDecision {
  // The mode is read by the gate, not by whoever configured the process: a
  // build that only implements `opt-in` must refuse rather than serve when it
  // is asked for a mode it does not have.
  const resolveMode = mode.resolveMode ?? resolveShareMode;
  if (resolveMode(input.env ?? process.env) !== SHARE_MODE_OPT_IN) {
    return { allowed: false, reason: "share-mode-not-opt-in" };
  }
  const dir = resolveExclusionsDir(input);
  const filePath = resolveShareAllowlistFilePath(input);
  const lockPath = join(dir, ".exclusions.lock");
  const triple: ShareTriple = {
    sid: input.sid,
    hostGeneration: input.hostGeneration,
    incarnation: input.incarnation
  };
  // A withdrawal is one rename: an unlocked read that no longer finds the
  // sid already decides, without taking the lock (and its disk flushes).
  // Anything else still takes the lock below and re-reads under it.
  const beforeLock = readShareAllowlistUnlocked(filePath);
  if (beforeLock.ok && !beforeLock.file.entries.some(e => e.sid === triple.sid)) {
    return { allowed: false, reason: "excluded" };
  }
  try {
    ensurePrivateDir(dir);
    return withLockSync(lockPath, (): ShareGateDecision => {
      const exclusions = readExclusions(input);
      if (!exclusions.ok) {
        return { allowed: false, reason: "share-allowlist-unavailable" };
      }
      if (isSidExcluded(exclusions.file, input.sid, input.aliases ?? [])) {
        return { allowed: false, reason: "excluded" };
      }
      const current = readShareAllowlistUnlocked(filePath);
      if (!current.ok) {
        return { allowed: false, reason: "share-allowlist-unavailable" };
      }
      const entry = current.file.entries.find(
        (e) =>
          e.sid === triple.sid &&
          e.hostGeneration === triple.hostGeneration &&
          e.incarnation === triple.incarnation
      );
      if (entry === undefined) {
        return { allowed: false, reason: current.file.entries.some(e => e.sid === triple.sid)
          ? "stale-incarnation" : "excluded" };
      }
      if (entry.priorSids && isSidExcluded(exclusions.file, entry.sid, entry.priorSids)) {
        return { allowed: false, reason: "excluded" };
      }
      // A new revision invalidates every channel, lease and frame bound to the
      // previous one: the frame in hand names a share that no longer exists.
      if (input.shareRevision !== undefined && input.shareRevision !== entry.shareRevision) {
        return { allowed: false, reason: "stale-share-revision" };
      }
      if (input.liveChat && (!Object.hasOwn(entry, "liveChatRevision") || entry.liveChatRevision !== input.shareRevision ||
          (entry.captureConsent?.tool ?? "claude") !== (input.captureTool === undefined ? "claude" : input.captureTool))) {
        return { allowed: false, reason: "share-mode-not-opt-in" };
      }
      if (input.catalogueStale?.()) return { allowed: false, reason: "catalogue-stale" };
      if (input.captureCurrent?.() === false) return { allowed: false, reason: "share-mode-not-opt-in" };
      enqueue();
      return { allowed: true };
    }, { ownerMetadata: { protocol: STORES_UNCHANGED } });
  } catch {
    return { allowed: false, reason: "share-allowlist-unavailable" };
  }
}

/**
 * The `sid` and the exact native identity of its current opt-in, read under
 * the shared lock. A `sid` that is not opted in answers `undefined`.
 */
export function readShareOptIn(
  input: ExclusionsLocationOptions & { readonly sid: string }
): StoredShareOptInEntry | undefined {
  const current = readShareAllowlistUnlocked(resolveShareAllowlistFilePath(input));
  if (!current.ok) return undefined;
  return current.file.entries.find((e) => e.sid === input.sid);
}

/**
 * Project the current H2A-RA opt-in entry for a native `sessionId` into the
 * R5 eligibility tuple `(sessionId, hostGeneration, incarnation)`. Fails closed
 * (`null`) if the session is excluded or either store is unavailable.
 *
 * Exclusions and the allowlist are ONE critical section, read under the shared
 * `.exclusions.lock` that every `off` / `on` and `setSessionExcluded` /
 * `clearSessionExcluded` commit already takes, so a concurrent commit can no
 * longer land between the two reads (step-4 review minor 2). A lock timeout or
 * an unreadable store answers `null`: never an unverified tuple.
 */
export function readShareOptInTuple(
  input: ExclusionsLocationOptions & { readonly sessionId: string }
): { readonly sessionId: string; readonly hostGeneration: string; readonly incarnation: string } | null {
  if (typeof input?.sessionId !== "string" || input.sessionId.length === 0 || /^\s|\s$/.test(input.sessionId) || input.sessionId.includes("\0")) {
    return null;
  }
  const { sessionId } = input;
  const sid = nativeCatalogueSid(sessionId);
  const dir = resolveExclusionsDir(input);
  try {
    ensurePrivateDir(dir);
    return withLockSync(join(dir, ".exclusions.lock"), () => {
      const exclusions = readExclusions(input);
      if (!exclusions.ok || isSidExcluded(exclusions.file, sid)) return null;
      const current = readShareAllowlistUnlocked(resolveShareAllowlistFilePath(input));
      if (!current.ok) return null;
      const entry = current.file.entries.find((e) => e.sid === sid);
      if (!entry || isSidExcluded(exclusions.file, sid, entry.priorSids)) return null;
      return Object.freeze({ sessionId, hostGeneration: entry.hostGeneration, incarnation: entry.incarnation });
    }, { ownerMetadata: { protocol: STORES_UNCHANGED } });
  } catch {
    return null;
  }
}

/**
 * Gate for one `term.*` record: an exact triple match is allowed; a `sid`
 * that is listed under another generation or incarnation answers
 * `stale-incarnation`; nothing else is shared.
 */
export function validateAgainstAllowlist(
  file: StoredShareAllowlistFile | null,
  triple: ShareTriple
): ShareGateResult {
  if (file === null) return { allowed: false, reason: "share-allowlist-unavailable" };
  if (isShareOptedIn(file, triple)) return { allowed: true };
  if (file.entries.some((e) => e.sid === triple.sid)) {
    return { allowed: false, reason: "stale-incarnation" };
  }
  return { allowed: false, reason: "excluded" };
}

function preflight(
  target: string,
  options: ShareAllowlistOptions
):
  | { readonly ok: true; readonly sid: string; readonly dir: string; readonly filePath: string; readonly lockPath: string; readonly nowIso: string }
  | { readonly ok: false; readonly reason: "invalid-session"; readonly message: string } {
  if (!validateSessionTarget(target)) {
    return {
      ok: false,
      reason: "invalid-session",
      message: "invalid-session: session target must be a non-empty string"
    };
  }
  const sid = isCanonicalCatalogueSid(target) ? target : null;
  if (sid === null) {
    return {
      ok: false,
      reason: "invalid-session",
      message: "invalid-session: the opt-in target must be a canonical catalogue sid"
    };
  }
  return {
    ok: true,
    sid,
    dir: resolveExclusionsDir(options),
    filePath: resolveShareAllowlistFilePath(options),
    lockPath: join(resolveExclusionsDir(options), ".exclusions.lock"),
    nowIso: new Date((options.now ?? Date.now)()).toISOString()
  };
}

/**
 * Second check under the write lock (SPEC §2.3): an older agent appeared
 * after the caller's own check. `revokeAllShareOptIns` is deliberately not
 * guarded — `down`/`kill` must end with nothing shared.
 */
function agentOutdatedMessage(): string {
  return "agent-outdated: the running Remote agent is an older version and cannot read the share list this command writes; nothing was changed";
}

function unavailable(err: unknown): string {
  return err instanceof LockTimeoutError
    ? "share-allowlist-unavailable: lock timeout on remote-control state"
    : `share-allowlist-unavailable: ${err instanceof Error ? err.message : String(err)}`;
}

/** What one agreement grants, on one exact terminal. */
export interface ShareGrantRequest extends ShareTriple {
  readonly liveChat?: boolean;
  readonly historyConsent?: typeof HISTORY_CONSENT;
  readonly captureConsent?: CaptureConsent;
  readonly claudeProof?: string;
}

function shareEntry(input: ShareGrantRequest, shareRevision: string, optedInAt: string): StoredShareOptInEntry | null {
  const capture = input.captureConsent;
  if (capture !== undefined && (!isCaptureConsent(capture) || input.claudeProof || !input.liveChat ||
      input.historyConsent !== HISTORY_CONSENT)) return null;
  return {
    sid: input.sid,
    hostGeneration: input.hostGeneration,
    incarnation: input.incarnation,
    optedInAt,
    ...(capture && { captureConsent: capture }),
    ...(validProof(input.claudeProof) && { claudeProof: input.claudeProof }),
    // Always fresh: re-opting an unchanged incarnation is a new share.
    shareRevision,
    ...(input.liveChat && input.historyConsent === HISTORY_CONSENT
      ? { historyRevision: shareRevision, historyConsent: HISTORY_CONSENT } : {}),
    ...(input.liveChat === true ? { liveChatRevision: shareRevision } : {})
  };
}

/**
 * Record one opt-in under the shared remote-control lock. An excluded `sid` is
 * refused before any write. Re-opting the same `sid` replaces its previous
 * entry (only one incarnation of a `sid` is ever shared).
 */
export function setShareOptIn(
  input: ShareGrantRequest & ShareAllowlistOptions & {
    readonly force?: boolean;
    readonly expectedStoreStamp?: string;
    readonly reservation?: ReturnType<typeof reserveShareRevision>;
  }
): ShareOptInResult {
  const env = input.env ?? process.env;
  if (isRemoteControlKilledByEnv(env)) {
    return {
      ok: false,
      reason: "killed-by-env",
      message: `killed-by-env: remote control is killed by ${REMOTE_CONTROL_OFF_ENV}`
    };
  }
  if (!isRemoteControlEnabled(env)) {
    return {
      ok: false,
      reason: REMOTE_CONTROL_DISABLED_REASON,
      message: REMOTE_CONTROL_DISABLED_MESSAGE
    };
  }
  const pre = preflight(input.sid, input);
  if (!("filePath" in pre)) return pre;
  try {
    ensurePrivateDir(pre.dir);
    return withLockSync(pre.lockPath, (): ShareOptInResult => {
      if (outdatedAgent(input)) {
        return { ok: false, reason: "agent-outdated", message: agentOutdatedMessage() };
      }
      const exclusions = readExclusions(input);
      if (!exclusions.ok) {
        return { ok: false, reason: "exclusion-state-unavailable", message: exclusions.message };
      }
      if (isSidExcluded(exclusions.file, pre.sid)) {
        return {
          ok: false,
          reason: "excluded",
          message: `excluded: "${pre.sid}" is excluded; lift the exclusion before opting in`
        };
      }
      const current = readShareAllowlistUnlocked(pre.filePath);
      if (!current.ok) return current;
      const replaced = current.file.entries.some((e) => e.sid === pre.sid);
      if (input.expectedStoreStamp !== undefined && shareStoreStamp(input) !== input.expectedStoreStamp) {
        return { ok: false, reason: "invalid-session", message: "Share changed during confirmation. Confirm again." };
      }
      if (input.reservation && !reservedRevisions.delete(input.reservation)) {
        return { ok: false, reason: "invalid-session", message: "Share revision was not reserved." };
      }
      const shareRevision = input.reservation?.revision ?? mintShareRevision();
      const entry = shareEntry(input, shareRevision, pre.nowIso);
      if (!entry || current.file.entries.some(item => item.shareRevision === shareRevision)) {
        return { ok: false, reason: "invalid-session", message: "Invalid conversation grant." };
      }
      const next = shareFile(
        [...current.file.entries.filter((e) => e.sid !== pre.sid), entry].sort((a, b) =>
          a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0
        ), current.file.withdrawnSids?.filter(id => id !== pre.sid)
      );
      // A new revision invalidates earlier sends. Their confirmation does
      // not determine whether this grant was published.
      atomicWriteJson0600(pre.dir, pre.filePath, next);
      return { ok: true, entry, replaced };
    });
  } catch (err) {
    return { ok: false, reason: "share-allowlist-unavailable", message: unavailable(err) };
  }
}

export type ShareManyResult =
  | { readonly ok: true; readonly shared: readonly StoredShareOptInEntry[]; readonly excluded: readonly string[] }
  | { readonly ok: false; readonly reason: "agent-outdated" | "exclusion-state-unavailable" | "invalid-session" |
      "remote-stopped" | "share-allowlist-unavailable" | "share-list-changed"; readonly message: string };

/**
 * Record many opt-ins in one write, or none. The list must still be the one
 * the person read (`expectedStoreStamp`), and `current` must still hold, both
 * under the lock. A session excluded meanwhile is left out and returned.
 */
export function setShareOptIns(input: ShareAllowlistOptions & {
  readonly requests: readonly (ShareGrantRequest & {
    readonly aliases?: readonly string[];
    readonly reservation?: ReturnType<typeof reserveShareRevision>;
  })[];
  readonly expectedStoreStamp: string;
  readonly current: () => boolean;
  /** All or nothing: an exclusion refuses the whole list, and `claim` runs last before the write. What it throws reaches the caller. */
  readonly strict?: { claim(): void; onRenamed(): void };
}): ShareManyResult {
  const dir = resolveExclusionsDir(input);
  const invalid = { ok: false, reason: "invalid-session", message: "invalid-session: a listed session has no valid identity" } as const;
  // One bad or repeated entry would make the whole list unreadable.
  if (new Set(input.requests.map(item => item.sid)).size !== input.requests.length || input.requests.some(item =>
    !isCanonicalCatalogueSid(item.sid) || !isNonEmptyString(item.hostGeneration) || !isNonEmptyString(item.incarnation))) return invalid;
  try {
    ensurePrivateDir(dir);
    return withLockSync(join(dir, ".exclusions.lock"), (): ShareManyResult => {
      if (outdatedAgent(input)) return { ok: false, reason: "agent-outdated", message: agentOutdatedMessage() };
      const exclusions = readExclusions(input);
      if (!exclusions.ok) return exclusions;
      const file = readShareAllowlist(input);
      if (!file.ok) return file;
      if (shareStoreStamp(input) !== input.expectedStoreStamp) {
        return { ok: false, reason: "share-list-changed", message: "The share list changed." };
      }
      if (!input.current()) return { ok: false, reason: "remote-stopped", message: "Remote was stopped or restarted." };
      const before = new Map(file.file.entries.map(entry => [entry.sid, entry]));
      const excluded = input.requests.filter(({ sid, aliases = [] }) =>
        isSidExcluded(exclusions.file, sid, [...aliases, ...before.get(sid)?.priorSids ?? []])).map(item => item.sid);
      if (input.strict && excluded.length > 0) return { ok: false, reason: "share-list-changed", message: "A session was excluded." };
      const optedInAt = new Date((input.now ?? Date.now)()).toISOString();
      const shared: StoredShareOptInEntry[] = [];
      for (const { reservation, ...request } of input.requests) {
        if (excluded.includes(request.sid)) continue;
        if (reservation && !reservedRevisions.delete(reservation)) return invalid;
        const entry = shareEntry(request, reservation?.revision ?? mintShareRevision(), optedInAt);
        if (!entry) return invalid;
        shared.push(entry);
      }
      if (shared.length === 0) return { ok: true, shared, excluded };
      const added = new Set(shared.map(entry => entry.sid));
      input.strict?.claim();
      atomicWriteJson0600(dir, resolveShareAllowlistFilePath(input), shareFile(
        [...file.file.entries.filter(entry => !added.has(entry.sid)), ...shared].sort((a, b) => a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0),
        file.file.withdrawnSids?.filter(sid => !added.has(sid))), input.strict?.onRenamed);
      return { ok: true, shared, excluded };
    });
  } catch (err) {
    if (input.strict) throw err;
    return { ok: false, reason: "share-allowlist-unavailable", message: unavailable(err) };
  }
}

/**
 * Remove the opt-in of one `sid` under the shared lock. Returns the surviving
 * entries so the caller can signal the agent without re-reading the file.
 */
export function clearShareOptIn(target: string, options: ShareAllowlistOptions): ShareOptOutResult {
  const pre = preflight(target, options);
  if (!("filePath" in pre)) return pre;
  let published = false;
  try {
    ensurePrivateDir(pre.dir);
    let confirmed = false;
    const result = withLockSync(pre.lockPath, (): ShareOptOutResult => {
      if (outdatedAgent(options)) {
        return { ok: false, reason: "agent-outdated", message: agentOutdatedMessage() };
      }
      const current = readShareAllowlistUnlocked(pre.filePath);
      if (!current.ok) return current;
      // An off queued on the old ID must close the actual channel if a move won the lock.
      const revoked = current.file.entries.find(e => e.sid === pre.sid) ??
        current.file.entries.find(e => e.priorSids?.includes(pre.sid));
      const remaining = current.file.entries.filter(e => e !== revoked);
      const removed = remaining.length !== current.file.entries.length;
      const withdrawn = new Set(current.file.withdrawnSids);
      withdrawn.add(pre.sid);
      if (revoked) withdrawn.add(revoked.sid);
      confirmed = atomicWriteJson0600(pre.dir, pre.filePath, shareFile(remaining, [...withdrawn]), () => { published = true; });
      return { ok: true, sessionId: revoked?.sid ?? pre.sid, removed, entries: remaining };
    });
    if (!result.ok || confirmed || drainHandoffs(pre.dir)) return result;
    return { ok: false, reason: "deny-unconfirmed", message: WITHDRAWAL_PENDING };
  } catch (err) {
    return withdrawalFailure(err, published);
  }
}

/** The lock of every share and exclusion. Never wait for anything else inside it. */
export function withShareLock<T>(options: ExclusionsLocationOptions, run: () => T): T {
  const dir = resolveExclusionsDir(options);
  ensurePrivateDir(dir);
  return withLockSync(join(dir, ".exclusions.lock"), run);
}

/**
 * Withdraw exactly these grants in one write: same session and same revision, never through a former identity.
 * `published` gets the withdrawn sessions as soon as the file says so. False: a sender has not confirmed yet.
 */
export function clearShareGrants(grants: readonly (readonly [sid: string, shareRevision: string])[], options: ShareAllowlistOptions,
  claim: () => void, published: (sids: readonly string[]) => void): boolean {
  const dir = resolveExclusionsDir(options);
  return withShareLock(options, () => {
    const read = readShareAllowlist(options);
    if (!read.ok || outdatedAgent(options)) throw new Error("share-allowlist-unavailable");
    claim();
    const { entries, withdrawnSids = [] } = read.file;
    const gone = entries.filter(entry => grants.some(([sid, revision]) => entry.sid === sid && entry.shareRevision === revision));
    const sids = gone.map(entry => entry.sid);
    return gone.length === 0 || atomicWriteJson0600(dir, resolveShareAllowlistFilePath(options),
      shareFile(entries.filter(entry => !gone.includes(entry)), [...new Set([...withdrawnSids, ...sids])]), () => published(sids));
  }) || drainHandoffs(dir);
}

// A rename makes the denial visible. Signal the agent even if durability
// could not be confirmed, without reporting a successful withdrawal.
function withdrawalFailure(err: unknown, published: boolean) {
  return published
    ? { ok: false, reason: "deny-unconfirmed", message: `Withdrawal published but unconfirmed. ${unavailable(err)}` } as const
    : { ok: false, reason: "share-allowlist-unavailable", message: unavailable(err) } as const;
}

/** The check could not finish. Unlike a map without the share, this answer refuses nothing. */
export const UNCHECKED_SHARES: ReadonlyMap<string, string> = new Map();

/** Check both IDs, the grant and the two inventory snapshots in the writer's critical section.
 * The stamp includes even an off on a destination with no grant yet. One rename publishes all moves. */
export function bindResumedShares(input: ShareAllowlistOptions & {
  readonly stamp: string;
  readonly current: () => boolean;
  readonly match: (grant: StoredShareOptInEntry) => {
    readonly sid: string; readonly generation: string; readonly incarnation: string;
    readonly proof?: string; readonly aliases: readonly string[];
  } | undefined;
}): ReadonlyMap<string, string> {
  const dir = resolveExclusionsDir(input);
  try {
    return withLockSync(join(dir, ".exclusions.lock"), () => {
      if (outdatedAgent(input)) return UNCHECKED_SHARES;
      const grants = readShareAllowlist(input);
      const exclusions = readExclusions(input);
      if (!grants.ok || !exclusions.ok || shareStoreStamp(input) !== input.stamp || !input.current()) return UNCHECKED_SHARES;
      const confirmed = new Map<string, string>();
      const occupied = new Set([...grants.file.entries.map(e => e.sid), ...grants.file.withdrawnSids ?? []]);
      let changed = false;
      const entries = grants.file.entries.map((grant): StoredShareOptInEntry => {
        const owner = input.match(grant);
        if (!owner || !owner.generation || !owner.incarnation) return grant;
        const { sid, proof } = owner;
        const prior = new Set(grant.priorSids);
        if (sid !== grant.sid) {
          if (occupied.has(sid)) return grant;
          prior.add(grant.sid);
          prior.delete(sid);
        }
        if (isSidExcluded(exclusions.file, sid, [...prior, ...owner.aliases])) return grant;
        const same = grant.sid === sid && grant.hostGeneration === owner.generation && grant.incarnation === owner.incarnation;
        if (proof !== undefined && !validProof(proof)) return grant;
        if (grant.captureConsent && (!same || proof)) return grant;
        if (grant.claudeProof ? grant.claudeProof !== proof : !same) return grant;
        const revision = same ? grant.shareRevision : mintShareRevision();
        confirmed.set(sid, revision);
        if (same && grant.claudeProof === proof) return grant;
        changed = true;
        occupied.add(sid);
        return {
          sid, optedInAt: grant.optedInAt, hostGeneration: owner.generation,
          incarnation: owner.incarnation, shareRevision: revision, claudeProof: proof,
          ...(prior.size > 0 && { priorSids: [...prior] }),
          ...(grant.liveChatRevision === grant.shareRevision && { liveChatRevision: revision }),
          ...(grant.historyRevision === grant.shareRevision && grant.historyConsent === HISTORY_CONSENT &&
            { historyRevision: revision, historyConsent: HISTORY_CONSENT })
        };
      });
      if (changed) {
        if (!drainHandoffs(dir, "check") || !input.current()) return UNCHECKED_SHARES;
        atomicWriteJson0600(dir, resolveShareAllowlistFilePath(input), shareFile(
          entries.sort((a, b) => a.sid.localeCompare(b.sid)), grants.file.withdrawnSids));
      }
      return input.current() ? confirmed : UNCHECKED_SHARES;
    }, { timeoutMs: 0 });
  } catch { return UNCHECKED_SHARES; }
}

/** An interrupted sender must be gone before the next worker inherits the grants. */
export function canResumeShares(options: ShareAllowlistOptions): boolean {
  const dir = resolveExclusionsDir(options);
  try {
    ensurePrivateDir(dir);
    return withLockSync(join(dir, ".exclusions.lock"), () =>
      readShareAllowlist(options).ok && readExclusions(options).ok && drainHandoffs(dir, "check"));
  } catch { return false; }
}

// A detached caller may have already purged the grants. Publication synced
// the bytes before rename and acquiring .exclusions.lock synced the directory
// again. Advance the stamp to invalidate any opt-in still awaiting confirmation.
function restampEmptyAllowlist(path: string): boolean {
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n) return false;
    lutimesSync(path, before.atime, new Date());
    const after = lstatSync(path, { bigint: true });
    return before.dev === after.dev && before.ino === after.ino && after.ctimeNs > before.ctimeNs;
  } catch {
    return false; // Missing file or unsupported timestamps: publish a fresh deny.
  }
}

/** `h2a remote down` / `h2a remote kill` revoke every entry. */
export function revokeAllShareOptIns(
  options: ShareAllowlistOptions, confirmation: "wait" | "immediate" | "start" = "wait"
): ShareRevokeAllResult {
  const dir = resolveExclusionsDir(options);
  const filePath = resolveShareAllowlistFilePath(options);
  const lockPath = join(dir, ".exclusions.lock");
  let published = false;
  try {
    ensurePrivateDir(dir);
    let confirmed = false;
    const result = withLockSync(lockPath, (): ShareRevokeAllResult => {
      const current = readShareAllowlistUnlocked(filePath);
      if (!current.ok) return current;
      // Unlike down, a fresh up can refuse before publishing a withdrawal.
      // Never wait under the lock a pending sender may itself be acquiring.
      if (confirmation === "start" && !drainHandoffs(dir, "check")) {
        return { ok: false, reason: "deny-unconfirmed", message: "A previous sender is still active. Try again shortly." };
      }
      if (confirmation === "immediate" && current.file.entries.length === 0) {
        drainHandoffs(dir, "immediate");
        if (restampEmptyAllowlist(filePath)) {
          confirmed = drainHandoffs(dir, "immediate");
          return { ok: true, revoked: 0, entries: [] };
        }
      }
      confirmed = atomicWriteJson0600(dir, filePath, shareFile([], current.file.withdrawnSids), () => { published = true; });
      return { ok: true, revoked: current.file.entries.length, entries: [] };
    });
    if (!result.ok || confirmed || (confirmation !== "immediate" && drainHandoffs(dir))) return result;
    return { ok: false, reason: "deny-unconfirmed", message: WITHDRAWAL_PENDING };
  } catch (err) {
    return withdrawalFailure(err, published);
  }
}

export type ShareEmptyResult =
  | { readonly ok: true; readonly revoked: number }
  | { readonly ok: false; readonly revoked: number; readonly reason: "share-allowlist-unavailable" | "deny-unconfirmed"; readonly message: string };

/**
 * Empty the share list and count what it held, even if a sender has yet to
 * confirm. Sessions stopped one by one stay so, except in the one form an older
 * agent reads: a literal version 1 with no entries and no other field.
 */
export function emptyShareAllowlist(options: ShareAllowlistOptions, reader: "current" | "older"): ShareEmptyResult {
  const dir = resolveExclusionsDir(options);
  const filePath = resolveShareAllowlistFilePath(options);
  const lockPath = join(dir, ".exclusions.lock");
  let published = false;
  let revoked = 0;
  try {
    ensurePrivateDir(dir);
    let confirmed = false;
    const result = withLockSync(lockPath, (): ShareEmptyResult => {
      const current = readShareAllowlistUnlocked(filePath);
      if (!current.ok) return { ...current, revoked: 0 };
      revoked = current.file.entries.length;
      confirmed = atomicWriteJson0600(dir, filePath, reader === "older" ? { version: 1, entries: [] } : shareFile([], current.file.withdrawnSids), () => { published = true; });
      return { ok: true, revoked };
    });
    if (!result.ok) return result;
    if (confirmed || drainHandoffs(dir)) return result;
    return { ok: false, revoked, reason: "deny-unconfirmed", message: WITHDRAWAL_PENDING };
  } catch (err) {
    const failure = withdrawalFailure(err, published);
    return failure.ok ? { ok: true, revoked } : { ...failure, revoked };
  }
}
