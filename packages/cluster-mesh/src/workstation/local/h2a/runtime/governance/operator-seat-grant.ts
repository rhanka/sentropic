import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { H2ASession } from "../../session.js";
import { signCanonical, verifyCanonical } from "../../signature.js";
import { observeProcess } from "../handover/admission.js";
import { GOVERNANCE_MUTATION_LOCK_WAIT_MS, withWriterMutation } from "../handover/mutation.js";
import { appendDurable, syncDirectory, writeComplete } from "../identity/durable.js";
import { appendOperatorAudit, operatorKeyId, ownerOperatorKeyId, privateOperatorFile } from "../identity/operator-grant.js";
import { liveProcessLaunch, sealedLaunch, type ProcessLaunch } from "../identity/session-seal.js";
import { withLockSync } from "../local-files/locks.js";
import { canonicalAddress } from "../local-files/paths.js";
import { hasLivePresenceOwner, listPresence, withGovernanceLock } from "../local-files/presence.js";
import { createLocalStore, type LocalStore } from "../local-files/store.js";
import { readTrustMachineId, resolveLocalRepoBinding, safeRealpath } from "../onboarding-core.js";
import { CHILD_MARKERS } from "../trust/role-proof.js";
import type { H2ASendSigner } from "../send.js";
import { hasControlRole } from "./vibe-delegation.js";
import {
  claimJournal,
  computeLegacyCutoffDigest,
  DEFAULT_GRANT_TTL_MS,
  foldActiveClaims,
  isQualifiedLegacyClaim,
  LEGACY_CUTOFF_WORKSPACE_ID,
  legacyCutoffFile,
  MAX_GRANT_REASON_LENGTH,
  MAX_GRANT_TTL_MS,
  normalizeGitCommonDir,
  OPERATOR_GRANT_ASSURANCE,
  readLegacyClaimCutoff,
  readRegularFileNoFollow,
  rowMatchesGitCommonDir,
  validateClaimReleaseRow,
  type ConductorClaimEvent,
  type ConductorGranteeRef,
  type ConductorGrantorRef,
  type LegacyClaimCutoff
} from "./claims.js";

export interface GrantConductorSeatInput {
  readonly root: string;
  readonly grantor: H2ASendSigner | undefined;
  readonly instance: string;
  readonly workspaceId?: string;
  readonly workspacePath?: string;
  readonly reason?: string;
  readonly ttlMs?: number;
  readonly expiresAt?: string;
  readonly sessionId?: string;
  readonly keyId?: string;
  readonly attachmentId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
}

export interface RevokeConductorSeatInput {
  readonly root: string;
  readonly grantor: H2ASendSigner | undefined;
  readonly grantId: string;
  readonly workspaceId?: string;
  readonly workspacePath?: string;
  readonly reason?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
}

export interface GrantResolutionOutcome {
  readonly grant?: ConductorClaimEvent & {
    readonly decisionId: string;
    readonly expiresAt: string;
    readonly grantor: ConductorGrantorRef;
    readonly grantee: ConductorGranteeRef;
  };
  readonly holder?: H2ASession;
  readonly error?: string;
  readonly bindingMismatch?: boolean;
  readonly reconnectGrant?: ConductorClaimEvent;
}

function unsignedBody(row: ConductorClaimEvent): Record<string, unknown> {
  const copy = { ...row } as Record<string, unknown>;
  delete copy.signature;
  return copy;
}

function activeKeyMatches(store: LocalStore, instance: string, keyId: string): string | undefined {
  for (const pem of store.listInstanceKeys(instance)) {
    try {
      if (operatorKeyId(pem) === keyId) return pem;
    } catch {
      // Ignore non-Ed25519 legacy keys when matching Ed25519 grant keyIds.
    }
  }
  return undefined;
}

export function verifyGrantRow(row: ConductorClaimEvent, store: LocalStore): boolean {
  if (!row.grantor || !row.grantee || !row.signature) return false;
  if (row.grantor.instance.includes("~")) return false;
  if (canonicalAddress(row.grantor.instance) === canonicalAddress(row.grantee.instance)) return false;
  if (row.grantor.keyId === row.grantee.keyId) return false;
  const pem = activeKeyMatches(store, row.grantor.instance, row.grantor.keyId);
  if (!pem) return false;
  return verifyCanonical(unsignedBody(row), row.signature, pem);
}

export function verifyRevokeRow(row: ConductorClaimEvent, grant: ConductorClaimEvent, store: LocalStore): boolean {
  if (!row.grantor || !grant.grantee || !row.signature) return false;
  if (row.grantor.instance.includes("~")) return false;
  if (canonicalAddress(row.grantor.instance) === canonicalAddress(grant.grantee.instance)) return false;
  if (row.grantor.keyId === grant.grantee.keyId) return false;
  const pem = activeKeyMatches(store, row.grantor.instance, row.grantor.keyId);
  if (!pem) return false;
  return verifyCanonical(unsignedBody(row), row.signature, pem);
}

export const OPERATOR_GRANTOR_PIN_FILE = "operator-grantor.pub.pem";
export const OPERATOR_GRANT_AUDIT_FILE = "operator-seat-grant-audit.jsonl";
export type OperatorGrantorAuthority = "control-role" | "pinned-key";

