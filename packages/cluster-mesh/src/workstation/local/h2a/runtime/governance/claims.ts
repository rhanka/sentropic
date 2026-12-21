import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { H2ASignature } from "../../types.js";
import { canonicalAddress, localStorePaths } from "../local-files/index.js";
import { safeRealpath } from "../onboarding-core.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const OPERATOR_GRANT_ASSURANCE = "operator-grant" as const;
export const LEGACY_CLAIM_ASSURANCE = "legacy-claim" as const;
export type ConductorGrantAssurance = typeof OPERATOR_GRANT_ASSURANCE;
export type ConductorSeatAssurance = ConductorGrantAssurance | typeof LEGACY_CLAIM_ASSURANCE;
export const LEGACY_CLAIM_CUTOFF_FILE = "conductor-legacy-cutoff.json";
export const LEGACY_CUTOFF_WORKSPACE_ID = "legacy-cutoff";
export const DEFAULT_GRANT_TTL_MS = 4 * 60 * 60 * 1000;
export const MAX_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_GRANT_REASON_LENGTH = 500;

export interface LegacyClaimCutoff {
  readonly version: 1;
  readonly lineCount: number;
  readonly byteLength: number;
  readonly revision: string;
  readonly capturedAt: string;
  readonly digest: string;
}

export interface ConductorGrantorRef {
  readonly instance: string;
  readonly keyId: string;
}

export interface ConductorGranteeRef {
  readonly instance: string;
  readonly agentUuid?: string;
  readonly keyId: string;
  readonly sessionId: string;
  readonly attachmentId?: string;
}

// PORT-EDGE: inject (P8)
type Proof = import("@sentropic/h2a-runtime/provider-evidence").ProviderEvidence & { attemptId: string };
export type ProviderProof = (session: import("../../session.js").H2ASession) => Proof | undefined;
export interface ConductorClaimEvent {
  readonly version?: number;
  readonly revision?: string;
  readonly providerEvidence?: Proof;
  readonly decisionId?: string; readonly sessionId?: string;
  readonly receiver?: string; readonly switchId?: string;
  readonly type: "claim" | "release" | "grant" | "revoke" | "cutoff";
  readonly workspaceId: string;
  readonly instance?: string;
  /** ISO 8601 timestamp of the event. */
  readonly at: string;
  readonly gitCommonDir?: string;
  /** Operator grant/revoke fields (present only on type "grant" | "revoke"). */
  readonly expiresAt?: string;
  readonly reason?: string;
  readonly grantId?: string;
  readonly grantor?: ConductorGrantorRef;
  readonly grantee?: ConductorGranteeRef;
  readonly assurance?: ConductorGrantAssurance;
  readonly signature?: H2ASignature;
  /** Legacy cutoff marker fields (present only on type "cutoff"). */
  readonly lineCount?: number;
  readonly byteLength?: number;
  readonly cutoffRevision?: string;
  readonly digest?: string;
}
export type ClaimFilterOptions = { readonly gitCommonDir?: string; readonly legacyClaimants?: ReadonlySet<string>; readonly cutoffLineCount?: number };
export const normalizeGitCommonDir = (dir: unknown): string | undefined => typeof dir === "string" && isAbsolute(dir) ? (safeRealpath(dir) ?? resolve(dir)) : undefined;

/**
 * switchId prefix marking an operator dead-claim reconcile release
 * (reconcileDeadConductorClaim). Such a row carries receiver/switchId because
 * claimJournal requires them on v1 releases, but it is NOT a handover transfer
 * reservation: attended transfer ids are strict UUIDs (agent-switch validates
 * them), so no real transfer can collide with this prefix and the vacancy a
 * reconcile release proves dead stays claimable by a verified session.
 */
export const RECONCILE_SWITCH_PREFIX = "reconcile-";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function governanceDir(root: string): string {
  return join(localStorePaths(root).root, "governance");
}

function claimsFile(root: string): string {
  return join(governanceDir(root), "conductor-claims.jsonl");
}

export function legacyCutoffFile(root: string): string {
  return join(governanceDir(root), LEGACY_CLAIM_CUTOFF_FILE);
}

