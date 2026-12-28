import { canonicalAddress, listPresence } from "../local-files/index.js";
import { hasLivePresenceOwner } from "../local-files/presence.js";
import { observeProcess } from "../handover/admission.js";
import { createLocalStore, type LocalStore } from "../local-files/store.js";
import { legacyPathWorkspaceId } from "../identity/workspace-id.js";
import { keeperTerminal } from "../identity/keeper-terminal.js";
import { readTrustMachineId, resolveLocalRepoBinding, safeRealpath, type LocalRepoBinding } from "../onboarding-core.js";
import { claimJournal, foldActiveClaims, isPreCutoffRow, isQualifiedLegacyClaim, LEGACY_CLAIM_ASSURANCE, normalizeGitCommonDir, rowMatchesGitCommonDir, type ConductorSeatAssurance } from "./claims.js";
import { isLegacyClaimSupersededByGrant, resolveActiveOperatorGrant } from "./operator-seat-grant.js";
import type { H2ASession } from "../../session.js";

/** One live in-workspace agent. */
export interface ConductorCandidate {
  /** Perennial instance id (host:slug:uuid12). */
  readonly instance: string;
  /** Host (claude, codex, gemini, agy, remote, …). */
  readonly host?: string;
  /** Display name, if set on the session. */
  readonly name?: string;
  /**
   * Roles from the registry registration. Empty array if the instance has no
   * registration (unregistered presence).
   */
  readonly roles: string[];
  /** ISO timestamp when the session was opened. */
  readonly startedAt: string;
  /** ISO timestamp of the last heartbeat. */
  readonly heartbeatAt: string;
}

export interface ConductorResolution {
  readonly reason?: string;
  readonly revision?: string;
  readonly standing?: ReturnType<typeof foldActiveClaims>;
  /** The workspace id that was resolved (canonical form). */
  readonly workspaceId: string;
  readonly conductor: string | null;
  readonly claimedBy: string | null;
  /** Set to "operator-grant" or "legacy-claim" when the seat is piloting-only (no verified claim proof). */
  readonly assurance?: ConductorSeatAssurance;
  /** false when the seat is held via an operator grant or legacy claim (no #1098 provider proof). */
  readonly providerVerified?: boolean;
  readonly grantId?: string;
  readonly grantedBy?: string;
  readonly expiresAt?: string;
  /**
   * All live sessions whose workspace.id matches (canonical-compared) the
   * requested workspaceId. The conductor (if any) is also in this list.
   */
  readonly candidates: ConductorCandidate[];
  /** true if at least one candidate is live (candidates.length > 0). */
  readonly live: boolean;
}

export interface ConductorForOptions {
  readonly workspacePath?: string;
  readonly root: string;
  readonly workspaceId: string;
  /** Optional: override the freshness expiry window in ms (default 90000). */
  readonly expiryMs?: number;
  /** Optional: reference instant for freshness (default Date.now()). */
  readonly now?: number;
  /** Optional: reader kernel boot id (forwarded to listPresence). */
  readonly bootId?: string | null | undefined;
  /** Optional: system boot time in ms epoch (forwarded to listPresence). */
  readonly bootTimeMs?: number | null | undefined;
  /** Optional: canonical `.git` common dir to isolate local clones sharing workspaceId. */
  readonly gitCommonDir?: string;
}

export interface ConductorView extends Pick<ConductorResolution, "conductor" | "reason" | "live" | "claimedBy"> {
  readonly terminal?: string;
}

type ConductorElection = ConductorResolution & { readonly holder?: H2ASession };

/** A candidate needs an owner that still exists: a stopped session whose dead
 * presence lingers inside its TTL must never keep the election (#936). Pid-less
 * legacy rows stay eligible. The read-only view needs a visible process. */
function liveOwner(session: H2ASession, bootId: string | null | undefined, bootTimeMs: number | null | undefined, readOnly = false): boolean {
  if (session.pid === undefined) return true;
  const epoch = { ...(bootId !== undefined ? { bootId } : {}), ...(bootTimeMs !== undefined ? { bootTimeMs } : {}) };
  const seen = observeProcess(session.pid);
  const pidAlive = readOnly ? (pid: number) => (pid === session.pid ? seen : observeProcess(pid)).startTime !== undefined : undefined;
  return hasLivePresenceOwner(session, epoch, pidAlive) &&
    (seen.startTime === undefined || session.startTime === undefined || seen.startTime === session.startTime);
}