export function matchedGrantorMarkers(env: Readonly<Record<string, string | undefined>>): string[] {
  const markers: string[] = [];
  if (env.H2A_SESSION_CLASS === "background") markers.push("H2A_SESSION_CLASS=background");
  for (const key of CHILD_MARKERS) {
    if (env[key]?.trim()) markers.push(key);
  }
  return markers;
}

export function grantorSessionClass(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env.H2A_SESSION_CLASS?.trim();
  return raw ? raw : "unknown";
}

function grantorAuthority(store: LocalStore, root: string, instance: string, keyId: string): OperatorGrantorAuthority | undefined {
  if (hasControlRole(store, instance)) return "control-role";
  const pinnedPem = privateOperatorFile(join(root, "governance", OPERATOR_GRANTOR_PIN_FILE));
  if (pinnedPem && operatorKeyId(pinnedPem) === keyId) return "pinned-key";
  return undefined;
}

function assertOperatorGrantor(
  signer: H2ASendSigner | undefined,
  env: Readonly<Record<string, string | undefined>>,
  root: string
): {
  readonly grantor: H2ASendSigner;
  readonly grantorKeyId: string;
  readonly canonical: string;
  readonly store: LocalStore;
  readonly authorizedBy: OperatorGrantorAuthority;
  readonly sessionClass: string;
  readonly markers: string[];
} {
  const markers = matchedGrantorMarkers(env);
  const sessionClass = grantorSessionClass(env);
  if (!signer?.instance || !signer.privateKeyPem) throw new Error("operator-grant-signer-required");
  if (signer.instance.includes("~")) {
    throw new Error("trust-caller-subagent-forbidden: subagent grantor address is forbidden (~)");
  }
  const canonical = safeRealpath(root);
  if (!canonical) throw new Error("claim-journal-unavailable");
  const grantorKeyId = ownerOperatorKeyId(signer.privateKeyPem);
  const store = createLocalStore({ root: canonical, initialize: false, disableConsentHistoryMaintenance: true });
  if (!activeKeyMatches(store, signer.instance, grantorKeyId)) {
    throw new Error(markers.length > 0
      ? `trust-caller-subagent-forbidden: grantor is unregistered (${markers.join(", ")})`
      : "operator-grant-grantor-unregistered");
  }
  const authorizedBy = grantorAuthority(store, canonical, signer.instance, grantorKeyId);
  if (!authorizedBy) {
    const suffix = markers.length > 0 ? ` (${markers.join(", ")})` : "";
    throw new Error(`trust-caller-subagent-forbidden: grantor lacks CONTROL role or pinned grantor key${suffix}`);
  }
  return { grantor: signer, grantorKeyId, canonical, store, authorizedBy, sessionClass, markers };
}

/** Fail-closed grantor authority check, reusable before launch / before any journal append. */
export function assertOperatorGrantorAuthority(
  signer: H2ASendSigner | undefined,
  env: Readonly<Record<string, string | undefined>>,
  root: string
): { readonly grantor: H2ASendSigner; readonly grantorKeyId: string; readonly authorizedBy: OperatorGrantorAuthority } {
  const checked = assertOperatorGrantor(signer, env, root);
  return { grantor: checked.grantor, grantorKeyId: checked.grantorKeyId, authorizedBy: checked.authorizedBy };
}

function validateReason(reason: unknown): string {
  if (typeof reason !== "string") throw new Error("operator-grant-reason-required");
  const trimmed = reason.trim();
  if (!trimmed || trimmed.length > MAX_GRANT_REASON_LENGTH) throw new Error("operator-grant-reason-invalid");
  return trimmed;
}

function resolveExpiresAt(nowMs: number, ttlMs: unknown, expiresAt: unknown): string {
  if (ttlMs !== undefined && expiresAt !== undefined) throw new Error("operator-grant-ttl-ambiguous");
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== "string" || !expiresAt.trim()) throw new Error("operator-grant-expiry-invalid");
    let parsed: number;
    try { parsed = Date.parse(expiresAt); } catch { throw new Error("operator-grant-expiry-invalid"); }
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== expiresAt) throw new Error("operator-grant-expiry-invalid");
    const delta = parsed - nowMs;
    if (delta <= 0 || delta > MAX_GRANT_TTL_MS) throw new Error("operator-grant-ttl-out-of-range");
    return expiresAt;
  }
  if (ttlMs !== undefined) {
    if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_GRANT_TTL_MS) {
      throw new Error("operator-grant-ttl-out-of-range");
    }
    return new Date(nowMs + ttlMs).toISOString();
  }
  return new Date(nowMs + DEFAULT_GRANT_TTL_MS).toISOString();
}

function liveOwnerOk(session: H2ASession, epoch: { bootId?: string | null; bootTimeMs?: number | null }): boolean {
  if (session.pid === undefined) return true;
  const seen = observeProcess(session.pid).startTime;
  return hasLivePresenceOwner(session, epoch) && (seen === undefined || session.startTime === undefined || seen === session.startTime);
}