const HEX64_RE = /^[a-f0-9]{64}$/;
const textField = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.trim() === v;

/**
 * Open and read a regular single-link file with O_NOFOLLOW + fstatSync to avoid
 * lstat/readFile TOCTOU races. Returns undefined on ENOENT, throws
 * `claim-journal-reconciliation-required` for symlinks, hardlinks, or non-files.
 */
export function readRegularFileNoFollow(file: string): Buffer | undefined {
  const invalid = (): never => { throw new Error("claim-journal-reconciliation-required"); };
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    invalid();
  }
  try {
    const st = fstatSync(fd!);
    if (!st.isFile() || st.nlink !== 1) invalid();
    return readFileSync(fd!);
  } finally {
    closeSync(fd!);
  }
}

/**
 * Strictly validate a `claim` or `release` journal row (shared by claimJournal
 * and captureLegacyClaimCutoff). Returns any newly consumed `decisionId`.
 */
export function validateClaimReleaseRow(
  row: Record<string, unknown>,
  expectedRevision: string,
  ids: ReadonlySet<string>,
  opts: { readonly allowUnversionedAfterV1?: boolean; readonly disallowUnversioned?: boolean } = {}
): string | undefined {
  const invalid = (): never => { throw new Error("claim-journal-reconciliation-required"); };
  const { type, workspaceId, instance, at, gitCommonDir, sessionId, decisionId, switchId, receiver } = row;
  if ((type !== "claim" && type !== "release") || !textField(workspaceId) || !textField(instance) ||
      !textField(at) || new Date(at).toISOString() !== at || (gitCommonDir !== undefined && !normalizeGitCommonDir(gitCommonDir))) {
    invalid();
  }
  const keys = ["type", "workspaceId", "instance", "at", "gitCommonDir"];
  let newId: string | undefined;
  if (row.version !== undefined) {
    if (row.version !== 1 || row.revision !== expectedRevision || !textField(decisionId) || ids.has(decisionId) ||
        !textField(sessionId) || !gitCommonDir ||
        (type === "release" ? !textField(receiver) || !textField(switchId) : receiver !== undefined || (switchId !== undefined && !textField(switchId)))) {
      invalid();
    }
    keys.push("version", "revision", "decisionId", "sessionId", "receiver", "switchId");
    const proof = row.providerEvidence as Record<string, any> | undefined;
    if (proof !== undefined) {
      const p = proof?.agentProcessIdentity;
      if (![proof?.attachmentId, proof?.attemptId, proof?.launchId, p?.machineId, p?.bootId, p?.pidNamespace, p?.nsNet].every(textField) ||
          !Number.isSafeInteger(p.pid) || p.pid <= 0 || !Number.isSafeInteger(p.startTime) || p.startTime <= 0 ||
          proof.sessionClass !== "human" || proof.origin?.length !== 0 || !(instance as string).startsWith(proof.host + ":")) {
        invalid();
      }
      keys.push("providerEvidence");
    }
    newId = decisionId as string;
  } else if (opts.disallowUnversioned || (!opts.allowUnversionedAfterV1 && ids.size > 0)) {
    invalid();
  }
  if (Object.keys(row).some(k => !keys.includes(k))) invalid();
  return newId;
}

export function computeLegacyCutoffDigest(fields: Omit<LegacyClaimCutoff, "digest">): string {
  return createHash("sha256")
    .update(JSON.stringify({
      version: fields.version,
      lineCount: fields.lineCount,
      byteLength: fields.byteLength,
      revision: fields.revision,
      capturedAt: fields.capturedAt
    }))
    .digest("hex");
}

/**
 * Read and verify the write-once tamper-evident legacy cutoff record, if present.
 * Throws `claim-journal-reconciliation-required` if symlinked, hardlinked, malformed,
 * or if the integrity digest does not match.
 */
