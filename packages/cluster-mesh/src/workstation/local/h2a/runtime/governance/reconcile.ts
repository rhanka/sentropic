import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { canonicalAddress } from "../local-files/paths.js";
import { withGovernanceLock } from "../local-files/presence.js";
import { withLockSync } from "../local-files/locks.js";
import { observeProcess, ownerLiveness } from "../handover/admission.js";
import { readProcessFrame } from "../handover/proc-identity.js";
import { GOVERNANCE_MUTATION_LOCK_WAIT_MS, withWriterMutation } from "../handover/mutation.js";
import { appendDurable } from "../identity/durable.js";
import { readTrustMachineId, resolveLocalRepoBinding, safeRealpath } from "../onboarding-core.js";
import { claimJournal, foldActiveClaims, isPreCutoffRow, normalizeGitCommonDir, RECONCILE_SWITCH_PREFIX, rowMatchesGitCommonDir } from "./claims.js";

/**
 * Operator dead-claim reconciliation (claim-central increment 2). Releases a
 * standing claim ONLY when the holder's recorded provider evidence proves
 * death, reusing ownerLiveness's kernel primitives (classifyDurableProcFrame
 * + observeProcess on /proc, never HTTP): stale boot id, established
 * /proc/<pid> absence, or a recycled pid (start time changed) are dead; a
 * matching live pid is ALIVE (refused); anything unreadable, foreign, or a
 * legacy claim without provider evidence is UNKNOWN (refused, fail closed).
 * The release is one hash-chained version:1 event under the
 * writer/governance/registry locks, fenced on the journal revision and event
 * order. It never overwrites a live claimant and never bypasses
 * directProvider on the subsequent claim (#1098 intent intact).
 */

export type ReconcileDeathProof = "pid-gone" | "start-time-changed" | "stale-boot";

export interface ReconcileDeadClaimInput {
  readonly root: string;
  readonly workspaceId: string;
  readonly workspacePath?: string;
  readonly instance: string;
  readonly actor: string;
  readonly now?: () => string;
  /** Test seam: runs after the initial journal read, before the locked write. */
  readonly beforeAppend?: () => void;
}

export interface ReconcileDeadClaimResult {
  readonly released: boolean;
  readonly error?: string;
  readonly proof?: ReconcileDeathProof;
  readonly decisionId?: string;
  readonly revision?: string;
}

/** Proof of death for one recorded provider identity; "unknown" when unprovable. */
export function proveClaimHolderDeath(evidence: { agentProcessIdentity?: Record<string, unknown> } | undefined,
  current: ReturnType<typeof readProcessFrame> = readProcessFrame(),
  observe: (pid: number) => ReturnType<typeof observeProcess> = observeProcess
): ReconcileDeathProof | "alive" | "unknown" {
  const recorded = evidence?.agentProcessIdentity;
  if (!recorded || typeof recorded.pid !== "number" || typeof recorded.startTime !== "number") return "unknown";
  // Capture the kernel observation ownerLiveness relies on so the proof label
  // reuses it instead of re-reading /proc (a second read could race and
  // mislabel the proof; death itself is already proven by the first read).
  let observed: ReturnType<typeof observeProcess> | undefined;
  const verdict = ownerLiveness({ processIdentity: recorded }, current, (pid) => (observed = observe(pid)));
  if (verdict !== "dead") return verdict;
  return recorded.bootId !== current.bootId ? "stale-boot"
    : observed?.absent ? "pid-gone" : "start-time-changed";
}