/**
 * Record the write-once tamper-evident cutoff for pre-upgrade unverified claims.
 * Safe to call on every central boot: if a valid cutoff already exists it is
 * validated against the journal prefix and marker row and returned untouched.
 * Anchors a `type: "cutoff"` marker row in `conductor-claims.jsonl` BEFORE
 * writing `conductor-legacy-cutoff.json`, so deleting the cutoff file alone
 * (even before any grant/revoke exists, or across a rollback-and-forward)
 * fails closed with `claim-journal-reconciliation-required`.
 */
export function captureLegacyClaimCutoff(root: string, now: () => number = Date.now): LegacyClaimCutoff {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const canonical = safeRealpath(root);
  if (!canonical) throw new Error("claim-journal-unavailable");
  // First capture writes the cutoff file in place. Even complete bytes may
  // still be awaiting fsync, so validate an existing cutoff under this lock too.
  return withGovernanceLock(canonical, () => {
    const existing = readLegacyClaimCutoff(canonical);
    if (existing) {
      claimJournal(canonical);
      return existing;
    }
    const cutoffPath = legacyCutoffFile(canonical);
    const govDir = dirname(cutoffPath);
    if (lstatSync(govDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("claim-journal-reconciliation-required");
    }
    const claimsPath = join(govDir, "conductor-claims.jsonl");
    const rawBytes = readRegularFileNoFollow(claimsPath) ?? Buffer.alloc(0);
    const lines = rawBytes.byteLength > 0 ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes).split("\n") : [""];
    if (lines.pop() !== "") throw new Error("claim-journal-reconciliation-required");
    const hash = createHash("sha256");
    const ids = new Set<string>();
    for (const line of lines) {
      const row = JSON.parse(line);
      if (JSON.stringify(row) !== line) throw new Error("claim-journal-reconciliation-required");
      if (row.type === "grant" || row.type === "revoke" || row.type === "cutoff") {
        // Cutoff was deleted after the upgraded version booted once: fail closed.
        throw new Error("claim-journal-reconciliation-required");
      }
      const newId = validateClaimReleaseRow(row, hash.copy().digest("hex"), ids, { allowUnversionedAfterV1: true });
      if (newId) ids.add(newId);
      hash.update(line + "\n");
    }
    const fields = {
      version: 1 as const,
      lineCount: lines.length,
      byteLength: rawBytes.byteLength,
      revision: hash.digest("hex"),
      capturedAt: new Date(now()).toISOString()
    };
    const cutoff: LegacyClaimCutoff = { ...fields, digest: computeLegacyCutoffDigest(fields) };
    const marker = {
      version: 1 as const,
      revision: cutoff.revision,
      decisionId: randomUUID(),
      type: "cutoff" as const,
      workspaceId: LEGACY_CUTOFF_WORKSPACE_ID,
      at: cutoff.capturedAt,
      lineCount: cutoff.lineCount,
      byteLength: cutoff.byteLength,
      cutoffRevision: cutoff.revision,
      digest: cutoff.digest
    };
    mkdirSync(govDir, { recursive: true, mode: 0o700 });
    // Append the durable marker row FIRST so a crash before creating the cutoff
    // file (or later deletion of the cutoff file) fails closed.
    const appendFlags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0);
    let markerFd: number | undefined;
    try {
      markerFd = openSync(claimsPath, appendFlags, 0o600);
      const st = fstatSync(markerFd);
      if (!st.isFile() || st.nlink !== 1 || st.size !== rawBytes.byteLength) {
        throw new Error("claim-journal-reconciliation-required");
      }
      writeComplete(markerFd, JSON.stringify(marker) + "\n");
      fsyncSync(markerFd);
    } finally {
      if (markerFd !== undefined) closeSync(markerFd);
    }
    syncDirectory(govDir);

    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
    let fd: number | undefined;
    try {
      fd = openSync(cutoffPath, flags, 0o600);
      writeFileSync(fd, JSON.stringify(cutoff) + "\n", "utf8");
      fsyncSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const winner = readLegacyClaimCutoff(canonical);
        if (!winner) throw new Error("claim-journal-reconciliation-required");
        claimJournal(canonical);
        return winner;
      }
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    syncDirectory(govDir);
    return cutoff;
  }, GOVERNANCE_MUTATION_LOCK_WAIT_MS);
}

/**
 * True when a validly signed non-self operator grant in the same scope was issued
 * strictly after `claimAt`. A legacy claim replaced by a grant never resurrects
 * when that grant later expires or is revoked.
 */
export function isLegacyClaimSupersededByGrant(input: {
  readonly root: string;
  readonly events: readonly ConductorClaimEvent[];
  readonly workspaceId: string;
  readonly legacyIds: readonly string[];
  readonly gitCommonDir: string | undefined;
  readonly claimAt: string;
  readonly cutoffLineCount?: number;
  readonly readOnly?: boolean;
  readonly getStore?: () => LocalStore;
}): { readonly superseded: boolean; readonly error?: string } {
  const workspaceIds = new Set([input.workspaceId, ...input.legacyIds].map(canonicalAddress));
  const common = normalizeGitCommonDir(input.gitCommonDir);
  const laterGrants = input.events.filter((ev, idx) =>
    ev.type === "grant" &&
    workspaceIds.has(canonicalAddress(ev.workspaceId)) &&
    rowMatchesGitCommonDir(ev, idx, common, input.cutoffLineCount) &&
    ev.at > input.claimAt
  );
  if (laterGrants.length === 0) return { superseded: false };
  const store = input.getStore?.() ?? createLocalStore({ root: input.root, initialize: false, readOnly: input.readOnly === true, allowVersionMismatch: true, disableConsentHistoryMaintenance: true });
  for (const grant of laterGrants) {
    if (!verifyGrantRow(grant, store)) return { superseded: false, error: "operator-grant-invalid" };
  }
  return { superseded: true };
}