export function readLegacyClaimCutoff(root: string): LegacyClaimCutoff | undefined {
  const invalid = (): never => { throw new Error("claim-journal-reconciliation-required"); };
  if (lstatSync(governanceDir(root), { throwIfNoEntry: false })?.isSymbolicLink()) invalid();
  const bytes = readRegularFileNoFollow(legacyCutoffFile(root));
  if (!bytes) return undefined;
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!raw.endsWith("\n")) invalid();
  const line = raw.slice(0, -1);
  const row = JSON.parse(line);
  const allowed = ["version", "lineCount", "byteLength", "revision", "capturedAt", "digest"];
  if (typeof row !== "object" || row === null || Array.isArray(row) ||
      JSON.stringify(row) !== line ||
      Object.keys(row).length !== allowed.length ||
      !allowed.every(k => Object.hasOwn(row, k)) ||
      row.version !== 1 ||
      !Number.isSafeInteger(row.lineCount) || row.lineCount < 0 ||
      !Number.isSafeInteger(row.byteLength) || row.byteLength < 0 ||
      typeof row.revision !== "string" || !HEX64_RE.test(row.revision) ||
      typeof row.capturedAt !== "string" || new Date(row.capturedAt).toISOString() !== row.capturedAt ||
      typeof row.digest !== "string" || !HEX64_RE.test(row.digest)) invalid();
  const expected = computeLegacyCutoffDigest({
    version: 1,
    lineCount: row.lineCount,
    byteLength: row.byteLength,
    revision: row.revision,
    capturedAt: row.capturedAt
  });
  if (row.digest !== expected) invalid();
  return row as LegacyClaimCutoff;
}

/** True iff the event at `index` is a pre-cutoff claim without providerEvidence. */
export function isQualifiedLegacyClaim(
  event: ConductorClaimEvent,
  index: number,
  cutoff: LegacyClaimCutoff | undefined
): boolean {
  return Boolean(
    cutoff &&
    index >= 0 &&
    index < cutoff.lineCount &&
    event.type === "claim" &&
    event.providerEvidence === undefined
  );
}

/**
 * True iff the row at `index` predates the legacy cutoff. Such rows were
 * written before clone scoping existed (rc.8 and earlier): a row WITHOUT an
 * explicit gitCommonDir is treated as scope-WILDCARD — never as a clone proof,
 * and never as a reason to refuse the resolution. A pre-cutoff row WITH an
 * explicit gitCommonDir keeps strict clone isolation (the dir is authoritative,
 * matching v0.98.13-rc.8 itself). Post-cutoff rows keep strict gitCommonDir
 * scoping. Without a cutoff no row is legacy.
 */
export function isPreCutoffRow(index: number, cutoffLineCount: number | undefined): boolean {
  return cutoffLineCount !== undefined && index >= 0 && index < cutoffLineCount;
}

/**
 * Compare a row's gitCommonDir against the election scope. Pre-cutoff rows
 * WITHOUT an explicit gitCommonDir are scope-wildcard (they predate clone
 * scoping); pre-cutoff rows WITH an explicit gitCommonDir keep strict clone
 * isolation — the dir is authoritative, exactly as v0.98.13-rc.8 itself
 * checked. Post-cutoff rows must match exactly, and a post-cutoff row without
 * a gitCommonDir can never prove the clone.
 */
export function rowMatchesGitCommonDir(
  event: ConductorClaimEvent,
  index: number,
  common: string | undefined,
  cutoffLineCount: number | undefined
): boolean {
  if (common === undefined) return true;
  const evDir = normalizeGitCommonDir(event.gitCommonDir);
  if (isPreCutoffRow(index, cutoffLineCount)) return evDir === undefined || evDir === common;
  return evDir === common;
}

// ---------------------------------------------------------------------------
// Store operations
// ---------------------------------------------------------------------------

export function appendConductorClaim(
  root: string,
  event: ConductorClaimEvent
): void {
  throw new Error("conductor-unverified-writer");
}

export function listConductorClaims(root: string): ConductorClaimEvent[] {
  return claimJournal(root).events;
}

