import { observeProcess } from "../handover/admission.js";
import { listPresence } from "../local-files/index.js";
import { hasLivePresenceOwner } from "../local-files/presence.js";
import { createLocalStore } from "../local-files/store.js";
import { safeRealpath } from "../onboarding-core.js";
import { claimJournal, foldActiveClaims, isQualifiedLegacyClaim } from "./claims.js";
import { collectLiveOperatorGrants, matchedGrantorMarkers } from "./operator-seat-grant.js";
import { proveClaimHolderDeath } from "./reconcile.js";
import {
  findStandingClaimEvent,
  matchesBindingId,
  resolveConductorGrantor,
  resolveSeatWorkspace,
  transferConductorSeat,
  type TransferConductorSeatResult
} from "./seat-conductor.js";

/** Canonical presence host per `h2a run` profile alias (mirrors LOCAL_CLI / coerceRegistryTool). */
const CONDUCTOR_HOSTS: Readonly<Record<string, string>> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  agy: "agy",
  antigravity: "agy",
  muse: "muse",
  "muse-code": "muse",
  gemini: "gemini",
  "gemini-cli": "gemini",
  vibe: "vibe",
  "mistral-vibe": "vibe"
};

export function canonicalConductorHost(profile: string): string | undefined {
  return CONDUCTOR_HOSTS[profile];
}

export interface LaunchedSessionIdentity {
  /** Registry slug of the launched session (diagnostics only; matching is by pid). */
  readonly slug?: string;
  /** Launch wrapper pid returned by the launcher. */
  readonly pid?: number;
  /** Actual agent worker pid returned by the launcher. */
  readonly workerPid?: number;
}

export interface RunConductorSeatRequest {
  readonly phase: "preflight" | "seat";
  readonly root: string;
  readonly profile: string;
  readonly cwd: string;
  readonly workspace?: string;
  /** Exact launched instance identity; required in the seat phase (no heuristic discovery). */
  readonly launched?: LaunchedSessionIdentity;
  readonly launchStartedAtMs?: number;
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface RunConductorPreflightInfo {
  /** Active grant holders the seat phase will retire; named before launch so eviction is never silent. */
  readonly evictingGrantees: ReadonlyArray<{ readonly grantId: string; readonly grantee: string }>;
}

export async function seatConductorForRun(input: RunConductorSeatRequest): Promise<TransferConductorSeatResult | RunConductorPreflightInfo | undefined> {
  const env = input.env ?? process.env;
  const markers = matchedGrantorMarkers(env);
  if (markers.length > 0) {
    throw new Error(`trust-caller-subagent-forbidden: child or background sessions cannot use --conductor (${markers.join(", ")})`);
  }
  const host = canonicalConductorHost(input.profile);
  if (!host) {
    throw new Error(`conductor-profile-unsupported: ${input.profile} sessions cannot hold a conductor seat (use an h2a agent profile such as claude, codex, agy, muse, gemini or vibe)`);
  }
  const canonical = safeRealpath(input.root);
  if (!canonical) throw new Error("claim-journal-unavailable");
  const binding = resolveSeatWorkspace({ root: canonical, workspace: input.workspace, workspacePath: input.cwd, env });
  const store = createLocalStore({ root: canonical, initialize: false });
  // Authority (CONTROL or pinned key, registered active key) is validated here,
  // before launch in preflight and before any append in the seat phase.
  const grantor = resolveConductorGrantor(canonical, store, {
    grantorInstance: env.H2A_INSTANCE, env
  });
  if (input.phase === "preflight") {
    const journal = claimJournal(canonical);
    const standing = foldActiveClaims(journal.events, binding.workspaceId, [binding.legacyWorkspaceId], {
      gitCommonDir: binding.gitCommonDir, cutoffLineCount: journal.cutoff?.lineCount
    });
    for (const c of standing) {
      const { idx, ev } = findStandingClaimEvent(journal, binding, c);
      if (ev && isQualifiedLegacyClaim(ev, idx, journal.cutoff)) continue;
      const verdict = proveClaimHolderDeath(ev?.providerEvidence as { agentProcessIdentity?: Record<string, unknown> } | undefined);
      if (verdict === "alive") throw new Error(`conductor-claim-live: standing claim held by live ${c.instance}; stop or release it first`);
      if (verdict === "unknown") throw new Error(`conductor-claim-liveness-unknown: standing claim held by ${c.instance} cannot be proven dead`);
    }
    const live = collectLiveOperatorGrants({
      events: journal.events, workspaceId: binding.workspaceId, legacyIds: [binding.legacyWorkspaceId],
      gitCommonDir: binding.gitCommonDir, store, now: Date.now(), cutoffLineCount: journal.cutoff?.lineCount
    });
    const evictingGrantees = [...live.values()].map(g => ({ grantId: g.decisionId!, grantee: g.grantee!.instance }));
    return evictingGrantees.length > 0 ? { evictingGrantees } : undefined;
  }
  const launchedPids = [input.launched?.pid, input.launched?.workerPid]
    .filter((pid): pid is number => typeof pid === "number");
  if (launchedPids.length === 0) {
    throw new Error("conductor-seat-identity-unavailable: the launched session pid was not provided; refusing heuristic seat discovery");
  }
  const waitMs = input.waitMs ?? 15_000;
  const deadline = Date.now() + waitMs;
  const pollMs = input.pollMs ?? 250;
  const hostPrefix = `${host}:`;
  while (true) {
    const matches = listPresence(canonical, { sweep: false, now: Date.now() }).filter(s => {
      if (!(s.mirroredAt === undefined && s.state === "live" && s.workspace?.path && s.workspace.id &&
        safeRealpath(s.workspace.path) === binding.repoMainRoot && matchesBindingId(binding, s.workspace.id) &&
        (s.host === host || s.instance.startsWith(hostPrefix)))) return false;
      // Exact launched identity: the session's own recorded process (presence
      // pid or provider-evidence pid) must be the pid the launcher returned.
      const evidencePid = (s.providerEvidence as { agentProcessIdentity?: { pid?: unknown } } | undefined)?.agentProcessIdentity?.pid;
      const pids = [s.pid, evidencePid].filter((pid): pid is number => typeof pid === "number");
      if (!pids.some(pid => launchedPids.includes(pid))) return false;
      return s.pid === undefined ||
        (hasLivePresenceOwner(s) && (s.startTime === undefined || observeProcess(s.pid).startTime === s.startTime));
    });
    if (matches.length > 1) {
      throw new Error(`conductor-seat-ambiguous: launched pid ${launchedPids.join("/")} matched multiple live sessions (${matches.map(m => m.instance).sort().join(", ")})`);
    }
    if (matches.length === 1) {
      return transferConductorSeat({
        root: canonical, instance: matches[0]!.instance, sessionId: matches[0]!.sessionId,
        workspace: binding.repoMainRoot, grantor, env
      });
    }
    if (Date.now() >= deadline) {
      throw new Error(`conductor-seat-timeout: launched ${input.profile} session${input.launched?.slug ? ` ${input.launched.slug}` : ""} (pid ${launchedPids.join("/")}) did not appear in ${binding.repoMainRoot} within ${waitMs}ms`);
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}