function scopedGrantEvents(input: {
  readonly events: readonly ConductorClaimEvent[];
  readonly workspaceId: string;
  readonly legacyIds: readonly string[];
  readonly gitCommonDir: string | undefined;
  readonly cutoffLineCount?: number;
}): ConductorClaimEvent[] {
  const workspaceIds = new Set([input.workspaceId, ...input.legacyIds].map(canonicalAddress));
  const common = normalizeGitCommonDir(input.gitCommonDir);
  return input.events.filter((ev, idx) =>
    (ev.type === "grant" || ev.type === "revoke") &&
    workspaceIds.has(canonicalAddress(ev.workspaceId)) &&
    rowMatchesGitCommonDir(ev, idx, common, input.cutoffLineCount)
  );
}

/**
 * Latest non-expired verified grant per grantee among scoped grant/revoke rows,
 * dropping grantees whose latest grant is validly revoked. Invalid signatures,
 * self-grants, future-dated grants and malformed rows fail closed with
 * `operator-grant-invalid` — the exact validation `resolveActiveOperatorGrant`
 * applies, shared so grant/transfer cannot diverge from election.
 */
function collectLiveGrants(
  scopeEvents: readonly ConductorClaimEvent[],
  getStore: () => LocalStore,
  now: number
): { readonly liveByGrantee: Map<string, ConductorClaimEvent> } | { readonly error: string } {
  const grants = scopeEvents.filter(e => e.type === "grant");
  const revokesByGrant = new Map<string, ConductorClaimEvent[]>();
  for (const ev of scopeEvents) {
    if (ev.type === "revoke" && ev.grantId) {
      const bucket = revokesByGrant.get(ev.grantId) ?? [];
      bucket.push(ev);
      revokesByGrant.set(ev.grantId, bucket);
    }
  }
  // Track the latest non-expired grant per grantee (even if revoked) so
  // revoking a renewal (g2.at > g1.at) never resurrects the older grant g1.
  const latestByGrantee = new Map<string, { grant: ConductorClaimEvent; revoked: boolean }>();
  for (const grant of grants) {
    if (!grant.expiresAt || !grant.decisionId || !grant.grantor || !grant.grantee) {
      return { error: "operator-grant-invalid" };
    }
    const expiresMs = Date.parse(grant.expiresAt);
    const atMs = Date.parse(grant.at);
    // Expired grants stop electing immediately with zero writes and never block or poison.
    if (now >= expiresMs) continue;
    // Future-dated grant fails closed.
    if (atMs > now) return { error: "operator-grant-invalid" };

    const revokes = revokesByGrant.get(grant.decisionId) ?? [];
    let revoked = false;
    for (const rev of revokes) {
      if (Date.parse(rev.at) <= atMs) return { error: "operator-grant-invalid" };
      if (!verifyRevokeRow(rev, grant, getStore())) return { error: "operator-grant-invalid" };
      revoked = true;
    }

    if (!revoked && !verifyGrantRow(grant, getStore())) return { error: "operator-grant-invalid" };
    const granteeKey = canonicalAddress(grant.grantee.instance);
    const prev = latestByGrantee.get(granteeKey);
    if (!prev || grant.at > prev.grant.at) latestByGrantee.set(granteeKey, { grant, revoked });
  }
  const liveByGrantee = new Map<string, ConductorClaimEvent>();
  for (const [granteeKey, entry] of latestByGrantee) {
    if (!entry.revoked) liveByGrantee.set(granteeKey, entry.grant);
  }
  return { liveByGrantee };
}

/** Live grants per grantee for a scope; throws `operator-grant-invalid` on tampered state. */
export function collectLiveOperatorGrants(input: {
  readonly events: readonly ConductorClaimEvent[];
  readonly workspaceId: string;
  readonly legacyIds: readonly string[];
  readonly gitCommonDir: string | undefined;
  readonly store: LocalStore;
  readonly now: number;
  readonly cutoffLineCount?: number;
}): Map<string, ConductorClaimEvent> {
  const collected = collectLiveGrants(scopedGrantEvents(input), () => input.store, input.now);
  if ("error" in collected) throw new Error(collected.error);
  return collected.liveByGrantee;
}

/** What the grantor signs about the process holding the granted session. It lives in the
 * audit log: a new field in the seat journal would make older centrals refuse the journal. */
const launchBody = (grantId: string, grantee: ConductorGranteeRef, launch: ProcessLaunch) =>
  ({ kind: "h2a.operator-grant-launch.v1", grantId, grantee, launch });