export function claimJournal(root: string) {
  const file = claimsFile(root);
  const hash = createHash("sha256"), events: ConductorClaimEvent[] = [];
  const invalid = (): never => { throw new Error("claim-journal-reconciliation-required"); };
  if (lstatSync(governanceDir(root), { throwIfNoEntry: false })?.isSymbolicLink()) invalid();
  const rawBytes = readRegularFileNoFollow(file) ?? Buffer.alloc(0);
  const cutoff = readLegacyClaimCutoff(root);
  const lines = rawBytes.byteLength > 0 ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes).split("\n") : [""];
  if (lines.pop() !== "") invalid();
  if (cutoff) {
    if (cutoff.byteLength > rawBytes.byteLength || cutoff.lineCount > lines.length) invalid();
    const prefixLen = Buffer.byteLength(lines.slice(0, cutoff.lineCount).map(l => l + "\n").join(""), "utf8");
    if (prefixLen !== cutoff.byteLength) invalid();
    if (createHash("sha256").update(rawBytes.subarray(0, cutoff.byteLength)).digest("hex") !== cutoff.revision) invalid();
    // Anchor check: the cutoff marker row MUST exist right at cutoff.lineCount.
    if (lines.length <= cutoff.lineCount) invalid();
  }
  const ids = new Set<string>();
  const text = textField;
  const hex64 = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  const validObjKeys = (v: unknown, allowed: readonly string[], required: readonly string[]): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) &&
    required.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => allowed.includes(k));
  const validGrantor = (g: unknown): g is ConductorGrantorRef =>
    validObjKeys(g, ["instance", "keyId"], ["instance", "keyId"]) && text(g.instance) && hex64(g.keyId);
  const validGrantee = (g: unknown): g is ConductorGranteeRef =>
    validObjKeys(g, ["instance", "agentUuid", "keyId", "sessionId", "attachmentId"], ["instance", "keyId", "sessionId"]) &&
    text(g.instance) && hex64(g.keyId) && text(g.sessionId) &&
    (g.agentUuid === undefined || text(g.agentUuid)) &&
    (g.attachmentId === undefined || text(g.attachmentId));
  const validSig = (s: unknown, by: string): boolean =>
    validObjKeys(s, ["by", "alg", "value"], ["by", "alg", "value"]) &&
    s.by === by && s.alg === "ed25519" && text(s.value);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const row = JSON.parse(line), { type, workspaceId, at, gitCommonDir, decisionId } = row;
    if (JSON.stringify(row) !== line || !["claim", "release", "grant", "revoke", "cutoff"].includes(type) || !text(workspaceId) ||
        !text(at) || new Date(at).toISOString() !== at || (gitCommonDir !== undefined && !normalizeGitCommonDir(gitCommonDir))) invalid();
    if (cutoff && idx === cutoff.lineCount && type !== "cutoff") invalid();
    if (type === "cutoff") {
      if (!cutoff || idx !== cutoff.lineCount ||
          row.version !== 1 || row.revision !== hash.copy().digest("hex") || row.revision !== cutoff.revision ||
          !text(decisionId) || ids.has(decisionId) ||
          row.workspaceId !== LEGACY_CUTOFF_WORKSPACE_ID ||
          row.at !== cutoff.capturedAt ||
          row.lineCount !== cutoff.lineCount ||
          row.byteLength !== cutoff.byteLength ||
          row.cutoffRevision !== cutoff.revision ||
          row.digest !== cutoff.digest) invalid();
      const allowed = ["version", "revision", "decisionId", "type", "workspaceId", "at", "lineCount", "byteLength", "cutoffRevision", "digest"];
      if (Object.keys(row).length !== allowed.length || Object.keys(row).some(k => !allowed.includes(k))) invalid();
      ids.add(decisionId);
      hash.update(line + "\n");
      events.push(row);
      continue;
    }
    if (type === "grant" || type === "revoke") {
      if (row.version !== 1 || row.revision !== hash.copy().digest("hex") || !text(decisionId) || ids.has(decisionId) ||
          !gitCommonDir || !text(row.reason) || row.reason.length > MAX_GRANT_REASON_LENGTH || !validGrantor(row.grantor) ||
          !validSig(row.signature, row.grantor.instance)) invalid();
      const allowed = type === "grant"
        ? ["version", "revision", "decisionId", "type", "workspaceId", "gitCommonDir", "at", "expiresAt", "reason", "grantor", "grantee", "assurance", "signature"]
        : ["version", "revision", "decisionId", "type", "workspaceId", "gitCommonDir", "grantId", "at", "reason", "grantor", "signature"];
      if (type === "grant") {
        if (!text(row.expiresAt) || new Date(row.expiresAt).toISOString() !== row.expiresAt ||
            Date.parse(row.expiresAt) <= Date.parse(at) || Date.parse(row.expiresAt) - Date.parse(at) > MAX_GRANT_TTL_MS ||
            row.assurance !== OPERATOR_GRANT_ASSURANCE || !validGrantee(row.grantee) ||
            canonicalAddress(row.grantor.instance) === canonicalAddress(row.grantee.instance) ||
            row.grantor.keyId === row.grantee.keyId) invalid();
      } else if (!text(row.grantId)) invalid();
      if (Object.keys(row).some(k => !allowed.includes(k))) invalid();
      ids.add(decisionId);
      hash.update(line + "\n");
      events.push(row);
      continue;
    }
    const newId = validateClaimReleaseRow(row, hash.copy().digest("hex"), ids, {
      allowUnversionedAfterV1: Boolean(cutoff && idx < cutoff.lineCount),
      disallowUnversioned: Boolean(cutoff && idx >= cutoff.lineCount)
    });
    if (newId) ids.add(newId);
    hash.update(line + "\n");
    events.push(row);
  }
  return { file, events, revision: hash.digest("hex"), cutoff };
}

