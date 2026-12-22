import { join } from "node:path";
import { operatorKeyId, ownerOperatorKeyId, privateOperatorFile } from "../identity/operator-grant.js";
import { identityKeyPaths } from "../identity/live.js";
import { canonicalAddress, listPresence } from "../local-files/index.js";
import { createLocalStore, type LocalStore } from "../local-files/store.js";
import { readTrustMachineId, resolveLocalRepoBinding, safeRealpath, type LocalRepoBinding } from "../onboarding-core.js";
import type { H2ASendSigner } from "../send.js";
import { claimJournal, foldActiveClaims, isQualifiedLegacyClaim, rowMatchesGitCommonDir, type ConductorClaimEvent } from "./claims.js";
import { assertOperatorGrantorAuthority, collectLiveOperatorGrants, grantConductorSeat, matchedGrantorMarkers, OPERATOR_GRANTOR_PIN_FILE, preflightGrantConductorSeat, revokeConductorSeat, verifyGrantRow, verifyRevokeRow } from "./operator-seat-grant.js";
import { proveClaimHolderDeath, reconcileDeadConductorClaim, type ReconcileDeathProof } from "./reconcile.js";
import { hasControlRole } from "./vibe-delegation.js";

export const matchesBindingId = (b: LocalRepoBinding, id: string): boolean =>
  canonicalAddress(id) === canonicalAddress(b.workspaceId) || canonicalAddress(id) === canonicalAddress(b.legacyWorkspaceId);

export function findStandingClaimEvent(j: ReturnType<typeof claimJournal>, b: LocalRepoBinding, c: { instance: string; at: string }) {
  const scope = new Set([b.workspaceId, b.legacyWorkspaceId].map(canonicalAddress));
  const idx = j.events.findIndex((e, i) => e.type === "claim" && e.at === c.at && e.instance !== undefined &&
    canonicalAddress(e.instance) === canonicalAddress(c.instance) &&
    rowMatchesGitCommonDir(e, i, b.gitCommonDir, j.cutoff?.lineCount) && scope.has(canonicalAddress(e.workspaceId)));
  return { idx, ev: idx >= 0 ? j.events[idx]! : undefined };
}

function unrevokedGrants(events: readonly ConductorClaimEvent[], store: LocalStore, b: LocalRepoBinding, cutoffLineCount: number | undefined, nowMs: number) {
  const scope = new Set([b.workspaceId, b.legacyWorkspaceId].map(canonicalAddress));
  const scoped = events.filter((ev, idx) => (ev.type === "grant" || ev.type === "revoke") &&
    scope.has(canonicalAddress(ev.workspaceId)) && rowMatchesGitCommonDir(ev, idx, b.gitCommonDir, cutoffLineCount));
  return scoped.filter(g => g.type === "grant" && g.decisionId && g.expiresAt &&
    Date.parse(g.at) <= nowMs && nowMs < Date.parse(g.expiresAt) && verifyGrantRow(g, store) &&
    !scoped.some(r => r.type === "revoke" && r.grantId === g.decisionId && r.at > g.at && verifyRevokeRow(r, g, store)));
}

export function resolveSeatWorkspace(input: {
  readonly root: string; readonly workspace?: string; readonly workspacePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>; readonly now?: number;
}): LocalRepoBinding {
  const env = input.env ?? process.env, machineId = readTrustMachineId();
  if (!machineId) throw new Error("claim-clone-ambiguous: machine id unavailable; pass --workspace <path>");
  const explicitPath = input.workspace && !input.workspace.startsWith("ws:") ? input.workspace : undefined;
  const explicitId = input.workspace?.startsWith("ws:") ? input.workspace : undefined;
  const targetPath = explicitPath ?? (explicitId ? undefined : input.workspacePath);
  if (targetPath) {
    const binding = resolveLocalRepoBinding(targetPath, machineId, env);
    if (!binding) throw new Error(`claim-clone-ambiguous: cannot resolve git binding for ${targetPath}; pass --workspace <path>`);
    if (binding.isLinkedWorktree || binding.targetReal !== binding.repoMainRoot)
      throw new Error(`trust-not-main-root: conductor seats require the main worktree (${binding.repoMainRoot})`);
    return binding;
  }
  const byCommon = new Map<string, LocalRepoBinding>();
  for (const s of listPresence(input.root, { sweep: false, now: input.now ?? Date.now() })) {
    if (s.mirroredAt !== undefined || s.state === "closed" || s.state === "expired" || !s.workspace?.path || !s.workspace.id) continue;
    if (explicitId && canonicalAddress(s.workspace.id) !== canonicalAddress(explicitId)) continue;
    const b = resolveLocalRepoBinding(s.workspace.path, machineId, env);
    if (!b || b.isLinkedWorktree || b.targetReal !== b.repoMainRoot || (explicitId && !matchesBindingId(b, explicitId))) continue;
    if (!byCommon.has(b.gitCommonDir)) byCommon.set(b.gitCommonDir, b);
  }
  if (byCommon.size === 0) throw new Error(`claim-clone-ambiguous: no main-root workspace matched${explicitId ? ` ${explicitId}` : ""}; pass --workspace <path>`);
  if (byCommon.size > 1) throw new Error(`claim-clone-ambiguous: multiple clones matched (${[...byCommon.values()].map(b => b.repoMainRoot).sort().join(", ")}); pass --workspace <path>`);
  return [...byCommon.values()][0]!;
}