/**
 * True when `session` is the granted attachment back under a new sessionId: same
 * central attachment, a seal by the granted key, and the very process launch the
 * grantor signed at grant time, still alive. Read-only; any doubt refuses.
 */
function isReattachedGrantee(root: string, grant: ConductorClaimEvent, session: H2ASession, store: LocalStore): boolean {
  try {
    const grantee = grant.grantee!, grantor = grant.grantor!;
    if (grantee.attachmentId === undefined || session.attachmentId !== grantee.attachmentId) return false;
    const granteePem = activeKeyMatches(store, grantee.instance, grantee.keyId);
    const grantorPem = activeKeyMatches(store, grantor.instance, grantor.keyId);
    const live = granteePem && grantorPem ? sealedLaunch(session, granteePem) : undefined;
    if (!live) return false;
    return (privateOperatorFile(join(root, "governance", OPERATOR_GRANT_AUDIT_FILE)) ?? "").split("\n").some(line => {
      if (!line.includes(grant.decisionId!)) return false;
      // A torn audit line only loses its own evidence.
      try {
        const row = JSON.parse(line);
        return row.type === "grant" && row.grantId === grant.decisionId && row.launchSignature?.by === grantor.instance &&
          verifyCanonical(launchBody(grant.decisionId!, grantee, live), row.launchSignature, grantorPem!);
      } catch { return false; }
    });
  } catch { return false; }
}

/**
 * Resolve the single active operator grant (if any) for `(workspaceId, gitCommonDir)`.
 * Expired and validly revoked grants stop electing immediately and never block
 * later verified claims. Invalid signatures / self-grants / conflicting distinct
 * grantees fail closed.
 */
export function resolveActiveOperatorGrant(input: {
  readonly root: string;
  readonly events: readonly ConductorClaimEvent[];
  readonly workspaceId: string;
  readonly legacyIds: readonly string[];
  readonly gitCommonDir: string | undefined;
  readonly inWorkspace: readonly H2ASession[];
  readonly now: number;
  readonly cutoffLineCount?: number;
  readonly readOnly?: boolean;
  readonly getStore?: () => LocalStore;
}): GrantResolutionOutcome {
  const scopeEvents = scopedGrantEvents(input);
  if (scopeEvents.length === 0) return {};

  let store: LocalStore | undefined;
  const getStore = input.getStore ?? (() => (store ??= createLocalStore({ root: input.root, initialize: false, readOnly: input.readOnly === true, allowVersionMismatch: true, disableConsentHistoryMaintenance: true })));

  const collected = collectLiveGrants(scopeEvents, getStore, input.now);
  if ("error" in collected) return { error: collected.error };
  const liveByGrantee = collected.liveByGrantee;

  if (liveByGrantee.size === 0) return {};
  if (liveByGrantee.size > 1) return { error: "multiple-claims-reconciliation-required" };

  const grant = [...liveByGrantee.values()][0]!;
  const grantee = grant.grantee!;
  const s = getStore();
  if (!activeKeyMatches(s, grantee.instance, grantee.keyId)) return { bindingMismatch: true };
  if (grantee.agentUuid !== undefined) {
    const reg = s.findInstance(grantee.instance);
    if (!reg || reg.agentUuid !== grantee.agentUuid) return { bindingMismatch: true };
  }
  const present = input.inWorkspace.filter(sess => canonicalAddress(sess.instance) === canonicalAddress(grantee.instance));
  const matches = present.filter(sess => sess.sessionId === grantee.sessionId);
  // A reconnect mints a new sessionId: only the proven same launch takes its seat back.
  if (matches.length === 0 && present.length === 1 && isReattachedGrantee(input.root, grant, present[0]!, s)) matches.push(present[0]!);
  if (matches.length !== 1) {
    const reconnect = matches.length === 0 && present.length === 1 &&
      (grantee.attachmentId === undefined || present[0]!.attachmentId === grantee.attachmentId);
    return { bindingMismatch: true, ...(reconnect ? { reconnectGrant: grant } : {}) };
  }
  if (grantee.attachmentId !== undefined && matches[0]!.attachmentId !== grantee.attachmentId) {
    return { bindingMismatch: true };
  }
  return {
    grant: grant as GrantResolutionOutcome["grant"],
    holder: matches[0]
  };
}

export interface PreflightGrantConductorSeatInput extends GrantConductorSeatInput {
  /** Grants the caller will revoke before granting (transfer pre-check only). */
  readonly plannedRevokeGrantIds?: readonly string[];
  /** Standing-claim instances the caller will release before granting (transfer pre-check only). */
  readonly plannedReleaseInstances?: readonly string[];
}