/** A read may select a clone from a matching main-worktree folder. Never rewrite a presence or a write. */
export function verifiedConductorRoot(workspaceId: string, binding: LocalRepoBinding | undefined): string | undefined {
  return binding && !binding.isLinkedWorktree && canonicalAddress(binding.workspaceId) === canonicalAddress(workspaceId)
    ? binding.repoMainRoot : undefined;
}

export function conductorRootForPath(workspaceId: string, path?: string): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  return verifiedConductorRoot(workspaceId, resolveLocalRepoBinding(path, readTrustMachineId() ?? ""));
}

export function isDurableWorkspaceId(id: string): boolean {
  return /^ws:[a-f0-9]{64}$/i.test(id);
}

/** Advisory routing needs a local clone or, for a legacy ID, a holder in the same folder. */
export function laneConductor({ workspacePath, ...opts }: ConductorForOptions, sessions: readonly H2ASession[]): string | null {
  if (!workspacePath) return null;
  const workspaceId = canonicalAddress(opts.workspaceId);
  if (isDurableWorkspaceId(workspaceId)) {
    const repoRoot = conductorRootForPath(workspaceId, workspacePath);
    return repoRoot ? conductorFor({ ...opts, workspacePath: repoRoot }).conductor : null;
  }
  const path = safeRealpath(workspacePath);
  if (!path) return null;
  const { conductor } = conductorFor(opts);
  if (!conductor) return null;
  return sessions.some(s => s.mirroredAt === undefined && s.workspace?.path &&
    canonicalAddress(s.instance) === canonicalAddress(conductor) && canonicalAddress(s.workspace.id) === workspaceId &&
    safeRealpath(s.workspace.path) === path && liveOwner(s, opts.bootId, opts.bootTimeMs))
    ? conductor : null;
}

/** Infer scope only. Eligibility still checks each original presence path. */
export function uniqueConductorPath(workspaceId: string, sessions: readonly H2ASession[]): string | undefined {
  return inferConductorPath(sessions, path => conductorRootForPath(workspaceId, path));
}

function inferConductorPath(sessions: readonly H2ASession[], resolveRoot: (path: string) => string | undefined): string | undefined {
  const paths = new Set(sessions.map(s => s.workspace?.path));
  let root: string | undefined;
  for (const path of paths) {
    const verified = path && resolveRoot(path);
    if (!verified || (root && root !== verified)) return undefined;
    root = verified;
  }
  return root;
}

export function conductorFor(opts: ConductorForOptions): ConductorResolution {
  const { holder: _holder, ...resolution } = readConductor(opts, { sweep: true });
  return resolution;
}

/**
 * Read the live seat and its proven terminal without store writes, stderr
 * diagnostics, trace spans, or signals to session processes. Repository binding
 * still runs Git child processes that the existing timeout can terminate.
 * Call off the UI thread.
 */
export function conductorView(opts: ConductorForOptions): ConductorView {
  const { conductor, reason, live, claimedBy, holder } = readConductor(opts, { sweep: false });
  return { conductor, live, claimedBy, ...(reason ? { reason } : {}), ...(holder ? keeperTerminal(holder) : {}) };
}

