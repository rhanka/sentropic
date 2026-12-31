import { canonicalAddress, listPresence } from "../local-files/index.js";
import { hasLivePresenceOwner, hostParent, readKernelBootId, readProcFrame } from "../local-files/presence.js";
import { observeProcess } from "../handover/admission.js";
import { createLocalStore, type LocalStore } from "../local-files/store.js";
import { legacyPathWorkspaceId } from "../identity/workspace-id.js";
import { keeperTerminal } from "../identity/keeper-terminal.js";
import { readTrustMachineId, resolveLocalRepoBinding, safeRealpath, type LocalRepoBinding } from "../onboarding-core.js";
import { claimJournal, foldActiveClaims, isPreCutoffRow, isQualifiedLegacyClaim, LEGACY_CLAIM_ASSURANCE, normalizeGitCommonDir, rowMatchesGitCommonDir, type ConductorClaimEvent, type ConductorSeatAssurance } from "./claims.js";
import { isLegacyClaimSupersededByGrant, resolveActiveOperatorGrant } from "./operator-seat-grant.js";
import { proveClaimHolderDeath } from "./reconcile.js";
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

type ConductorElection = ConductorResolution & { readonly holder?: H2ASession; readonly event?: ConductorClaimEvent };

export interface CatalogueSeatProof {
  readonly seat: string;
  readonly instance: string;
  readonly terminal: string;
  readonly tool: { readonly pid: number; readonly startTime: number; readonly ppid: number };
}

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
  const { holder: _holder, event: _event, ...resolution } = readConductor(opts, { sweep: true });
  return resolution;
}

/**
 * Read the live seat and its proven terminal without store writes, stderr
 * diagnostics, trace spans, or signals to session processes. Repository binding
 * still runs Git child processes that the existing timeout can terminate.
 * Call off the UI thread.
 */
export function conductorView(opts: ConductorForOptions): ConductorView {
  return toView(readConductor(opts, { sweep: false }));
}

function toView({ conductor, reason, live, claimedBy, holder }: ConductorElection): ConductorView {
  return { conductor, live, claimedBy, ...(reason ? { reason } : {}), ...(holder ? keeperTerminal(holder) : {}) };
}

/** The catalogue uses one read-only election snapshot for all local repositories. */
export function conductorViews(root: string, repositories: readonly Pick<ConductorForOptions, "workspaceId" | "workspacePath">[],
  resolveBinding = conductorBindings(), now = Date.now()): ConductorView[] {
  if (repositories.length === 0) return [];
  try {
    const snapshot = conductorSnapshot(root, now);
    return repositories.map(({ workspaceId, workspacePath }) =>
      snapshot.view({ workspaceId, workspacePath }, resolveBinding).view);
  } catch {
    return repositories.map(() => ({ conductor: null, claimedBy: null, live: false, reason: "claim-journal-reconciliation-required" }));
  }
}

/** Share the journal and presence snapshot across independent catalogue reads. */
export function conductorSnapshot(root: string, now = Date.now()) {
  const sessions = presenceSnapshot({ root, now }, false);
  const journal = claimJournal(root);
  const getStore = registrySnapshot(root);
  return {
    view(repository: Pick<ConductorForOptions, "workspaceId" | "workspacePath">,
      resolveBinding: ReturnType<typeof conductorBindings>, previous?: CatalogueSeatProof) {
      const election = electConductor({ root, ...repository, now }, sessions, true,
        { resolveBinding, getStore, readJournal: () => journal }, { previous });
      const view = toView(election);
      const proof = election.holder && election.event && catalogueProof(election.holder, election.event, view.terminal);
      return { view, proof };
    },
  };
}

function readConductor(opts: ConductorForOptions, { sweep }: { sweep: boolean }) {
  return electConductor(opts, presenceSnapshot(opts, sweep), !sweep);
}

