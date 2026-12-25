import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { effectiveOrgInstances } from "../../org.js";
import { canonicalAddress, listPresence } from "../local-files/index.js";
import { launchedSession, launchedTerminal, localSessionOwner } from "../local-files/presence.js";
import { createLocalStore } from "../local-files/store.js";
import { readTrustMachineId, resolveLocalRepoBinding, safeRealpath } from "../onboarding-core.js";
import { pathWithin } from "../scoped-temp.mjs";
import type { H2ASession } from "../../session.js";
import { conductorFor, isDurableWorkspaceId, verifiedConductorRoot, type ConductorForOptions } from "./conductor.js";
// Golden rule: the core CLI (help, focus build/serve help, tarball install)
// must load with the runtime peer absent, so `@sentropic/h2a-runtime` is
// loaded by dynamic `import()` at the single call site below, never
// statically here — and never by `createRequire`, which cannot resolve the
// peer's ESM-only export map ("No exports main defined") while `import`
// can (same lazy pattern as `h2a_workspace_lanes` in `mcp/server.ts`).

const REFUSAL = "Vibe headless requires a live conductor or swarm (CONTROL) authorized in the target workspace";
const UNKNOWN_CLONE = "Vibe headless cannot identify the target Git clone. Check Git in the target folder and its main worktree.";

function liveSession({ pid, mirroredAt }: H2ASession): boolean {
  if (mirroredAt !== undefined) return false;
  if (pid === undefined) return true;
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function isAllowedAncestor(path: string, main: string): boolean {
  try {
    const home = homedir();
    return !!home && dirname(path) !== path && !pathWithin(path, safeRealpath(home) ?? home) && pathWithin(path, main);
  } catch { return false; }
}

// The linked checkout can have a different root commit from its main worktree.
function delegationTarget(main: string) {
  const machine = readTrustMachineId() ?? "";
  const target = resolveLocalRepoBinding(main, machine);
  const owner = target && target.repoMainRoot !== main ? resolveLocalRepoBinding(target.repoMainRoot, machine) : target;
  if (!target && hasGitEntry(main)) throw new Error(UNKNOWN_CLONE);
  if (target && (!owner || owner.isLinkedWorktree || owner.repoMainRoot !== target.repoMainRoot ||
      owner.gitCommonDir !== target.gitCommonDir)) throw new Error(UNKNOWN_CLONE);
  return { main, owner, target, machine };
}

export function hasCloserConductor(
  root: string, live: readonly H2ASession[], ancestor: string,
  destination: string | ReturnType<typeof delegationTarget>, caller?: string,
  options?: Pick<ConductorForOptions, "gitCommonDir" | "now" | "bootId" | "bootTimeMs">,
): boolean {
  const { main, owner } = typeof destination === "string" ? delegationTarget(destination) : destination;
  if (owner?.repoMainRoot === ancestor) return false;
  const blocks = (workspaceId: string, workspacePath?: string) => {
    const { conductor, reason } = conductorFor({ root, workspaceId, workspacePath, ...options });
    if (workspacePath && reason === "claim-clone-ambiguous" && !options) throw new Error(UNKNOWN_CLONE);
    return reason !== undefined || (conductor !== null && (!caller || canonicalAddress(conductor) !== canonicalAddress(caller)));
  };
  if (owner && blocks(owner.workspaceId, owner.repoMainRoot)) return true;
  // Legacy seats have only a presence path. Outside Git, retain the ancestor boundary.
  return live.some(({ mirroredAt, workspace }) => {
    if (mirroredAt !== undefined || !workspace?.path || !workspace.id || isDurableWorkspaceId(workspace.id)) return false;
    const path = safeRealpath(workspace.path);
    if (!path || path === ancestor) return false;
    return (owner ? path === owner.repoMainRoot : pathWithin(ancestor, path) && pathWithin(path, main)) && blocks(workspace.id);
  });
}

/** True when `instance` holds org role CONTROL (registered or org-membership grant). */
export function hasControlRole(store: ReturnType<typeof createLocalStore>, instance: string): boolean {
  const canonical = canonicalAddress(instance);
  return effectiveOrgInstances(store.listInstances(), store.listOrgMembership()).some(entry =>
    canonicalAddress(entry.instance) === canonical && entry.roles.includes("CONTROL"));
}

function hasGitEntry(path: string): boolean {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    try {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return true;
    } catch { return true; } // An inaccessible directory cannot prove absence.
    if (dir === dirname(dir)) return false;
  }
}

