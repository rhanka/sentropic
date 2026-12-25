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
const UNKNOWN_CLONE = "Vibe headless cannot identify the target Git clone";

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

function* gitRoots(path: string, stop?: string) {
  for (let dir = resolve(path); dir !== stop; dir = dirname(dir)) {
    try {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) yield dir;
    } catch (error) { throw new Error(`Git lookup failed in ${dir}: ${error}`); }
    if (dir === dirname(dir)) return;
  }
}

function bindingAt(path: string, machine: string) {
  let reason = "unresolved Git identity";
  const binding = resolveLocalRepoBinding(path, machine, process.env, detail => { reason = detail; });
  if (!binding && !gitRoots(path).next().done) throw new Error(`${UNKNOWN_CLONE} at ${path}: ${reason}`);
  return binding;
}

// A linked checkout can have a different root commit from its main worktree.
function delegationTarget(main: string, machine = readTrustMachineId() ?? "") {
  const target = bindingAt(main, machine);
  const owner = target && target.repoMainRoot !== main ? bindingAt(target.repoMainRoot, machine) : target;
  if (target && (!owner || owner.isLinkedWorktree || owner.repoMainRoot !== target.repoMainRoot ||
      owner.gitCommonDir !== target.gitCommonDir)) throw new Error(`${UNKNOWN_CLONE} at ${main}: inconsistent Git roots`);
  return { main, owner, target, machine };
}

export function hasCloserConductor(
  root: string, live: readonly H2ASession[], ancestor: string,
  destination: string | ReturnType<typeof delegationTarget>, caller?: string,
  options?: Pick<ConductorForOptions, "gitCommonDir" | "now" | "bootId" | "bootTimeMs">,
  source?: ReturnType<typeof bindingAt>,
): boolean {
  const { main, owner, machine } = typeof destination === "string" ? delegationTarget(destination) : destination;
  if (owner?.repoMainRoot === ancestor) return false;
  const blocks = (workspaceId: string, workspacePath?: string) => {
    const { conductor, reason } = conductorFor({ root, workspaceId, workspacePath, ...options });
    if (workspacePath && reason === "claim-clone-ambiguous" && !options) throw new Error(`Git lookup failed in ${workspacePath}: ${reason}`);
    return reason !== undefined || (conductor !== null && (!caller || canonicalAddress(conductor) !== canonicalAddress(caller)));
  };
  const legacyBlocks = (at?: string) => live.some(({ mirroredAt, workspace }) => {
    if (mirroredAt !== undefined || !workspace?.path || !workspace.id || isDurableWorkspaceId(workspace.id)) return false;
    const path = safeRealpath(workspace.path);
    return path && path !== ancestor && (at ? path === at : pathWithin(ancestor, path) && pathWithin(path, main)) && blocks(workspace.id);
  });
  if (!owner) return legacyBlocks();
  const occupied = (repo: NonNullable<typeof owner>) => blocks(repo.workspaceId, repo.repoMainRoot) || legacyBlocks(repo.repoMainRoot);
  if (occupied(owner)) return true;
  if (!pathWithin(ancestor, main)) return false;
  // Skip the target checkout. A vacant repository grants no authority.
  const roots = gitRoots(main, ancestor);
  roots.next();
  for (const path of roots) {
    const enclosing = delegationTarget(path, machine).owner;
    if (!enclosing) throw new Error(`${UNKNOWN_CLONE} at ${path}`);
    if (enclosing.repoMainRoot === ancestor || enclosing.gitCommonDir === source?.gitCommonDir) return false;
    if (enclosing.workspaceId === source?.repoWorkspaceId) return true;
    if (occupied(enclosing)) return true;
  }
  return false;
}

/** True when `instance` holds org role CONTROL (registered or org-membership grant). */
export function hasControlRole(store: ReturnType<typeof createLocalStore>, instance: string): boolean {
  const canonical = canonicalAddress(instance);
  return effectiveOrgInstances(store.listInstances(), store.listOrgMembership()).some(entry =>
    canonicalAddress(entry.instance) === canonical && entry.roles.includes("CONTROL"));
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
    const binding = path === owner?.repoMainRoot ? owner : path === targetMain ? target : bindingAt(path, machine);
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
    .filter(session => local || !hasCloserConductor(root, live, path, destination, owner ? undefined : session.instance, undefined, binding))
    .map(session => ({ session, path, binding })));
  if (authorized.length === 0) throw new Error(REFUSAL);
  if (authorized.some(({ session, path, binding }) => {
    const workspaceId = canonicalAddress(session.workspace!.id);
    const workspacePath = verifiedConductorRoot(workspaceId, binding);
    if (isDurableWorkspaceId(workspaceId) && path !== workspacePath) return false;
    const { conductor: elected, reason } = conductorFor({ root, workspaceId, workspacePath });
    if (reason === "claim-clone-ambiguous") throw new Error(`Git lookup failed in ${path}: ${reason}`);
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

/** Check headless Vibe authorization before creating any launch state. */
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