export function resolveConductorGrantor(
  root: string, store: LocalStore,
  opts: {
    readonly grantorInstance?: string; readonly grantorKeyPath?: string; readonly excludeInstance?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {}
): H2ASendSigner {
  const canonical = safeRealpath(root) ?? root;
  const env = opts.env ?? process.env;
  if (opts.grantorInstance) {
    if (opts.excludeInstance && canonicalAddress(opts.grantorInstance) === canonicalAddress(opts.excludeInstance)) {
      throw new Error("operator-grant-self-forbidden");
    }
    const keyPath = opts.grantorKeyPath || identityKeyPaths(canonical, opts.grantorInstance).privateKeyPath;
    const pem = privateOperatorFile(keyPath);
    if (!pem) throw new Error(`conductor-grantor-key-not-found: ${keyPath}`);
    const signer: H2ASendSigner = { instance: opts.grantorInstance, privateKeyPem: pem };
    // Authority (registered active key + CONTROL or pinned key) is proven at
    // resolution time, never deferred until after a launch or a journal append.
    assertOperatorGrantorAuthority(signer, env, canonical);
    return signer;
  }
  // A loose-mode or non-Ed25519 pin file must not block a CONTROL signer
  // (grantorAuthority checks CONTROL first); treat an unreadable pin as absent
  // here — a pinned-only signer still fails closed at grant time.
  let pinnedKeyId: string | undefined;
  try {
    const pinnedPem = privateOperatorFile(join(canonical, "governance", OPERATOR_GRANTOR_PIN_FILE));
    pinnedKeyId = pinnedPem ? operatorKeyId(pinnedPem) : undefined;
  } catch { pinnedKeyId = undefined; }
  const exclude = opts.excludeInstance ? canonicalAddress(opts.excludeInstance) : undefined;
  let controlSigner: H2ASendSigner | undefined;
  const regs = [...store.listInstances()].sort((a, b) => String(a.instance ?? "").localeCompare(String(b.instance ?? "")));
  for (const reg of regs) {
    const inst = reg.instance;
    if (!inst || inst.includes("~") || (exclude && canonicalAddress(inst) === exclude)) continue;
    let pem: string | undefined, keyId: string;
    try { pem = privateOperatorFile(identityKeyPaths(canonical, inst).privateKeyPath); if (!pem) continue; keyId = ownerOperatorKeyId(pem); } catch { continue; }
    if (!store.listInstanceKeys(inst).some(k => { try { return operatorKeyId(k) === keyId; } catch { return false; } })) continue;
    if (pinnedKeyId && keyId === pinnedKeyId) {
      const signer: H2ASendSigner = { instance: inst, privateKeyPem: pem };
      assertOperatorGrantorAuthority(signer, env, canonical);
      return signer;
    }
    if (!controlSigner && hasControlRole(store, inst)) controlSigner = { instance: inst, privateKeyPem: pem };
  }
  if (controlSigner) {
    assertOperatorGrantorAuthority(controlSigner, env, canonical);
    return controlSigner;
  }
  throw new Error("conductor-grantor-not-found: no registered CONTROL or pinned grantor key found (pass --grantor <instance> or pin governance/operator-grantor.pub.pem)");
}

export interface TransferConductorSeatInput {
  readonly root: string; readonly instance: string; readonly workspace?: string; readonly workspacePath?: string;
  readonly sessionId?: string; readonly reason?: string; readonly ttlMs?: number; readonly grantor?: H2ASendSigner;
  readonly grantorInstance?: string; readonly grantorKeyPath?: string; readonly actor?: string;
  readonly env?: Readonly<Record<string, string | undefined>>; readonly now?: () => number;
  /** Test seam: runs after releases/revokes commit, before the grant (mirrors reconcile's beforeAppend). */
  readonly beforeGrant?: () => void;
}
export interface TransferConductorSeatResult {
  readonly seated: true; readonly workspaceId: string; readonly legacyWorkspaceId: string;
  readonly repoMainRoot: string; readonly gitCommonDir: string;
  readonly released: ReadonlyArray<{ readonly instance: string; readonly proof?: ReconcileDeathProof; readonly decisionId?: string }>;
  readonly revoked: ReadonlyArray<{ readonly grantId: string; readonly grantee: string; readonly decisionId: string }>;
  readonly superseded: ReadonlyArray<{ readonly instance: string; readonly at: string }>;
  readonly grant: ReturnType<typeof grantConductorSeat>;
}

export function transferConductorSeat(input: TransferConductorSeatInput): TransferConductorSeatResult {
  const env = input.env ?? process.env, markers = matchedGrantorMarkers(env);
  if (markers.length > 0) throw new Error(`trust-caller-subagent-forbidden: child or background sessions cannot seat a conductor (${markers.join(", ")})`);
  const canonical = safeRealpath(input.root);
  if (!canonical) throw new Error("claim-journal-unavailable");
  const now = input.now ?? Date.now;
  let lastMs = now();
  const binding = resolveSeatWorkspace({ root: canonical, workspace: input.workspace, workspacePath: input.workspacePath, env, now: lastMs });
  const { workspaceId, legacyWorkspaceId, repoMainRoot, gitCommonDir } = binding;
  const store = createLocalStore({ root: canonical, initialize: false });
  const grantor = input.grantor ?? resolveConductorGrantor(canonical, store, {
    grantorInstance: input.grantorInstance, grantorKeyPath: input.grantorKeyPath, excludeInstance: input.instance, env
  });
  // Grantor authority and the self-grant ban are proven BEFORE any mutation,
  // including when the caller injected the signer directly.
  const { grantorKeyId } = assertOperatorGrantorAuthority(grantor, env, canonical);
  if (canonicalAddress(grantor.instance) === canonicalAddress(input.instance)) {
    throw new Error("operator-grant-self-forbidden");
  }
  const journal = claimJournal(canonical), cutoffLineCount = journal.cutoff?.lineCount;
  const scopeIds = new Set([workspaceId, legacyWorkspaceId].map(canonicalAddress));
  const lastRow = journal.events.filter((e, i) => rowMatchesGitCommonDir(e, i, gitCommonDir, cutoffLineCount) && scopeIds.has(canonicalAddress(e.workspaceId))).at(-1);
  if (lastRow) lastMs = Math.max(lastMs, Date.parse(lastRow.at));
  const nextMs = () => (lastMs = Math.max(now(), lastMs + 1));
  const reason = input.reason ?? "h2a run --conductor", actor = input.actor ?? `operator:${process.getuid?.() ?? "unknown"}`;

  // ---- Whole check first: classify and prove everything before the first append.
  const standing = foldActiveClaims(journal.events, workspaceId, [legacyWorkspaceId], { gitCommonDir, cutoffLineCount });
  const toRelease: Array<{ instance: string; workspaceId: string }> = [];
  const superseded: Array<{ instance: string; at: string }> = [];
  for (const c of standing) {
    const { idx, ev } = findStandingClaimEvent(journal, binding, c);
    if (ev && isQualifiedLegacyClaim(ev, idx, journal.cutoff)) { superseded.push({ instance: c.instance, at: c.at }); continue; }
    const verdict = proveClaimHolderDeath(ev?.providerEvidence as { agentProcessIdentity?: Record<string, unknown> } | undefined);
    if (verdict === "alive") throw new Error(`conductor-claim-live: cannot release standing claim held by ${c.instance}`);
    if (verdict === "unknown") throw new Error(`conductor-claim-liveness-unknown: cannot release standing claim held by ${c.instance}`);
    toRelease.push({ instance: c.instance, workspaceId: ev?.workspaceId ?? workspaceId });
  }
  // Fail closed on tampered/future grant state exactly as election does, so a
  // transfer can never report seated while resolveActiveOperatorGrant refuses.
  collectLiveOperatorGrants({
    events: journal.events, workspaceId, legacyIds: [legacyWorkspaceId], gitCommonDir,
    store, now: lastMs, cutoffLineCount
  });
  const toRevoke: Array<{ grantId: string; grantee: string; sessionId?: string }> = [];
  for (const old of unrevokedGrants(journal.events, store, binding, cutoffLineCount, lastMs)) {
    if (!old.grantee || canonicalAddress(old.grantee.instance) === canonicalAddress(input.instance)) continue;
    if (canonicalAddress(grantor.instance) === canonicalAddress(old.grantee.instance) || grantorKeyId === old.grantee.keyId) {
      throw new Error(`operator-grant-self-revoke-forbidden: grantor ${grantor.instance} cannot revoke grant ${old.decisionId} held by ${old.grantee.instance}`);
    }
    toRevoke.push({ grantId: old.decisionId!, grantee: old.grantee.instance, sessionId: old.grantee.sessionId });
  }
  const grantInput = {
    root: canonical, grantor, instance: input.instance, workspacePath: repoMainRoot, reason,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}), env
  };
  preflightGrantConductorSeat({
    ...grantInput, now: () => lastMs,
    plannedRevokeGrantIds: toRevoke.map(r => r.grantId),
    plannedReleaseInstances: toRelease.map(r => r.instance)
  });

  // ---- Commit. Residual races (lock contention, revision/order fences, a row
  // appended after the check) roll revoked grants back and name every step.
  const released: Array<{ instance: string; proof?: ReconcileDeathProof; decisionId?: string }> = [];
  const revoked: Array<{ grantId: string; grantee: string; decisionId: string; sessionId?: string }> = [];
  try {
    for (const c of toRelease) {
      const res = reconcileDeadConductorClaim({
        root: canonical, workspaceId: c.workspaceId, workspacePath: repoMainRoot,
        instance: c.instance, actor, now: () => new Date(nextMs()).toISOString()
      });
      if (!res.released) throw new Error(`${res.error ?? "conductor-unverified-release"}: cannot release standing claim held by ${c.instance}`);
      released.push({ instance: c.instance, proof: res.proof, decisionId: res.decisionId });
    }
    for (const old of toRevoke) {
      const rev = revokeConductorSeat({ root: canonical, grantor, grantId: old.grantId, workspacePath: repoMainRoot, reason, env, now: nextMs });
      revoked.push({ grantId: old.grantId, grantee: old.grantee, decisionId: rev.decisionId, ...(old.sessionId ? { sessionId: old.sessionId } : {}) });
    }
    input.beforeGrant?.();
    const grant = grantConductorSeat({ ...grantInput, now: nextMs });
    return {
      seated: true, workspaceId, legacyWorkspaceId, repoMainRoot, gitCommonDir, released, superseded, grant,
      revoked: revoked.map(({ grantId, grantee, decisionId }) => ({ grantId, grantee, decisionId }))
    };
  } catch (error) {
    if (released.length === 0 && revoked.length === 0) throw error;
    const restored: string[] = [], unrestored: string[] = [], attempted = new Set<string>();
    for (const rev of revoked) {
      if (attempted.has(canonicalAddress(rev.grantee))) continue;
      attempted.add(canonicalAddress(rev.grantee));
      try {
        const back = grantConductorSeat({
          root: canonical, grantor, instance: rev.grantee, workspacePath: repoMainRoot,
          reason: `rollback of failed conductor transfer (${reason})`,
          ...(rev.sessionId ? { sessionId: rev.sessionId } : {}), env, now: nextMs
        });
        restored.push(`${rev.grantee}:${back.grantId}`);
      } catch { unrestored.push(`${rev.grantee} (revoked grant ${rev.grantId})`); }
    }
    throw new Error(
      `conductor-transfer-partial: ${(error as Error).message}; ` +
      `released=[${released.map(r => `${r.instance}:${r.decisionId ?? "?"}`).join(", ")}]; ` +
      `revoked=[${revoked.map(r => `${r.grantId} (${r.grantee}) -> ${r.decisionId}`).join(", ")}]; ` +
      `restored=[${restored.join(", ")}]; unrestored=[${unrestored.join(", ")}]`
    );
  }
}