function assertNoBlockingStandingClaims(
  journal: ReturnType<typeof claimJournal>,
  workspaceId: string,
  legacyWorkspaceId: string,
  gitCommonDir: string,
  plannedReleaseInstances: ReadonlySet<string>
): void {
  const cutoffLineCount = journal.cutoff?.lineCount;
  const standing = foldActiveClaims(journal.events, workspaceId, [legacyWorkspaceId], { gitCommonDir, cutoffLineCount });
  if (standing.length === 0) return;
  const scopeIds = new Set([workspaceId, legacyWorkspaceId].map(canonicalAddress));
  const allClear = standing.every(c => {
    if (plannedReleaseInstances.has(canonicalAddress(c.instance))) return true;
    const idx = journal.events.findIndex((e, i) =>
      e.type === "claim" && e.at === c.at && e.instance !== undefined &&
      canonicalAddress(e.instance) === canonicalAddress(c.instance) &&
      rowMatchesGitCommonDir(e, i, gitCommonDir, cutoffLineCount) &&
      scopeIds.has(canonicalAddress(e.workspaceId))
    );
    return idx >= 0 && isQualifiedLegacyClaim(journal.events[idx]!, idx, journal.cutoff);
  });
  if (!allClear) throw new Error("conductor-claim-conflict");
}

function assertNoConflictingActiveGrant(
  journal: ReturnType<typeof claimJournal>,
  store: LocalStore,
  workspaceId: string,
  legacyWorkspaceId: string,
  gitCommonDir: string,
  granteeInstance: string,
  nowMs: number,
  plannedRevokeGrantIds: ReadonlySet<string>
): void {
  const live = collectLiveOperatorGrants({
    events: journal.events, workspaceId, legacyIds: [legacyWorkspaceId], gitCommonDir,
    store, now: nowMs, cutoffLineCount: journal.cutoff?.lineCount
  });
  for (const [granteeKey, grant] of live) {
    if (granteeKey === canonicalAddress(granteeInstance)) continue;
    if (grant.decisionId && plannedRevokeGrantIds.has(grant.decisionId)) continue;
    throw new Error("operator-grant-conflict");
  }
}

function planGrantConductorSeat(input: PreflightGrantConductorSeatInput) {
  const env = input.env ?? process.env;
  const { grantor, grantorKeyId, canonical, store, authorizedBy, sessionClass, markers } = assertOperatorGrantor(input.grantor, env, input.root);
  if (!input.instance || typeof input.instance !== "string") throw new Error("operator-grant-grantee-required");
  if (input.instance.includes("~")) throw new Error("trust-caller-subagent-forbidden");
  if (canonicalAddress(grantor.instance) === canonicalAddress(input.instance)) {
    throw new Error("operator-grant-self-forbidden");
  }
  const reason = validateReason(input.reason);
  const nowMs = (input.now ?? Date.now)();
  const expiresAt = resolveExpiresAt(nowMs, input.ttlMs, input.expiresAt);

  const granteeKeys = store.listInstanceKeys(input.instance);
  if (granteeKeys.length === 0) throw new Error("operator-grant-grantee-unregistered");
  const granteeKeyId = input.keyId !== undefined
    ? (activeKeyMatches(store, input.instance, input.keyId) ? input.keyId : (() => { throw new Error("operator-grant-grantee-key-invalid"); })())
    : (() => {
        for (const pem of granteeKeys) {
          try { return operatorKeyId(pem); } catch { /* skip non-Ed25519 */ }
        }
        throw new Error("operator-grant-grantee-key-invalid");
      })();
  if (grantorKeyId === granteeKeyId) throw new Error("operator-grant-self-forbidden");

  const machineId = readTrustMachineId();
  if (!machineId) throw new Error("claim-clone-ambiguous");
  const matchesBindingId = (b: { workspaceId: string; legacyWorkspaceId: string }, id: string) =>
    canonicalAddress(id) === canonicalAddress(b.workspaceId) ||
    canonicalAddress(id) === canonicalAddress(b.legacyWorkspaceId);
  const sessions = listPresence(canonical, { sweep: false, now: nowMs });
  const liveForInstance = sessions.filter(s =>
    s.mirroredAt === undefined && s.state !== "closed" && s.state !== "expired" &&
    Date.parse(s.heartbeatAt) <= nowMs &&
    canonicalAddress(s.instance) === canonicalAddress(input.instance) &&
    s.workspace?.path !== undefined && s.workspace?.id !== undefined &&
    liveOwnerOk(s, {})
  );
  let binding = input.workspacePath ? resolveLocalRepoBinding(input.workspacePath, machineId, env) : undefined;
  if (input.workspacePath && !binding) throw new Error("claim-clone-ambiguous");
  if (!binding) {
    const byCommon = new Map<string, NonNullable<ReturnType<typeof resolveLocalRepoBinding>>>();
    for (const p of new Set(liveForInstance.map(s => s.workspace!.path!))) {
      const b = resolveLocalRepoBinding(p, machineId, env);
      if (!b || b.isLinkedWorktree || b.targetReal !== b.repoMainRoot) continue;
      if (input.workspaceId && !matchesBindingId(b, input.workspaceId)) continue;
      if (!byCommon.has(b.gitCommonDir)) byCommon.set(b.gitCommonDir, b);
    }
    if (byCommon.size === 1) binding = [...byCommon.values()][0]!;
    else if (byCommon.size === 0 && liveForInstance.length === 1) {
      binding = resolveLocalRepoBinding(liveForInstance[0]!.workspace!.path!, machineId, env);
    }
    if (!binding) throw new Error("claim-clone-ambiguous");
  }
  if (binding.isLinkedWorktree || binding.targetReal !== binding.repoMainRoot) {
    throw new Error("trust-not-main-root");
  }
  if (input.workspaceId && !matchesBindingId(binding, input.workspaceId)) {
    throw new Error("claim-clone-ambiguous");
  }
  const { workspaceId, gitCommonDir, legacyWorkspaceId, repoMainRoot } = binding;
  const matching = liveForInstance.filter(s =>
    safeRealpath(s.workspace!.path!) === repoMainRoot &&
    matchesBindingId(binding!, s.workspace!.id!) &&
    (!input.sessionId || s.sessionId === input.sessionId)
  );
  if (matching.length !== 1) throw new Error("trust-presence-not-live");
  const presence = matching[0]!;
  if (input.attachmentId !== undefined && presence.attachmentId !== input.attachmentId) {
    throw new Error("operator-grant-attachment-mismatch");
  }

  const granteeReg = store.findInstance(presence.instance);
  const grantee: ConductorGranteeRef = {
    instance: presence.instance,
    ...(granteeReg?.agentUuid ? { agentUuid: granteeReg.agentUuid } : {}),
    keyId: granteeKeyId,
    sessionId: presence.sessionId,
    ...(presence.attachmentId ? { attachmentId: presence.attachmentId } : {})
  };
  const grantorRef: ConductorGrantorRef = { instance: grantor.instance, keyId: grantorKeyId };

  // Advisory journal checks (the locked section re-checks authoritatively):
  // every failure mode that can be known before an append is refused here so
  // callers can pre-check a whole transfer before retiring the old conductor.
  const plannedRevokes = new Set(input.plannedRevokeGrantIds ?? []);
  const plannedReleases = new Set((input.plannedReleaseInstances ?? []).map(canonicalAddress));
  const snapshot = claimJournal(canonical);
  assertNoBlockingStandingClaims(snapshot, workspaceId, legacyWorkspaceId, gitCommonDir, plannedReleases);
  assertNoConflictingActiveGrant(snapshot, store, workspaceId, legacyWorkspaceId, gitCommonDir, presence.instance, nowMs, plannedRevokes);

  return {
    grantor, grantorKeyId, canonical, store, authorizedBy, sessionClass, markers,
    reason, nowMs, expiresAt, workspaceId, gitCommonDir, legacyWorkspaceId, presence, grantee, grantorRef
  };
}