function presenceSnapshot(opts: Pick<ConductorForOptions, "root" | "expiryMs" | "now" | "bootId" | "bootTimeMs">, sweep: boolean) {
  const { root, expiryMs, now, bootId, bootTimeMs } = opts;
  return listPresence(root, {
    sweep,
    ...(expiryMs !== undefined ? { expiryMs } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(bootId !== undefined ? { bootId } : {}),
    ...(bootTimeMs !== undefined ? { bootTimeMs } : {})
  });
}

/** Reuse the Git identity of each folder within one snapshot. */
export function conductorBindings() {
  const bindings = new Map<string, LocalRepoBinding | undefined>();
  let machineId: string | undefined;
  return (path: string): LocalRepoBinding | undefined => {
    const key = safeRealpath(path) ?? path;
    if (!bindings.has(key)) bindings.set(key, resolveLocalRepoBinding(key, machineId ??= readTrustMachineId() ?? ""));
    return bindings.get(key);
  };
}

function registrySnapshot(root: string) {
  let store: LocalStore | undefined;
  return () => store ??= createLocalStore({
    root, initialize: false, readOnly: true, registrySnapshot: true,
    allowVersionMismatch: true, disableConsentHistoryMaintenance: true,
  });
}

function electConductor(opts: ConductorForOptions, sessions: readonly H2ASession[], readOnly: boolean,
  context = { resolveBinding: conductorBindings(), getStore: registrySnapshot(opts.root), readJournal: () => claimJournal(opts.root) },
  catalogue?: { readonly previous?: CatalogueSeatProof }): ConductorElection {
  const { root, now, bootId, bootTimeMs } = opts;
  const { resolveBinding, getStore, readJournal } = context;
  const targetId = canonicalAddress(opts.workspaceId);
  const empty = { workspaceId: targetId, conductor: null, claimedBy: null, candidates: [], live: false };
  const durable = isDurableWorkspaceId(targetId);
  const local = sessions.filter(s => s.mirroredAt === undefined && s.workspace?.id && canonicalAddress(s.workspace.id) === targetId && liveOwner(s, bootId, bootTimeMs, readOnly));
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

  const viewRegistry = readOnly ? { getStore } : {};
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
    const { events, revision, cutoff } = readJournal();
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
    const grantInput = {
      root, events, workspaceId: targetId, legacyIds: aliases, gitCommonDir: common,
      inWorkspace, now: now ?? Date.now(), cutoffLineCount, ...viewRegistry
    };
    const grantEval = resolveActiveOperatorGrant(grantInput);
    if (grantEval.error) return { ...snapshot, reason: grantEval.error };
    const grantResult = () => ({
      ...snapshot,
      conductor: grantEval.grant!.grantee.instance,
      holder: grantEval.holder,
      event: grantEval.grant,
      claimedBy: null,
      assurance: "operator-grant" as const,
      providerVerified: false,
      grantId: grantEval.grant!.decisionId,
      grantedBy: grantEval.grant!.grantor.instance,
      expiresAt: grantEval.grant!.expiresAt
    });
    if (standing.length > 1) {
      if (grantEval.grant && allStandingLegacy && standing.every(c => grantEval.grant!.at > c.at)) return grantResult();
      if (catalogue && !grantEval.grant && !grantEval.bindingMismatch) {
        const active = standing.filter(c => {
          const event = events[findClaimIndex(c)];
          return inWorkspace.some(s => canonicalAddress(s.instance) === canonicalAddress(c.instance)) ||
            !isProvenDead(event);
        });
        if (active.length === 1) {
          const event = events[findClaimIndex(active[0]!)];
          const holder = recoverClaim(event, inWorkspace, catalogue.previous);
          if (holder) return { ...snapshot, conductor: holder.instance, holder, event };
        }
      }
      return { ...snapshot, reason: "multiple-claims-reconciliation-required" };
    }
    if (claim && grantEval.grant) {
      if (allStandingLegacy && grantEval.grant.at > claim.at) return grantResult();
      return { ...snapshot, reason: "multiple-claims-reconciliation-required" };
    }
    if (!claim) {
      if (grantEval.grant) return grantResult();
      if (catalogue && grantEval.reconnectGrant) {
        const event = grantEval.reconnectGrant;
        const holder = sameSeatedTool(event, event.grantee!.instance, inWorkspace, catalogue.previous);
        if (holder) return { ...snapshot, conductor: holder.instance, holder, event };
      }
      if (catalogue && !grantEval.bindingMismatch) {
        let last: (typeof events)[number] | undefined;
        for (let index = events.length - 1; index >= 0; --index) {
          const event = events[index]!;
          if (event.type === "cutoff" || !scopeIds.has(canonicalAddress(event.workspaceId)) ||
              !rowMatchesGitCommonDir(event, index, common, cutoffLineCount)) continue;
          last = event;
          break;
        }
        const expiry = last?.type === "grant" && last.expiresAt ? Date.parse(last.expiresAt) : Infinity;
        if (expiry <= grantInput.now) {
          const previous = resolveActiveOperatorGrant({ ...grantInput, now: expiry - 1 });
          const holder = previous.holder;
          if (previous.grant?.decisionId === last?.decisionId && holder && Date.parse(holder.startedAt) < expiry &&
              toolProcess(holder)) return { ...snapshot, conductor: holder.instance, holder, event: last };
          if (last && previous.reconnectGrant?.decisionId === last.decisionId) {
            const holder = sameSeatedTool(last, last.grantee!.instance, inWorkspace, catalogue.previous);
            if (holder) return { ...snapshot, conductor: holder.instance, holder, event: last };
          }
        }
      }
      return grantEval.bindingMismatch ? { ...snapshot, reason: "operator-grant-binding-mismatch" } : snapshot;
    }
    const eventIndex = findClaimIndex(claim);
    const event = eventIndex >= 0 ? events[eventIndex] : undefined;
    const isLegacy = event !== undefined && isQualifiedLegacyClaim(event, eventIndex, cutoff);
    const matches = inWorkspace.filter(s => canonicalAddress(s.instance) === canonicalAddress(claim.instance));
    if (catalogue && event && !isLegacy) {
      const holder = sameSeatedTool(event, claim.instance, inWorkspace, catalogue.previous);
      if (holder) return { ...snapshot, conductor: claim.instance, claimedBy: claim.instance, holder, event };
    }
    if (matches.length !== 1 || (event?.sessionId && event.sessionId !== matches[0].sessionId)) return { ...snapshot, reason: "claim-dormant" };
    if (isLegacy) {
      return {
        ...snapshot,
        conductor: claim.instance,
        holder: matches[0], event,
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
    return { ...snapshot, conductor: claim.instance, claimedBy: claim.instance, holder, event };
  } catch { return { ...result, reason: "claim-journal-reconciliation-required" }; }
}

function toolProcess(holder: H2ASession) {
  if (!holder.pid || holder.bootId !== readKernelBootId()) return;
  const pid = holder.launchContext?.nativePty?.cliPid ?? hostParent(holder.pid)?.pid;
  if (!pid || pid <= 1 || pid === holder.pid) return;
  const owner = readProcFrame(holder.pid, true);
  const tool = readProcFrame(pid, true);
  if (owner && tool && (holder.startTime === undefined || holder.startTime === owner.startTime) &&
      tool.startTime <= owner.startTime) return { pid, startTime: tool.startTime, ppid: tool.ppid };
}

function catalogueProof(holder: H2ASession, event: ConductorClaimEvent, terminal?: string): CatalogueSeatProof | undefined {
  const tool = toolProcess(holder);
  if (!terminal || !tool) return;
  const toolTerminal = keeperTerminal({ ...holder, pid: tool.pid, startTime: tool.startTime });
  if ("terminal" in toolTerminal && toolTerminal.terminal === terminal)
    return { seat: JSON.stringify(event), instance: canonicalAddress(holder.instance), terminal, tool };
}

function sameSeatedTool(event: ConductorClaimEvent, instance: string, sessions: readonly H2ASession[], previous?: CatalogueSeatProof) {
  if (!previous || previous.seat !== JSON.stringify(event) || previous.instance !== canonicalAddress(instance)) return;
  const matches = sessions.filter(s => canonicalAddress(s.instance) === previous.instance);
  if (matches.length !== 1) return;
  const holder = matches[0]!;
  const terminal = keeperTerminal(holder);
  const proof = "terminal" in terminal && catalogueProof(holder, event, terminal.terminal);
  if (proof && proof.terminal === previous.terminal && proof.tool.pid === previous.tool.pid &&
      proof.tool.startTime === previous.tool.startTime) return holder;
}

type ClaimEvidence = { agentProcessIdentity?: Record<string, unknown> };
function isProvenDead(event?: ConductorClaimEvent): boolean {
  const proof = proveClaimHolderDeath(event?.providerEvidence as ClaimEvidence | undefined);
  return proof !== "unknown" && proof !== "alive";
}

function recoverClaim(event: ConductorClaimEvent | undefined, sessions: readonly H2ASession[], previous?: CatalogueSeatProof) {
  if (!event?.instance || !event.providerEvidence) return;
  const recovered = sameSeatedTool(event, event.instance, sessions, previous);
  if (recovered) return recovered;
  const matches = sessions.filter(s => canonicalAddress(s.instance) === canonicalAddress(event.instance!));
  if (matches.length !== 1) return;
  const holder = matches[0]!;
  if (holder.sessionId !== event.sessionId || holder.providerTransport !== "stdio" ||
      JSON.stringify(holder.providerEvidence) !== JSON.stringify(event.providerEvidence)) return;
  const tool = toolProcess(holder);
  const recorded = (event.providerEvidence as ClaimEvidence).agentProcessIdentity;
  if (tool && recorded?.bootId === holder.bootId && recorded.pid === tool.pid && recorded.startTime === tool.startTime) return holder;
}
