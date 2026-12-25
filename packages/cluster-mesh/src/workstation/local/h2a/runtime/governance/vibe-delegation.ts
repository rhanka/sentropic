import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import { effectiveOrgInstances } from "../../org.js";
import { canonicalAddress, listPresence } from "../local-files/index.js";
import { launchedSession, launchedTerminal, localSessionOwner } from "../local-files/presence.js";
import { createLocalStore } from "../local-files/store.js";
import { readTrustMachineId, resolveLocalRepoBinding } from "../onboarding-core.js";
import type { H2ASession } from "../../session.js";
import { conductorFor, conductorRootForPath, isDurableWorkspaceId, verifiedConductorRoot, type ConductorForOptions } from "./conductor.js";
// Golden rule: the core CLI (help, focus build/serve help, tarball install)
// must load with the runtime peer absent, so `@sentropic/h2a-runtime` is
// loaded by dynamic `import()` at the single call site below, never
// statically here — and never by `createRequire`, which cannot resolve the
// peer's ESM-only export map ("No exports main defined") while `import`
// can (same lazy pattern as `h2a_workspace_lanes` in `mcp/server.ts`).

const REFUSAL = "Vibe headless requires a live conductor or swarm (CONTROL) authorized in the target workspace";

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function safeRealpath(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

function isStrictAncestor(ancestor: string, target: string): boolean {
  if (ancestor === target) return false;
  return target.startsWith(ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`);
}

function resolvedHome(): string | null {
  try {
    const raw = homedir();
    return raw ? (safeRealpath(raw) ?? resolve(raw)) : null;
  } catch { return null; }
}

function isAllowedAncestor(workspace: string, main: string, home: string | null): boolean {
  if (!workspace || workspace === "/" || workspace === parse(workspace).root) return false;
  if (!home || workspace === home || isStrictAncestor(workspace, home)) return false;
  return isStrictAncestor(workspace, main);
}

export function hasCloserConductor(
  root: string,
  live: readonly H2ASession[],
  ancestor: string,
  main: string,
  caller: string,
  options?: Pick<ConductorForOptions, "gitCommonDir" | "now" | "bootId" | "bootTimeMs">,
): boolean {
  const checked = new Set<string>();
  const canonicalCaller = canonicalAddress(caller);
  for (const session of live) {
    if (session.mirroredAt !== undefined || !session.workspace?.path || !session.workspace?.id) continue;
    const path = safeRealpath(session.workspace.path);
    if (!path || !isStrictAncestor(ancestor, path)) continue;
    if (path !== main && !isStrictAncestor(path, main)) continue;
    const workspaceId = canonicalAddress(session.workspace.id);
    const workspacePath = conductorRootForPath(workspaceId, path);
    // A linked or unverified folder identifies no nearer seat. Keep conflicts at verified roots blocking.
    if (!workspacePath && isDurableWorkspaceId(workspaceId)) continue;
    const key = JSON.stringify([workspaceId, workspacePath ?? path]);
    if (checked.has(key)) continue;
    checked.add(key);
    const { conductor, reason } = conductorFor({ root, workspaceId, workspacePath, ...options });
    if (reason !== undefined || (conductor !== null && canonicalAddress(conductor) !== canonicalCaller)) return true;
  }
  return false;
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
  const home = resolvedHome();
  const live = listPresence(root, { sweep: false });
  const machineId = readTrustMachineId() ?? "";
  const target = resolveLocalRepoBinding(targetMain, machineId);
  if (!target && hasGitEntry(targetMain)) {
    throw new Error("Vibe headless cannot identify the target Git clone. Check that Git works in the target folder.");
  }
  const candidates = live.flatMap(session => {
    if (!session.workspace?.path || !ownsSession(session, live)) return [];
    const path = safeRealpath(session.workspace.path);
    if (!path) return [];
    const exact = path === targetLane || path === targetMain;
    if (!exact && !isAllowedAncestor(path, targetMain, home)) return [];
    const binding = path === targetMain ? target : resolveLocalRepoBinding(path, machineId);
    // A nested copy has its own seat even when nobody has opened it yet.
    if (!exact && target && binding && target.repoWorkspaceId === binding.repoWorkspaceId &&
        target.gitCommonDir !== binding.gitCommonDir) return [];
    return [{ session, path, exact, binding: exact || target ? binding : undefined }];
  });
  // A launched session owns two identities (its reader and its agent's MCP
  // server); the seat may be held by either. Distinct identities that one
  // launch does not bind are an ambiguous caller.
  const launches = candidates.map(candidate => ({ ...candidate, rows: launchedSession(live, candidate.session) }));
  const instances = new Set(candidates.map(({ session }) => canonicalAddress(session.instance)));
  if (instances.size === 0 || (instances.size > 1 && !launches.some(({ rows }) => {
    const bound = new Set(rows.map(row => canonicalAddress(row.instance)));
    return [...instances].every(instance => bound.has(instance));
  }))) throw new Error(REFUSAL);
  const authorized = launches.flatMap(({ rows, path, exact, binding }) => rows.map(session => ({ session, path, exact, binding })))
    .filter(({ session, path, exact }) =>
      exact || !hasCloserConductor(root, live, path, targetMain, session.instance));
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
  let canonical: string;
  try { canonical = realpathSync(lane); } catch { return []; }
  return listPresence(root, { sweep: false }).filter(session => {
    if (!session.workspace?.path) return false;
    try { if (realpathSync(session.workspace.path) !== canonical) return false; } catch { return false; }
    if (session.mirroredAt !== undefined) return false;
    return session.pid === undefined || processAlive(session.pid);
  }).map(session => session.sessionId);
}

export function authorizeMcpVibeDelegation(root: string, lane: string, main: string, caller?: {
  delegatorInstance: string;
  delegatorTmuxSession: string;
}): void {
  if (!caller) throw new Error(REFUSAL);
  checkDelegation(root, lane, main, (session, live) => session.mirroredAt === undefined &&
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