function checkDelegation(
  root: string, lane: string, main: string,
  ownsSession: (session: H2ASession, live: readonly H2ASession[]) => boolean,
): void {
  const targetLane = safeRealpath(lane) ?? resolve(lane);
  const targetMain = safeRealpath(main) ?? resolve(main);
  const live = listPresence(root, { sweep: false }).filter(liveSession);
  const destination = delegationTarget(targetMain);
  const { owner, target, machine } = destination;
  const launches = live.flatMap(session => {
    if (!session.workspace?.path || !ownsSession(session, live)) return [];
    const path = safeRealpath(session.workspace.path);
    if (!path) return [];
    const exact = path === targetLane || path === targetMain;
    if (!exact && !isAllowedAncestor(path, targetMain)) return [];
    const binding = path === owner?.repoMainRoot ? owner : path === targetMain ? target : resolveLocalRepoBinding(path, machine);
    const local = owner ? binding?.gitCommonDir === owner.gitCommonDir : exact;
    // A nested copy has its own seat even when nobody has opened it yet.
    if (!local && owner && binding?.repoWorkspaceId === owner.workspaceId) return [];
    return [{ session, path, local, binding: exact || target ? binding : undefined, rows: launchedSession(live, session) }];
  });
  // A launched session owns two identities (its reader and its agent's MCP
  // server); the seat may be held by either. Distinct identities that one
  // launch does not bind are an ambiguous caller.
  const instances = new Set(launches.map(({ session }) => canonicalAddress(session.instance)));
  if (instances.size === 0 || (instances.size > 1 && !launches.some(({ rows }) => {
    const bound = new Set(rows.map(row => canonicalAddress(row.instance)));
    return [...instances].every(instance => bound.has(instance));
  }))) throw new Error(REFUSAL);
  const authorized = launches.flatMap(({ rows, path, binding, local }) => rows
    .filter(session => local || !hasCloserConductor(root, live, path, destination, owner ? undefined : session.instance))
    .map(session => ({ session, path, binding })));
  if (authorized.length === 0) throw new Error(REFUSAL);
  if (authorized.some(({ session, path, binding }) => {
    const workspaceId = canonicalAddress(session.workspace!.id);
    const workspacePath = verifiedConductorRoot(workspaceId, binding);
    if (isDurableWorkspaceId(workspaceId) && path !== workspacePath) return false;
    const elected = conductorFor({ root, workspaceId, workspacePath }).conductor;
    return elected !== null && canonicalAddress(elected) === canonicalAddress(session.instance);
  })) return;
  // CONTROL is the registered swarm role used by the central MCP policy.
  const store = createLocalStore({ root, allowVersionMismatch: true, initialize: false, disableConsentHistoryMaintenance: true });
  if (!authorized.some(({ session }) => hasControlRole(store, session.instance))) throw new Error(REFUSAL);
}

/**
 * Sessions already living in the lane. A headless run is dispatched to a whole
 * worktree, so an interactive session there is an occupant the reservation must
 * refuse: two Vibe processes would otherwise share one `.tmp` and one run tree.
 */
export function liveWorkspaceSessions(root: string, lane: string): readonly string[] {
  const canonical = safeRealpath(lane);
  if (!canonical) return [];
  return listPresence(root, { sweep: false }).filter(liveSession)
    .filter(s => s.workspace?.path && safeRealpath(s.workspace.path) === canonical).map(s => s.sessionId);
}

export function authorizeMcpVibeDelegation(root: string, lane: string, main: string, caller?: {
  delegatorInstance: string;
  delegatorTmuxSession: string;
}): void {
  if (!caller) throw new Error(REFUSAL);
  checkDelegation(root, lane, main, (session, live) =>
    canonicalAddress(session.instance) === canonicalAddress(caller.delegatorInstance) &&
    launchedTerminal(live, session) === caller.delegatorTmuxSession);
}

export function authorizeCliVibeDelegation(lane: string, main: string): void {
  const root = process.env.H2A_ROOT || join(homedir(), "h2a-workspace", ".h2a");
  checkDelegation(root, lane, main, localSessionOwner(process.env));
}

/**
 * Answer the delegation verdict for `h2a_run` BEFORE any launch bookkeeping.
 *
 * The launcher used to answer a name conflict first, so a refusing delegation
 * surfaced behind a `launch_arguments_conflict` naming neither the conductor nor
 * the real blocker. This preflight performs the same computation the launch
 * does — the same workspace-lane derivation and the same check — and creates
 * nothing, so a refusal leaves no run directory, no reservation and no memo.
 *
 * Only headless Vibe runs are authorized; every other profile passes through
 * unchanged (the launch owns that decision).
 */
export async function preflightMcpRunAuthorization(root: string, request: {
  readonly profile?: string;
  readonly headless?: boolean;
  readonly workspace: string;
  readonly delegation?: { delegatorInstance: string; delegatorTmuxSession: string } | undefined;
}): Promise<void> {
  if (request.profile !== "vibe" || !request.headless) return;
  // PORT-EDGE: inject (P8)
  const { InjectionNotRegisteredError, loadH2aRuntime } = await import("../../inject-ports.js");
  const { dedicatedRunWorktree: dedicatedWorktreeForRun } = await loadH2aRuntime();
  if (typeof dedicatedWorktreeForRun !== "function") {
    throw new InjectionNotRegisteredError("registerH2aRuntimeLoader", "dedicatedRunWorktree");
  }
  const { lane, main } = dedicatedWorktreeForRun(request.workspace);
  authorizeMcpVibeDelegation(root, lane, main, request.delegation);
}