/**
 * Dry-run every grant failure mode without appending: grantor authority,
 * self-grant, reason/ttl, grantee registration and key, clone binding, live
 * presence, standing claims and conflicting active grants. Used to validate a
 * whole conductor transfer before its first journal append.
 */
export function preflightGrantConductorSeat(input: PreflightGrantConductorSeatInput) {
  const plan = planGrantConductorSeat(input);
  return { workspaceId: plan.workspaceId, gitCommonDir: plan.gitCommonDir, grantor: plan.grantorRef, grantee: plan.grantee };
}

export function grantConductorSeat(input: GrantConductorSeatInput) {
  const {
    grantor, canonical, store, authorizedBy, sessionClass, markers,
    reason, nowMs, expiresAt, workspaceId, gitCommonDir, legacyWorkspaceId, presence, grantee, grantorRef
  } = planGrantConductorSeat(input);
  const decisionId = randomUUID();
  const launch = grantee.attachmentId === undefined ? undefined : liveProcessLaunch(presence);
  const launchSignature = launch && signCanonical(launchBody(decisionId, grantee, launch), { by: grantor.instance, privateKeyPem: grantor.privateKeyPem });
  const at = new Date(nowMs).toISOString();
  let finalRevision = "";
  withWriterMutation(canonical, "governance", () => withGovernanceLock(canonical, () =>
    withLockSync(join(canonical, "registry", ".lock"), () => {
      const journal = claimJournal(canonical);
      const cutoffLineCount = journal.cutoff?.lineCount;
      assertNoBlockingStandingClaims(journal, workspaceId, legacyWorkspaceId, gitCommonDir, new Set());
      // Election-poison guard: never leave a second active grant for another
      // grantee, even when this grant races a transfer or a CLI grant.
      assertNoConflictingActiveGrant(journal, store, workspaceId, legacyWorkspaceId, gitCommonDir, grantee.instance, nowMs, new Set());
      const last = journal.events
        .filter((e, i) => rowMatchesGitCommonDir(e, i, gitCommonDir, cutoffLineCount) &&
          [workspaceId, legacyWorkspaceId].includes(canonicalAddress(e.workspaceId)))
        .at(-1);
      if (last && at <= last.at) throw new Error("claim-order-ambiguous");
      const unsigned = {
        version: 1,
        revision: journal.revision,
        decisionId,
        type: "grant",
        workspaceId,
        gitCommonDir,
        at,
        expiresAt,
        reason,
        grantor: grantorRef,
        grantee,
        assurance: OPERATOR_GRANT_ASSURANCE
      };
      const signature = signCanonical(unsigned, { by: grantor.instance, privateKeyPem: grantor.privateKeyPem });
      const row = { ...unsigned, signature };
      appendDurable(journal.file, JSON.stringify(row) + "\n", () => claimJournal(canonical).revision === journal.revision);
      appendOperatorAudit(join(canonical, "governance", OPERATOR_GRANT_AUDIT_FILE), {
        at, type: "grant", grantId: decisionId, workspaceId, grantor: grantorRef,
        grantorSessionClass: sessionClass, grantorMarkers: markers, authorizedBy,
        ...(launchSignature ? { launch, launchSignature } : {})
      });
      finalRevision = claimJournal(canonical).revision;
    }, { timeoutMs: 0 })), { bothLocks: true, timeoutMs: GOVERNANCE_MUTATION_LOCK_WAIT_MS });

  return {
    granted: true as const,
    grantId: decisionId,
    workspaceId,
    gitCommonDir,
    grantor: grantorRef,
    grantee,
    assurance: OPERATOR_GRANT_ASSURANCE,
    providerVerified: false as const,
    grantorSessionClass: sessionClass,
    grantorMarkers: markers,
    authorizedBy,
    reason,
    at,
    expiresAt,
    revision: finalRevision
  };
}