function readConductor(opts: ConductorForOptions, { sweep }: { sweep: boolean }) {
  const { root, expiryMs, now, bootId, bootTimeMs } = opts;
  const sessions = listPresence(root, {
    sweep,
    ...(expiryMs !== undefined ? { expiryMs } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(bootId !== undefined ? { bootId } : {}),
    ...(bootTimeMs !== undefined ? { bootTimeMs } : {})
  });
  return electConductor(opts, sessions, !sweep);
}

function electConductor(opts: ConductorForOptions, sessions: readonly H2ASession[], readOnly: boolean): ConductorElection {
  const { root, now, bootId, bootTimeMs } = opts;
  const targetId = canonicalAddress(opts.workspaceId);
  const empty = { workspaceId: targetId, conductor: null, claimedBy: null, candidates: [], live: false };
  const durable = isDurableWorkspaceId(targetId);
  const local = sessions.filter(s => s.mirroredAt === undefined && s.workspace?.id && canonicalAddress(s.workspace.id) === targetId && liveOwner(s, bootId, bootTimeMs, readOnly));
  const bindings = new Map<string, LocalRepoBinding | undefined>();
  let machineId: string | undefined;
  const resolveBinding = (path: string): LocalRepoBinding | undefined => {
    const key = safeRealpath(path) ?? path;
    if (!bindings.has(key)) bindings.set(key, resolveLocalRepoBinding(key, machineId ??= readTrustMachineId() ?? ""));
    return bindings.get(key);
  };
  const requested = opts.workspacePath ?? (durable && !opts.gitCommonDir
    ? inferConductorPath(local, path => verifiedConductorRoot(targetId, resolveBinding(path))) : undefined);
  const binding = durable && requested ? resolveBinding(requested) : undefined;
  const common = normalizeGitCommonDir(opts.gitCommonDir) ?? binding?.gitCommonDir;
  if (opts.gitCommonDir !== undefined && !normalizeGitCommonDir(opts.gitCommonDir)) return empty;
  if (durable && (!common || (opts.workspacePath && (!binding || binding.gitCommonDir !== common || binding.isLinkedWorktree || binding.workspaceId !== targetId || binding.targetReal !== binding.repoMainRoot))))
    return { ...empty, reason: "claim-clone-ambiguous" };
  const inWorkspace = common ? local.filter(s => {
    const path = s.workspace?.path, b = path === requested ? binding : path && resolveBinding(path);
    return b && !b.isLinkedWorktree && b.targetReal === b.repoMainRoot && b.workspaceId === targetId && b.gitCommonDir === common;
  }) : local;

  let store: LocalStore | undefined;
  const viewRegistry = readOnly ? {
    getStore: () => store ??= createLocalStore({
      root, initialize: false, readOnly: true, registrySnapshot: true,
      allowVersionMismatch: true, disableConsentHistoryMaintenance: true,
    })
  } : {};
  // Read registry lazily (only if there are candidates; avoids I/O on empty)
  // Build a map: canonical(instance) → roles[]
  const rolesMap = new Map<string, string[]>();
  if (!readOnly && inWorkspace.length > 0) {
    try {
      const store = createLocalStore({ root, initialize: false, allowVersionMismatch: true, disableConsentHistoryMaintenance: true });
      for (const reg of store.listInstances()) {
        rolesMap.set(canonicalAddress(reg.id), reg.roles ?? []);
      }
    } catch {
      // If the store is unreadable, proceed with empty roles
    }
  }

  // Build candidates
  const candidates: ConductorCandidate[] = readOnly ? [] : inWorkspace.map((s) => ({
    instance: s.instance,
    ...(s.host !== undefined ? { host: s.host } : {}),
    ...(s.name !== undefined ? { name: s.name } : {}),
    roles: rolesMap.get(canonicalAddress(s.instance)) ?? [],
    startedAt: s.startedAt,
    heartbeatAt: s.heartbeatAt
  }));

  const result = { ...empty, candidates, live: inWorkspace.length > 0 };
  try {
    const { events, revision, cutoff } = claimJournal(root);
    const cutoffLineCount = cutoff?.lineCount;
    const aliases = binding && binding.gitCommonDir === common ? [binding.legacyWorkspaceId]
      : inWorkspace.flatMap(s => s.workspace?.path ? [legacyPathWorkspaceId(s.workspace.path)] : []);
    // Clone ambiguity is judged on rows that carry clone-scoping information:
    // post-cutoff rows always, plus pre-cutoff rows WITH an explicit
    // gitCommonDir (the dir is authoritative, matching rc.8 itself). Only a
    // pre-cutoff row WITHOUT gitCommonDir is scope-wildcard and must never
    // refuse the resolution (rc.8->rc.14 restart).
    if (!opts.workspacePath && !opts.gitCommonDir && events.some((e, idx) => {
      if (canonicalAddress(e.workspaceId) !== targetId) return false;
      const evDir = normalizeGitCommonDir(e.gitCommonDir);
      if (isPreCutoffRow(idx, cutoffLineCount)) return evDir !== undefined && evDir !== common;
      return evDir !== common;
    }))
      return { ...result, reason: "claim-clone-ambiguous" };
    const scopeIds = new Set([targetId, ...aliases].map(canonicalAddress));
    const rawStanding = foldActiveClaims(events, targetId, aliases, { gitCommonDir: common, cutoffLineCount });
    const findClaimIndex = (c: { instance: string; at: string }) => events.findIndex((e, idx) =>
      e.type === "claim" && e.at === c.at && e.instance !== undefined &&
      canonicalAddress(e.instance) === canonicalAddress(c.instance) &&
      rowMatchesGitCommonDir(e, idx, common, cutoffLineCount) && scopeIds.has(canonicalAddress(e.workspaceId))
    );
    // Filter out legacy claims permanently superseded by a later validly signed operator grant,
    // so revoking or expiring the grant never deadlocks later verified direct-stdio claims (B2, M5).
    const standing: typeof rawStanding = [];
    for (const c of rawStanding) {
      const idx = findClaimIndex(c);
      const isLegacyEntry = idx >= 0 && isQualifiedLegacyClaim(events[idx]!, idx, cutoff);
      if (isLegacyEntry) {
        const sup = isLegacyClaimSupersededByGrant({
          root, events, workspaceId: targetId, legacyIds: aliases, gitCommonDir: common, claimAt: c.at, cutoffLineCount, ...viewRegistry
        });
        if (sup.error) return { ...result, standing: rawStanding, revision, reason: sup.error };
        if (sup.superseded) continue;
      }
      standing.push(c);
    }
    const claim = standing[0], snapshot = { ...result, standing, revision };
    const allStandingLegacy = standing.length > 0 && standing.every(c => {
      const idx = findClaimIndex(c);
      return idx >= 0 && isQualifiedLegacyClaim(events[idx]!, idx, cutoff);
    });
    const grantEval = resolveActiveOperatorGrant({
      root, events, workspaceId: targetId, legacyIds: aliases, gitCommonDir: common,
      inWorkspace, now: now ?? Date.now(), cutoffLineCount, ...viewRegistry
    });
    if (grantEval.error) return { ...snapshot, reason: grantEval.error };
    const grantResult = () => ({
      ...snapshot,
      conductor: grantEval.grant!.grantee.instance,
      holder: grantEval.holder,
      claimedBy: null,
      assurance: "operator-grant" as const,
      providerVerified: false,
      grantId: grantEval.grant!.decisionId,
      grantedBy: grantEval.grant!.grantor.instance,
      expiresAt: grantEval.grant!.expiresAt
    });
    if (standing.length > 1) {
      if (grantEval.grant && allStandingLegacy && standing.every(c => grantEval.grant!.at > c.at)) return grantResult();
      return { ...snapshot, reason: "multiple-claims-reconciliation-required" };
    }
    if (claim && grantEval.grant) {
      if (allStandingLegacy && grantEval.grant.at > claim.at) return grantResult();
      return { ...snapshot, reason: "multiple-claims-reconciliation-required" };
    }
    if (!claim) {
      if (grantEval.grant) return grantResult();
      return grantEval.bindingMismatch ? { ...snapshot, reason: "operator-grant-binding-mismatch" } : snapshot;
    }
    const eventIndex = findClaimIndex(claim);
    const event = eventIndex >= 0 ? events[eventIndex] : undefined;
    const isLegacy = event !== undefined && isQualifiedLegacyClaim(event, eventIndex, cutoff);
    const matches = inWorkspace.filter(s => canonicalAddress(s.instance) === canonicalAddress(claim.instance));
    if (matches.length !== 1 || (event?.sessionId && event.sessionId !== matches[0].sessionId)) return { ...snapshot, reason: "claim-dormant" };
    if (isLegacy) {
      return {
        ...snapshot,
        conductor: claim.instance,
        holder: matches[0],
        claimedBy: null,
        assurance: LEGACY_CLAIM_ASSURANCE,
        providerVerified: false
      };
    }
    const holder = matches[0];
    if (!event?.providerEvidence ||
        holder.providerTransport !== "stdio" ||
        JSON.stringify(holder.providerEvidence) !== JSON.stringify(event.providerEvidence))
      return { ...snapshot, reason: "attachment-provider-unverified" };
    return { ...snapshot, conductor: claim.instance, claimedBy: claim.instance, holder };
  } catch { return { ...result, reason: "claim-journal-reconciliation-required" }; }
}