export function reconcileDeadConductorClaim(input: ReconcileDeadClaimInput): ReconcileDeadClaimResult {
  const refuse = (error: string): ReconcileDeadClaimResult => ({ released: false, error });
  const canonical = safeRealpath(input.root);
  if (!canonical) return refuse("claim-journal-unavailable");
  const machineId = readTrustMachineId();
  const binding = input.workspacePath && machineId
    ? resolveLocalRepoBinding(input.workspacePath, machineId) : undefined;
  if (binding && (binding.isLinkedWorktree || binding.targetReal !== binding.repoMainRoot)) return refuse("trust-not-main-root");
  const matchesBinding = binding && (
    canonicalAddress(binding.workspaceId) === canonicalAddress(input.workspaceId) ||
    canonicalAddress(binding.legacyWorkspaceId) === canonicalAddress(input.workspaceId)
  );
  if ((input.workspacePath && !binding) || (binding && !matchesBinding)) {
    return refuse("claim-clone-ambiguous");
  }
  const workspaceId = binding?.workspaceId ?? input.workspaceId;
  const gitCommonDir = binding?.gitCommonDir;
  const instance = canonicalAddress(input.instance);
  let journal: ReturnType<typeof claimJournal>;
  try { journal = claimJournal(canonical); } catch { return refuse("claim-journal-reconciliation-required"); }
  // Without a workspacePath binding the workspaceId alone cannot prove the
  // clone: refuse when its events span several git common dirs (the same
  // claim-clone-ambiguous rule conductorFor applies, conductor.ts). A pre-cutoff
  // row WITHOUT gitCommonDir is scope-wildcard (rc.8->rc.14 restart); a
  // pre-cutoff row WITH an explicit gitCommonDir keeps strict clone isolation
  // and counts toward the ambiguity check.
  if (!binding) {
    const cutoffLineCount = journal.cutoff?.lineCount;
    const dirs = new Set(journal.events
      .filter((e, idx) => {
        if (canonicalAddress(e.workspaceId) !== canonicalAddress(workspaceId)) return false;
        const evDir = normalizeGitCommonDir(e.gitCommonDir);
        if (isPreCutoffRow(idx, cutoffLineCount)) return evDir !== undefined;
        return true;
      })
      .map(e => normalizeGitCommonDir(e.gitCommonDir)));
    if (dirs.size > 1) return refuse("claim-clone-ambiguous");
  }
  let standing: ReturnType<typeof foldActiveClaims>;
  try {
    standing = foldActiveClaims(journal.events, workspaceId,
      binding ? [binding.legacyWorkspaceId] : [],
      gitCommonDir ? { gitCommonDir, cutoffLineCount: journal.cutoff?.lineCount } : {});
  } catch { return refuse("claim-journal-reconciliation-required"); }
  if (standing.length > 1) return refuse("multiple-claims-reconciliation-required");
  const claim = standing.find(c => canonicalAddress(c.instance) === instance);
  if (!claim) return refuse("no-standing-claim");
  const event = journal.events.find((e, idx) => e.at === claim.at && e.type === "claim" && e.instance !== undefined
    && canonicalAddress(e.instance) === instance
    && rowMatchesGitCommonDir(e, idx, gitCommonDir, journal.cutoff?.lineCount));
  if (!event) return refuse("no-standing-claim");
  // A legacy claim without evidence is unprovable: fail closed, never invent death.
  const proof = proveClaimHolderDeath(event.providerEvidence as { agentProcessIdentity?: Record<string, unknown> } | undefined);
  if (proof === "alive") return refuse("conductor-claim-live");
  if (proof === "unknown") return refuse("conductor-claim-liveness-unknown");
  input.beforeAppend?.();
  const at = (input.now ?? (() => new Date().toISOString()))();
  const decisionId = randomUUID();
  try {
    withWriterMutation(canonical, "governance", () => withGovernanceLock(canonical, () =>
      withLockSync(join(canonical, "registry", ".lock"), () => {
        const fresh = claimJournal(canonical);
        if (fresh.revision !== journal.revision) throw new Error("claim-revision-changed");
        const scopeIds = [workspaceId, ...(binding ? [binding.legacyWorkspaceId] : [])].map(canonicalAddress);
        const last = fresh.events.filter(e => e.instance !== undefined && canonicalAddress(e.instance) === instance
          && scopeIds.includes(canonicalAddress(e.workspaceId))).at(-1);
        if (last && at <= last.at) throw new Error("claim-order-ambiguous");
        const common = normalizeGitCommonDir(event.gitCommonDir) ?? gitCommonDir;
        const sessionId = (event as { sessionId?: string }).sessionId;
        if (!common || !sessionId) throw new Error("claim-clone-unknown");
        const row = {
          version: 1, revision: fresh.revision, decisionId, type: "release",
          workspaceId: event.workspaceId, gitCommonDir: common, instance: event.instance,
          at, sessionId, receiver: input.actor, switchId: `${RECONCILE_SWITCH_PREFIX}${decisionId}`
        };
        appendDurable(fresh.file, JSON.stringify(row) + "\n", () => claimJournal(canonical).revision === fresh.revision);
      }, { timeoutMs: 0 })), { bothLocks: true, timeoutMs: GOVERNANCE_MUTATION_LOCK_WAIT_MS });
  } catch (error) {
    const message = (error as Error).message;
    // An uninitialized store (missing registry/ lock dir) is unavailable, not
    // a torn journal needing reconciliation (review m-5).
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return refuse("claim-journal-unavailable");
    return refuse(["claim-revision-changed", "claim-order-ambiguous", "claim-clone-unknown"].includes(message)
      ? message : "claim-journal-reconciliation-required");
  }
  let revision: string | undefined;
  try { revision = claimJournal(canonical).revision; } catch { revision = undefined; }
  return { released: true, proof, decisionId, revision };
}