export function revokeConductorSeat(input: RevokeConductorSeatInput) {
  const env = input.env ?? process.env;
  const { grantor, grantorKeyId, canonical, store, authorizedBy, sessionClass, markers } = assertOperatorGrantor(input.grantor, env, input.root);
  if (!input.grantId || typeof input.grantId !== "string") throw new Error("operator-grant-id-required");
  const reason = validateReason(input.reason);
  const nowMs = (input.now ?? Date.now)();

  const decisionId = randomUUID();
  const at = new Date(nowMs).toISOString();
  let revokedWorkspaceId = "";
  let revokedGitCommonDir = "";
  let finalRevision = "";
  const grantorRef: ConductorGrantorRef = { instance: grantor.instance, keyId: grantorKeyId };

  withWriterMutation(canonical, "governance", () => withGovernanceLock(canonical, () =>
    withLockSync(join(canonical, "registry", ".lock"), () => {
      const journal = claimJournal(canonical);
      const grant = journal.events.find(e => e.type === "grant" && e.decisionId === input.grantId);
      if (!grant || !grant.grantee || !grant.gitCommonDir) throw new Error("grant-not-found");
      if (input.workspaceId && canonicalAddress(input.workspaceId) !== canonicalAddress(grant.workspaceId)) {
        throw new Error("grant-workspace-mismatch");
      }
      if (input.workspacePath) {
        const machineId = readTrustMachineId();
        const binding = machineId ? resolveLocalRepoBinding(input.workspacePath, machineId, env) : undefined;
        if (!binding || binding.gitCommonDir !== normalizeGitCommonDir(grant.gitCommonDir)) {
          throw new Error("grant-workspace-mismatch");
        }
        if (binding.isLinkedWorktree || binding.targetReal !== binding.repoMainRoot) throw new Error("trust-not-main-root");
      }
      if (canonicalAddress(grantor.instance) === canonicalAddress(grant.grantee.instance) || grantorKeyId === grant.grantee.keyId) {
        throw new Error("operator-grant-self-revoke-forbidden");
      }
      const alreadyRevoked = journal.events.some(e =>
        e.type === "revoke" && e.grantId === grant.decisionId && verifyRevokeRow(e, grant, store)
      );
      if (alreadyRevoked) throw new Error("grant-already-revoked");
      const common = normalizeGitCommonDir(grant.gitCommonDir)!;
      const cutoffLineCount = journal.cutoff?.lineCount;
      const last = journal.events
        .filter((e, i) => rowMatchesGitCommonDir(e, i, common, cutoffLineCount) &&
          canonicalAddress(e.workspaceId) === canonicalAddress(grant.workspaceId))
        .at(-1);
      if (last && at <= last.at) throw new Error("claim-order-ambiguous");
      const unsigned = {
        version: 1,
        revision: journal.revision,
        decisionId,
        type: "revoke",
        workspaceId: grant.workspaceId,
        gitCommonDir: common,
        grantId: grant.decisionId!,
        at,
        reason,
        grantor: grantorRef
      };
      const signature = signCanonical(unsigned, { by: grantor.instance, privateKeyPem: grantor.privateKeyPem });
      const row = { ...unsigned, signature };
      appendDurable(journal.file, JSON.stringify(row) + "\n", () => claimJournal(canonical).revision === journal.revision);
      appendOperatorAudit(join(canonical, "governance", OPERATOR_GRANT_AUDIT_FILE), {
        at, type: "revoke", grantId: grant.decisionId!, decisionId, workspaceId: grant.workspaceId, grantor: grantorRef,
        grantorSessionClass: sessionClass, grantorMarkers: markers, authorizedBy
      });
      revokedWorkspaceId = grant.workspaceId;
      revokedGitCommonDir = common;
      finalRevision = claimJournal(canonical).revision;
    }, { timeoutMs: 0 })), { bothLocks: true, timeoutMs: GOVERNANCE_MUTATION_LOCK_WAIT_MS });

  return {
    revoked: true as const,
    grantId: input.grantId,
    decisionId,
    workspaceId: revokedWorkspaceId,
    gitCommonDir: revokedGitCommonDir,
    grantor: grantorRef,
    grantorSessionClass: sessionClass,
    grantorMarkers: markers,
    authorizedBy,
    reason,
    at,
    revision: finalRevision
  };
}