/**
 * Fold the claim/release log to find active claimants for a workspace and its
 * legacy ids together. A release under any id cancels an older claim.
 *
 * A claimant is active when its latest event by `at` is a `claim`.
 *
 * Returns active claimants sorted by their claim `at` ASCENDING (earliest
 * claimant first — the tiebreaker for the conductor election).
 */
export function activeConductorClaims(root: string, workspaceId: string, legacyIds: readonly string[] = [], opts?: ClaimFilterOptions): Array<{ instance: string; at: string }> {
  return foldActiveClaims(listConductorClaims(root), workspaceId, legacyIds, opts);
}

/**
 * The same fold over an ALREADY READ log. Split out so a caller that owns the
 * store (the bridge) re-asserts against exactly the bytes it just read, without
 * a second read that a concurrent append could make disagree.
 */
export function foldActiveClaims(events: readonly ConductorClaimEvent[], workspaceId: string, legacyIds: readonly string[] = [], opts?: ClaimFilterOptions): Array<{ instance: string; at: string }> {
  // Compare workspace ids CANONICALLY so a claim stored raw still matches a
  // canonicalized lookup (conductorFor passes canonicalAddress(workspaceId)).
  const workspaceIds = new Set([workspaceId, ...legacyIds].map(canonicalAddress));
  const normCommon = normalizeGitCommonDir(opts?.gitCommonDir);
  if (opts?.gitCommonDir !== undefined && normCommon === undefined) return [];

  const latest = new Map<string, ConductorClaimEvent>();
  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx]!;
    if (ev.type !== "claim" && ev.type !== "release") continue;
    if (!workspaceIds.has(canonicalAddress(ev.workspaceId))) continue;
    const instance = canonicalAddress(ev.instance!);
    if (normCommon !== undefined) {
      // Rows written before the legacy cutoff predate clone scoping: a row
      // WITHOUT an explicit gitCommonDir is scope-wildcard (fleet rc.8->rc.14
      // restart incident). A pre-cutoff row WITH an explicit gitCommonDir keeps
      // strict clone isolation — the dir is authoritative, matching rc.8 itself.
      // Post-cutoff rows keep strict scoping: a dir-less row cannot prove the
      // clone and a mismatched row belongs to another clone.
      const evDir = normalizeGitCommonDir(ev.gitCommonDir);
      if (!isPreCutoffRow(idx, opts?.cutoffLineCount)) {
        if (!evDir) throw new Error("claim-clone-unknown");
        if (evDir !== normCommon) continue;
      } else if (evDir !== undefined && evDir !== normCommon) {
        continue;
      }
    }
    const prev = latest.get(instance);
    if (prev && (ev.at === prev.at || (ev.decisionId && ev.at < prev.at))) throw new Error("claim-order-ambiguous");
    if (!prev || ev.at >= prev.at) {
      latest.set(instance, ev);
    }
  }

  // Retain only instances whose latest event is a `claim`.
  const active: Array<{ instance: string; at: string }> = [];
  for (const { instance, type, at } of latest.values()) {
    if (type === "claim") {
      active.push({ instance: instance!, at });
    }
  }

  // Sort ascending by `at` so the earliest claimant is first.
  active.sort((a, b) => a.at.localeCompare(b.at));
  return active;
}

// ---------------------------------------------------------------------------
// Re-assertion (a claim is a standing claim only while its holder can be seen)
// ---------------------------------------------------------------------------

export const CLAIM_CONFLICT_CODE = "conductor_claim_held";

export interface ClaimReassertResult {
  readonly reasserted: boolean;
  /** Present when another LIVE session holds this workspace: never stolen. */
  readonly conflict?: { readonly code: typeof CLAIM_CONFLICT_CODE; readonly instance: string };
}

/**
 * Re-assert a claim this instance still holds, under two rules:
 *
 *  - a claim the log does not hold for this instance and workspace is not
 *    invented here (the caller decided to claim; this only repairs visibility);
 *  - a claim another LIVE session holds is never stolen: the caller gets a
 *    typed conflict and the log is left untouched.
 *
 * A claim is a STANDING claim: it survives the sweep of its holder's presence
 * row. The election folds claims over LIVE candidates only, so a swept holder
 * loses the role until it is visible again — no rival ever held it in between.
 * Re-appending the claim in that case would change nothing, so the repair
 * reports the standing claim instead of writing a duplicate event.
 *
 * `isLive` decides visibility (canonical instance → whether a live presence
 * exists in that workspace). The caller supplies it so the sweep detection and
 * the liveness rule stay in one place.
 */
export function reassertHeldConductorClaim(input: {
  readonly root: string;
  readonly workspaceId: string;
  readonly instance: string;
  readonly now?: () => string;
  readonly isLive: (canonicalInstance: string) => boolean;
  readonly append?: (event: ConductorClaimEvent) => void;
  /** Read the log from the caller's store instead of `root` (bridge-side). */
  readonly read?: () => readonly ConductorClaimEvent[];
}): ClaimReassertResult {
  const instance = canonicalAddress(input.instance);
  const events = input.read?.() ?? listConductorClaims(input.root);
  // A release is the only thing that takes a claim away: the fold keeps each
  // instance's LATEST event, so still holding one is "my latest event is a
  // claim", live or not.
  const latest = latestClaimEvent(events, input.workspaceId, instance);
  if (latest === undefined || latest.type !== "claim") return { reasserted: false };
  // The fold keeps only each instance's LATEST event, so it says who still holds
  // a claim — not who else a live session holds one for. Another live session
  // that claimed earlier and was folded out by our own claim still owns the
  // workspace until it releases, so the conflict is read from every claim that
  // ever landed, not from the survivor.
  const latestDir = normalizeGitCommonDir(latest.gitCommonDir);
  const claimants = new Set(events.filter((e) => e.type === "claim" && e.instance !== undefined && canonicalAddress(e.workspaceId) === canonicalAddress(input.workspaceId) && (latestDir === undefined || (normalizeGitCommonDir(e.gitCommonDir) ?? latestDir) === latestDir)).map((e) => canonicalAddress(e.instance!)));
  const other = [...claimants].find((claimant) => claimant !== instance && input.isLive(claimant));
  if (other !== undefined) {
    return { reasserted: false, conflict: { code: CLAIM_CONFLICT_CODE, instance: other } };
  }
  return { reasserted: input.isLive(instance) };
}

/** This instance's LATEST event for the workspace, if any. */
function latestClaimEvent(
  events: readonly ConductorClaimEvent[],
  workspaceId: string,
  instance: string
): ConductorClaimEvent | undefined {
  const targetWorkspace = canonicalAddress(workspaceId);
  const target = canonicalAddress(instance);
  let latest: ConductorClaimEvent | undefined;
  for (const event of events) {
    if (event.type !== "claim" && event.type !== "release") continue;
    if (canonicalAddress(event.workspaceId) !== targetWorkspace) continue;
    if (canonicalAddress(event.instance!) !== target) continue;
    if (latest === undefined || event.at >= latest.at) latest = event;
  }
  return latest;
}
