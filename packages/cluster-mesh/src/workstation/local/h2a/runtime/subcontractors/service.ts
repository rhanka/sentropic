import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
// PORT-EDGE: inject (P8)
import { loadConductorTrust, type ConductorTrustContext, type NativeTrustHost, type TrustCliDeps } from "../../inject-ports.js";
import { currentIdentity, observeProcess, ownerLiveness } from "../handover/admission.js";
import { ensureDurableDirectory } from "../identity/durable.js";
import { appendOperatorAudit, operatorKeyId, readOperatorJournal, verifyOperatorPossession } from "../identity/operator-grant.js";
import { withLocksAsync } from "../local-files/locks.js";
import type { LocalStore } from "../local-files/store.js";
import { executeH2aRun, validateH2aRunRequest, type H2aRunDelegation, type H2aRunExecutor, type H2aRunRequest } from "../mcp/agent-launch.js";
import type { H2ASendSigner } from "../send.js";
import { appendJsonlPrivate, h2aTrustAuditPath, readTrustAuditEventsStrict } from "../onboarding-core.js";
import { verifyConductorRoleProofSync } from "../trust/role-proof.js";
import { codexHookAdapter, hookDefinition, isWorkspaceHook, type HookAdapter } from "./codex-hooks.js";
import { authorizeHarnessOperation, operationDigest, readGrants, subcontractorPaths, verifiesHarnessResult,
  type Capability, type Reserve } from "./grants.js";

export const TRUST_HOSTS = ["codex", "muse", "claude", "vibe", "agy"] as const;
const capabilities: Readonly<Partial<Record<string, Capability>>> = {
  trust: "folder.trust", "trust.list": "folder.trust", "trust.revoke": "folder.trust", "hooks.list": "hook.review", "hooks.approve": "hook.review", "hooks.refuse": "hook.review",
  "hooks.activate": "hook.activate", "seat.read": "seat.read", "seat.request": "seat.request", "seat.release": "seat.release",
  "seat.apply": "seat.assign", launch: "agent.launch", audit: "audit.read", "audit.workstation": "audit.workstation",
};

interface Caller {
  signer: H2ASendSigner;
  sessionId?: string;
  delegation?: H2aRunDelegation;
}

export interface SubcontractorOptions {
  store: LocalStore;
  caller: () => Caller | undefined;
  channel: "cli" | "mcp";
  workspaceRoot?: string;
  trustDeps?: TrustCliDeps;
  hooks?: HookAdapter;
  launch?: H2aRunExecutor;
  readPrompt?: () => string;
}

export interface HarnessAudit {
  id: string;
  operationId?: string;
  workspaceScope?: string;
  at: string;
  action: string;
  target: string;
  actor: { instance: string | null; conductorName: string | null; scope: string | null };
  channel: "cli" | "mcp";
  phase: "admitted" | "applied" | "denied" | "uncertain";
  before: unknown;
  after: unknown;
  reason?: string;
  proof?: ReturnType<typeof authorizeHarnessOperation>;
  quotaProof?: ReturnType<typeof authorizeHarnessOperation>;
}

interface Seat {
  id: string;
  scope: string;
  holder: string;
  holderUuid: string;
  grantIds: string[];
  workspace: string;
  profile: NativeTrustHost;
  units: number;
  name: string;
  state: "requested" | "assigned" | "cancel-requested" | "release-requested" | "released";
  localCloneKey?: string; legacyWorkspaceId?: string;
}

interface LaunchState {
  lease: string;
  state: string;
  name: string;
  digest: string;
  processIdentity?: ReturnType<typeof currentIdentity>;
}

interface HookReview {
  decision: "approved" | "refused";
  digest: string;
  definition: Record<string, unknown>;
}

function text(args: Record<string, unknown>, field: string, max = 4096): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw new Error(`${field} must be non-empty text`);
  }
  return value;
}

function profileOf(args: Record<string, unknown>): NativeTrustHost {
  const profile = args.profile;
  if (!TRUST_HOSTS.some(host => host === profile)) throw new Error("profile must be codex, muse, claude, vibe or agy");
  return profile as NativeTrustHost;
}

function unitsOf(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

type SignedGrants = ReturnType<typeof readGrants>;
const seatChanges = new Set(["seat.request", "seat.release", "seat.apply"]);

function seatsFrom(history: readonly HarnessAudit[], grants: SignedGrants): Map<string, Seat> {
  const seats = new Map<string, Seat>();
  const operations = new Set<string>();
  for (const event of history) {
    const capability = seatChanges.has(event.action) ? capabilities[event.action] : undefined;
    if (event.phase !== "applied" || !capability) continue;
    const seat = event.after as Seat;
    if (!seat?.id || !event.operationId || operations.has(event.operationId) || !event.proof ||
        !verifiesHarnessResult(grants, event.proof, { id: event.operationId, action: event.action, target: event.target, capability,
          digest: operationDigest({ before: event.before, after: event.after }) }) ||
        operationDigest(event.before) !== operationDigest(seats.get(seat.id) ?? null)) {
      throw new Error("seat audit state failed authentication");
    }
    operations.add(event.operationId);
    seats.set(seat.id, seat);
  }
  return seats;
}

function activeSeats(seats: Map<string, Seat>): Seat[] {
  return [...seats.values()].filter(seat => seat.state === "assigned" || seat.state === "release-requested");
}

function countUnits(values: readonly Seat[]): number {
  return values.reduce((sum, seat) => sum + seat.units, 0);
}

const scopeIds = (x: { workspaceId?: string; scope?: string; localCloneKey?: string; legacyWorkspaceId?: string }) =>
  [x.localCloneKey, x.workspaceId ?? x.scope, x.legacyWorkspaceId].filter((v): v is string => Boolean(v));
const capFor = (caps: Record<string, number>, x: Parameters<typeof scopeIds>[0]) => scopeIds(x).map(k => caps[k]).find(v => v !== undefined) ?? 0;
const sameScope = (a: Parameters<typeof scopeIds>[0], b: Parameters<typeof scopeIds>[0]) => {
  if (a.localCloneKey && b.localCloneKey) return a.localCloneKey === b.localCloneKey;
  const set = new Set(scopeIds(a));
  return scopeIds(b).some(k => set.has(k));
};

function admits(reserve: Reserve, seats: readonly Seat[], candidate: Seat): boolean {
  return countUnits(seats.filter(seat => seat.profile === candidate.profile)) + candidate.units <= (reserve.pools[candidate.profile] ?? 0) &&
    countUnits(seats.filter(seat => sameScope(seat, candidate))) + candidate.units <= capFor(reserve.caps, candidate);
}

export function validateReserve(raw: unknown, history: readonly HarnessAudit[], grants: SignedGrants): Reserve {
  const input = raw as Reserve;
  if (!input?.pools || !input.caps || Array.isArray(input.pools) || Array.isArray(input.caps) ||
      typeof input.pools !== "object" || typeof input.caps !== "object") throw new Error("reserve requires pools and caps objects");
  for (const [profile, units] of Object.entries(input.pools)) {
    profileOf({ profile });
    unitsOf(units, profile);
  }
  for (const [scope, cap] of Object.entries(input.caps)) {
    if (!/^(?:ws:(?:[a-f0-9-]{36}|[a-f0-9]{64})|clone:[a-f0-9]{64})$/.test(scope)) throw new Error("workspace cap must use a derived workspace ID");
    unitsOf(cap, scope);
  }
  const active = activeSeats(seatsFrom(history, grants));
  if (active.some(seat => !admits(input, active.filter(other => other.id !== seat.id), seat))) {
    throw new Error("reserve update would invalidate an active lease");
  }
  return input;
}

function mostRecent<T>(values: readonly T[], predicate: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index--) {
    const value = values[index]!;
    if (predicate(value)) return value;
  }
  return undefined;
}

function lastLaunch(history: readonly HarnessAudit[], predicate: (state: LaunchState) => boolean): LaunchState | undefined {
  const match = mostRecent(history, event => event.action === "launch" && event.phase !== "denied" && predicate(event.after as LaunchState));
  return match?.after as LaunchState | undefined;
}

function mayRelease(history: readonly HarnessAudit[], seat: Seat): boolean {
  const launch = lastLaunch(history, state => state.lease === seat.id);
  if (!launch || launch.state === "not-started" || launch.state === "stopped") return true;
  if (launch.processIdentity) return ownerLiveness({ processIdentity: launch.processIdentity }, currentIdentity()) === "dead";
  return false;
}

function hookReview(history: readonly HarnessAudit[], scope: string, target: string): HookReview | null {
  const last = mostRecent(history, event => event.phase === "applied" && event.actor.scope === scope && event.target === target &&
    (event.action === "hooks.approve" || event.action === "hooks.refuse"));
  return last ? last.after as HookReview : null;
}

function hookDiff(before: Record<string, unknown> | null, after: Record<string, unknown>): string {
  const changes = [];
  for (const key of [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])].sort()) {
    const was = JSON.stringify(before?.[key]);
    const now = JSON.stringify(after[key]);
    if (was === now) continue;
    if (was !== undefined) changes.push(`- ${key}: ${was}`);
    if (now !== undefined) changes.push(`+ ${key}: ${now}`);
  }
  return changes.join("\n");
}

async function performOperation(options: SubcontractorOptions, args: Record<string, unknown>, delegatedRun?: H2aRunRequest) {
  const { store } = options;
  const paths = subcontractorPaths(store);
  // PORT-EDGE: inject (P8)
  const trust = await loadConductorTrust();
  const deps = options.trustDeps ?? {};
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const action = typeof args.action === "string" ? args.action : "unknown";
  const at = new Date(now()).toISOString();
  const initialTarget = typeof args.workspace === "string" ? args.workspace : paths.root;
  const caller = options.caller();
  const base: HarnessAudit = { id: randomUUID(), at, action, target: initialTarget, channel: options.channel,
    actor: { instance: caller?.signer.instance ?? null, conductorName: null, scope: null }, phase: "denied", before: null, after: null };
  ensureDurableDirectory(paths.dir);
  const runWithLock = <T>(fn: () => T | Promise<T>) => withLocksAsync([paths.lock], fn, { timeoutMs: 15_000 });
  let launched: { request: H2aRunRequest; state: LaunchState } | undefined;

  function requireIdentity(): ConductorTrustContext {
    const live = options.caller();
    if (!caller || !live || live.signer.instance !== caller.signer.instance || live.sessionId !== caller.sessionId ||
        (options.channel === "cli" && !caller.sessionId)) {
      throw new Error("a live signing session is required");
    }
    if (delegatedRun?.delegation && (delegatedRun.delegation.delegatorInstance !== caller.signer.instance ||
        live.delegation?.delegatorTmuxSession !== delegatedRun.delegation.delegatorTmuxSession)) {
      throw new Error("the delegation must belong to the live signing session");
    }
    const ctx = trust.resolveConductorTrustContextSync(env, caller.signer.instance, now(), paths.root, deps.machineId, false);
    if (!ctx.sessionId || (caller.sessionId && caller.sessionId !== ctx.sessionId)) throw new Error("the signing session was superseded");
    base.actor = { instance: ctx.instance, conductorName: ctx.conductorName ?? null, scope: ctx.workspaceId };
    return ctx;
  }

  // MCP h2a_trust (#913 inc 7, design §1/§5.7): the caller must prove the
  // claimed main-root conductor role for THIS live session, so the legacy
  // owner-signed folder.trust capability no longer gates the trust verbs.
  function requireRoleIdentity(): ConductorTrustContext {
    const live = options.caller();
    if (!caller || !live || live.signer.instance !== caller.signer.instance || live.sessionId !== caller.sessionId || !caller.sessionId) {
      throw new Error("a live signing session is required");
    }
    if (deps.machineId === null) throw new Error("trust-presence-unproven: machine identity is unreadable");
    const proof = verifyConductorRoleProofSync({ root: paths.root, instance: caller.signer.instance, channel: "mcp",
      sessionId: caller.sessionId, env, now: now(), ...(deps.machineId ? { machineId: deps.machineId } : {}) });
    if (!proof.ok) throw new Error(`${proof.code}: ${proof.message}`);
    // Design r2 §1 check 1: an ACTIVE registered key it can prove, so a key-revoked process cannot grant.
    const keys = store.listInstanceKeys(caller.signer.instance);
    if (keys.length === 0) throw new Error("trust-caller-unverified: the caller has no active registered key");
    try { verifyOperatorPossession({ instance: caller.signer.instance, sessionId: caller.sessionId, action }, caller.signer, operatorKeyId(keys[0]!), keys); }
    catch { throw new Error("trust-caller-unverified: the caller does not possess an active registered key"); }
    base.actor = { instance: proof.incarnation.instance, conductorName: proof.presence.name ?? null, scope: proof.binding.legacyWorkspaceId };
    return { instance: proof.incarnation.instance, root: paths.root, workspaceReal: proof.binding.targetReal,
      workspaceId: proof.binding.legacyWorkspaceId, localCloneKey: proof.binding.localCloneKey,
      legacyWorkspaceId: proof.binding.legacyWorkspaceId, repoWorkspaceId: proof.binding.repoWorkspaceId,
      gitCommonDir: proof.binding.gitCommonDir, ...(proof.presence.name ? { conductorName: proof.presence.name } : {}),
      sessionId: proof.incarnation.sessionId };
  }

  const result = await runWithLock(async () => {
    const history = readOperatorJournal<HarnessAudit>(paths.audit);
    const record = (phase: HarnessAudit["phase"], before: unknown, after: unknown) =>
      appendOperatorAudit(paths.audit, { ...base, id: randomUUID(), operationId: base.id, at: new Date(now()).toISOString(), phase, before, after });
    let admitted = false;
    try {
      const delegatedGrants = delegatedRun ? readGrants(paths) : undefined;
      const delegatedSeats = delegatedGrants ? seatsFrom(history, delegatedGrants) : undefined;
      const delegatedSeat = delegatedRun && delegatedSeats && mostRecent([...delegatedSeats.values()], seat =>
        seat.name === delegatedRun.name && seat.profile === delegatedRun.profile && seat.workspace === delegatedRun.workspace);
      if (delegatedRun && !delegatedSeat) return undefined;
      const trustAction = action === "trust" || action === "trust.list" || action === "trust.revoke";
      const roleTrust = trustAction && options.channel === "mcp";
      const identity = roleTrust ? requireRoleIdentity() : requireIdentity();
      const workstation = action === "audit.workstation" || action === "seat.apply";
      if (!workstation) base.workspaceScope = identity.workspaceId;
      const signed = delegatedGrants ?? readGrants(paths);
      const authorize = (capability: Capability, resultDigest?: string) => {
        const fresh = requireIdentity();
        if (fresh.sessionId !== identity.sessionId || fresh.workspaceId !== identity.workspaceId || fresh.conductorName !== identity.conductorName || fresh.localCloneKey !== identity.localCloneKey || fresh.gitCommonDir !== identity.gitCommonDir) {
          throw new Error("the conductor binding changed during the operation");
        }
        return authorizeHarnessOperation(store, paths, signed, caller!.signer, fresh, capability,
          { id: base.id, at: new Date(now()).toISOString(), action, target: base.target,
            digest: operationDigest(args), ...(resultDigest ? { resultDigest } : {}) });
      };
      const capability = Object.hasOwn(capabilities, action) ? capabilities[action] : undefined;
      if (!capability) throw new Error("unsupported conductor operation. Purchases, cap changes and transfers are owner operations");
      const reason = action === "trust.list" && typeof args.reason !== "string" ? "list trust grants" : text(args, "reason", 1024);
      base.reason = reason;
      const workspace = workstation ? paths.root : typeof args.workspace === "string" ? args.workspace : identity.workspaceReal;
      base.target = workspace;
      if (!roleTrust) base.proof = authorize(capability);
      // Owner policy is evaluated before the scope check (design §5.7 order:
      // role proof, policy, scope, writer); the writer re-evaluates it under
      // its own locks, so a policy flipped in between still fails closed.
      if (roleTrust && action === "trust") {
        let policyTarget = resolve(workspace);
        try { policyTarget = realpathSync(policyTarget); } catch { /* the scope check refuses the missing target */ }
        trust.enforceTrustPolicySync(profileOf(args), policyTarget, identity, deps);
      }
      const target = workstation ? paths.root : trust.checkConductorTargetScopeSync(env, identity, workspace, deps.worktreeLister).targetReal;
      if (options.workspaceRoot && !workstation) {
        const startup = realpathSync(options.workspaceRoot);
        if (target !== startup && !target.startsWith(`${startup}/`)) throw new Error("target is outside the MCP startup workspace");
      }
      base.target = target;
      if (action === "launch" && options.readPrompt) args = { ...args, prompt: options.readPrompt() };
      if (!roleTrust) base.proof = authorize(capability);
      const apply = <T>(before: unknown, after: T): T => {
        if (seatChanges.has(action)) base.proof = authorize(capability, operationDigest({ before, after }));
        record("applied", before, after);
        return after;
      };
      const begin = (before: unknown, planned: unknown) => { record("admitted", before, planned); admitted = true; };

      if (action === "audit" || action === "audit.workstation") {
        const limit = args.limit === undefined ? 50 : Math.min(200, unitsOf(args.limit, "limit"));
        const legacy = readTrustAuditEventsStrict(h2aTrustAuditPath(env)).filter(event => !event.harnessOperationId);
        const combined: HarnessAudit[] = [...history, ...legacy.map((event): HarnessAudit => ({
          id: event.id, at: event.timestamp, action: `trust.${event.action}`, target: event.path, channel: "cli",
          actor: { instance: event.actor, conductorName: event.conductorName ?? null, scope: event.workspaceId ?? null },
          ...(event.workspaceId ? { workspaceScope: event.workspaceId } : {}),
          ...(event.reason ? { reason: event.reason } : {}),
          phase: event.action === "denied" ? "denied" : "applied", before: event.before ?? null, after: event.after ?? null,
        }))].sort((left, right) => left.at.localeCompare(right.at));
        const scoped = action === "audit.workstation" ? combined : combined.filter(event => event.workspaceScope !== undefined && scopeIds(identity).includes(event.workspaceScope));
        const beforeId = typeof args.before === "string" ? args.before : undefined;
        const end = beforeId ? scoped.findIndex(event => event.id === beforeId) : scoped.length;
        if (end < 0) throw new Error("unknown audit cursor in this scope");
        const events = scoped.slice(Math.max(0, end - limit), end);
        apply(null, { count: events.length });
        return { events, ...(end > events.length ? { before: events[0]?.id } : {}) };
      }
      if (trustAction) {
        const ledgerDeps = { env, ...(deps.now ? { now: deps.now } : {}),
          ...(deps.flockCandidates ? { flockCandidates: deps.flockCandidates } : {}) };
        if (action === "trust.list") {
          if (!identity.localCloneKey) throw new Error("trust list requires the conductor clone binding");
          let prefix: string | undefined;
          if (typeof args.pathPrefix === "string") {
            prefix = resolve(args.pathPrefix);
            try { prefix = realpathSync(prefix); } catch { /* an unknown prefix simply matches nothing */ }
          }
          const profile = args.profile === undefined ? undefined : profileOf(args);
          const nowMs = now();
          const grants = trust.readTrustLedgerSync(ledgerDeps).grants
            .filter((grant: any) => grant.localCloneKey === identity.localCloneKey && (profile === undefined || grant.profile === profile) &&
              (prefix === undefined || grant.path === prefix || grant.path.startsWith(`${prefix}/`)))
            .map((grant: any) => ({ ...grant, state: trust.trustGrantState(grant,
              trust.captureTrustGrantTarget(grant.path, { env, ...(deps.machineId ? { machineId: deps.machineId } : {}) })?.identity, nowMs) }))
            .filter((grant: any) => args.includeInactive === true || grant.state === "active");
          return apply(null, { grants });
        }
        if (action === "trust.revoke") {
          if (!identity.localCloneKey) throw new Error("trust revoke requires the conductor clone binding");
          const selected = typeof args.grantId === "string" && args.grantId ? { grantId: args.grantId, localCloneKey: identity.localCloneKey } : { profile: profileOf(args), path: target, localCloneKey: identity.localCloneKey };
          const revoked = trust.revokeConductorFolderTrustSync(selected, identity, reason, { ...deps,
            auditSink: (file: any, event: any) => (deps.auditSink ?? appendJsonlPrivate)(file, { ...event, harnessOperationId: base.id }) });
          return apply({ grantIds: revoked.grantIds }, { revoked: revoked.grantIds, alreadyInactive: revoked.alreadyInactive, inFlightEffect: revoked.inFlightEffect, inFlightEffects: revoked.inFlightEffects, ...(revoked.journalSyncPending ? { journalSyncPending: true } : {}) });
        }
        const profile = profileOf(args);
        if (args.refuse !== undefined) throw new Error("folder refusals are reserved for the owner");
        const before = trust.conductorFolderTrustSync(profile, target, deps);
        begin(before, "trusted");
        const changed = trust.approveConductorFolderTrustSync(profile, target, identity, reason, { ...deps,
          auditSink: (file: any, event: any) => (deps.auditSink ?? appendJsonlPrivate)(file, { ...event, harnessOperationId: base.id }),
        });
        return apply(changed.before, { profile, trust: changed.after });
      }

      const hooks = options.hooks ?? codexHookAdapter;
      if (action.startsWith("hooks.")) {
        const profile = profileOf(args);
        if (profile !== "codex") throw new Error("native hook inventory is currently qualified for Codex");
        if (!trust.conductorFolderTrustSync(profile, target, deps)) throw new Error("approve exact folder trust before reviewing hooks");
        const inventory = (await hooks.list(target)).filter(hook => isWorkspaceHook(hook, target));
        base.proof = authorize(capability);
        if (action === "hooks.list") {
          const review = inventory.map(hook => {
            const previous = hookReview(history, identity.workspaceId, `${target}#${hook.key}`);
            return { key: hook.key, digest: hook.currentHash, native: hook.trustStatus, review: previous?.decision ?? null,
              diff: hookDiff(previous?.definition ?? null, hookDefinition(hook)) };
          });
          apply(null, review.map(({ key, digest }) => ({ key, digest })));
          return { hooks: review };
        }
        const key = text(args, "key", 2048);
        const digest = text(args, "digest", 256);
        base.target = `${target}#${key}`;
        base.proof = authorize(capability);
        const hook = inventory.find(candidate => candidate.key === key);
        if (!hook || hook.currentHash !== digest) throw new Error("hook changed or is outside the workspace. List hooks again");
        const before = hookReview(history, identity.workspaceId, base.target);
        if (action === "hooks.activate") {
          if (before?.decision !== "approved" || before.digest !== digest) throw new Error("the current hook digest must be approved before activation");
          begin({ digest, native: hook.trustStatus }, { digest, native: "trusted" });
          await hooks.decide(target, key, digest, true);
          return apply({ digest, native: hook.trustStatus }, { digest, native: "trusted" });
        }
        if (action === "hooks.refuse" && hook.enabled) {
          begin({ digest, enabled: true }, { digest, enabled: false });
          await hooks.decide(target, key, digest, false);
        }
        const after: HookReview = { decision: action === "hooks.approve" ? "approved" : "refused", digest, definition: hookDefinition(hook) };
        apply(before, after);
        return { decision: after.decision, digest, diff: hookDiff(before?.definition ?? null, after.definition) };
      }

      const reserveEvent = mostRecent(signed, event => event.kind === "RESERVE");
      const reserve = reserveEvent?.kind === "RESERVE" ? reserveEvent.reserve : { pools: {}, caps: {} };
      const seats = delegatedSeats ?? seatsFrom(history, signed);
      const active = activeSeats(seats);
      if (action === "seat.read") {
        const view = { cap: capFor(reserve.caps, identity),
          assigned: countUnits(active.filter(seat => sameScope(seat, identity))),
          free: Object.fromEntries(Object.entries(reserve.pools).map(([profile, total]) =>
            [profile, total - countUnits(active.filter(seat => seat.profile === profile))])),
          seats: [...seats.values()].filter(seat => sameScope(seat, identity) && seat.state !== "released") };
        apply(null, { cap: view.cap, assigned: view.assigned, free: view.free });
        return view;
      }
      if (action === "seat.request") {
        const profile = profileOf(args);
        const name = text(args, "name", 64);
        if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("invalid subcontractor name");
        const units = args.units === undefined ? 1 : unitsOf(args.units, "units");
        if (units > 1) base.quotaProof = authorize("quota.reserve");
        const { actor: holder, grantId } = base.proof!.admission;
        const candidate: Seat = { id: randomUUID(), scope: identity.workspaceId, holder: holder.conductorName,
          holderUuid: holder.agentUuid, grantIds: [grantId, ...(base.quotaProof ? [base.quotaProof.admission.grantId] : [])],
          workspace: target, profile, units, name, state: "requested",
          ...(identity.localCloneKey ? { localCloneKey: identity.localCloneKey } : {}),
          ...(identity.legacyWorkspaceId ? { legacyWorkspaceId: identity.legacyWorkspaceId } : {}) };
        const pending = [...seats.values()].filter(seat => seat.state !== "released");
        const existing = pending.find(seat => sameScope(seat, candidate) && seat.name === name);
        if (existing) {
          if (existing.holderUuid !== candidate.holderUuid || existing.holder !== candidate.holder || existing.profile !== profile || existing.units !== units || existing.workspace !== target) {
            throw new Error("seat request conflicts with an existing subcontractor name");
          }
          return apply(existing, existing);
        }
        const workspaceUnits = countUnits(pending.filter(seat => sameScope(seat, identity)));
        if (workspaceUnits + units > capFor(reserve.caps, identity) || units > (reserve.pools[profile] ?? 0)) {
          throw new Error("seat request exceeds the workspace cap or provider pool");
        }
        return apply(null, candidate);
      }

      const seat = delegatedSeat ?? seats.get(text(args, "lease", 64));
      if (!seat || (!workstation && (!sameScope(seat, identity) || seat.holder !== identity.conductorName ||
          seat.holderUuid !== base.proof!.admission.actor.agentUuid || seat.workspace !== target))) {
        throw new Error("seat request is outside the caller's authority");
      }
      if (action !== "launch") {
        base.workspaceScope = seat.scope;
        base.target = `${seat.workspace}#${seat.id}`;
        base.proof = authorize(capability);
        if (action === "seat.release") {
          if (seat.state !== "requested" && seat.state !== "assigned") return apply(seat, seat);
          return apply(seat, { ...seat, state: seat.state === "assigned" ? "release-requested" : "cancel-requested" } satisfies Seat);
        }
        if (seat.state === "release-requested" || seat.state === "cancel-requested") {
          if (!mayRelease(history, seat)) throw new Error("the seat has a live or unresolved launch");
          return apply(seat, { ...seat, state: "released" } satisfies Seat);
        }
        if (seat.state !== "requested") return apply(seat, seat);
        if (!admits(reserve, active, seat)) throw new Error("no free reserve capacity within the workspace cap");
        if (seat.grantIds.some(id => !signed.some(event => event.kind === "GRANT" && event.id === id && event.expiresAt > new Date(now()).toISOString()) ||
            signed.some(event => event.kind === "REVOKE" && event.id === id))) throw new Error("the seat request grant is no longer active");
        // An assignment must still be for the workspace and worktree registered at request time.
        if (!isAbsolute(seat.workspace) || realpathSync(seat.workspace) !== seat.workspace) throw new Error("seat workspace moved");
        return apply(seat, { ...seat, state: "assigned" } satisfies Seat);
      }

      if (seat.state !== "assigned" || seat.profile !== "codex") throw new Error("a Swarm-assigned Codex seat is required");
      const request = delegatedRun ?? validateH2aRunRequest({ profile: seat.profile, name: seat.name, workspace: target,
        prompt: text(args, "prompt", 120_000), background: true, gateway: "off" }, identity.workspaceReal);
      const { delegation: _delegation, ...launchArgs } = request;
      const digest = operationDigest(launchArgs);
      const previous = lastLaunch(history, state => state.lease === seat.id);
      if (previous) {
        if (previous.digest !== digest) throw new Error("the seat already owns a different launch");
        const receipt = { state: previous.state, launchId: seat.name, workspace: target, retrySafe: false,
          check: "Use h2a_workspace_lanes to check the named lane." };
        try { apply(previous, previous); }
        catch { return { ...receipt, bookkeepingWarning: { code: "launch_audit_incomplete" } }; }
        return receipt;
      }
      if (!trust.conductorFolderTrustSync(seat.profile, target, deps)) throw new Error("native folder trust is required for launch");
      for (const hook of await hooks.list(target)) {
        if (!hook.enabled) continue;
        if (!isWorkspaceHook(hook, target)) {
          if (hook.source === "project" || (hook.trustStatus !== "trusted" && hook.trustStatus !== "managed")) {
            throw new Error("Codex has hooks outside the conductor's review scope that require owner attention");
          }
          continue;
        }
        const approved = hookReview(history, identity.workspaceId, `${target}#${hook.key}`);
        if (approved?.decision !== "approved" || approved.digest !== hook.currentHash || hook.trustStatus !== "trusted") {
          throw new Error("enabled workspace hooks require review and activation of their current digest");
        }
      }
      base.target = `${target}#${seat.name}`;
      base.proof = authorize(capability);
      if (!trust.conductorFolderTrustSync(seat.profile, target, deps)) throw new Error("native folder trust changed before launch");
      const state: LaunchState = { lease: seat.id, name: seat.name, digest, state: "launching" };
      begin(null, state);
      launched = { request: { ...request, ...(caller?.delegation ? { delegation: caller.delegation } : {}) }, state };
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record(admitted ? "uncertain" : "denied", null, { error: message });
      return { error: message };
    }
  });

  if (!launched) {
    if (result || !delegatedRun) return result ?? { error: "missing admission result" };
    return (options.launch ?? executeH2aRun)(delegatedRun) as Record<string, unknown>;
  }
  const { request, state } = launched;
  const recovery = { launchId: request.name, workspace: request.workspace, retrySafe: false,
    check: "Use h2a_workspace_lanes to check the named lane." };
  let outcome: Record<string, unknown>;
  try {
    const launch = await (options.launch ?? executeH2aRun)(request);
    outcome = launch && typeof launch === "object" ? launch as Record<string, unknown> : { state: "unknown", ...recovery };
    if (outcome.stopped === true) outcome = { ...outcome, state: "stopped" };
  } catch {
    outcome = { state: "unknown", ...recovery };
  }
  const final: LaunchState = { ...state, state: typeof outcome.state === "string" ? outcome.state : "unknown" };
  const pid = (outcome.session as { pid?: number } | undefined)?.pid;
  if (pid && Number.isSafeInteger(pid) && pid > 0 && final.state === "started") {
    try {
      const startTime = observeProcess(pid).startTime;
      if (Number.isSafeInteger(startTime)) final.processIdentity = { ...currentIdentity(), pid, startTime };
    } catch { /* An ambiguous worker keeps its lease. */ }
  }
  try {
    await runWithLock(() => appendOperatorAudit(paths.audit, { ...base, id: randomUUID(), operationId: base.id, at: new Date(now()).toISOString(),
      phase: final.state === "unknown" ? "uncertain" : "applied", before: state, after: final }));
  } catch {
    // The admission already prevents another spawn for this seat.
    return { ...recovery, ...outcome, bookkeepingWarning: { code: "launch_audit_incomplete" } };
  }
  return outcome;
}

export async function runSubcontractorOperation(options: SubcontractorOptions, args: Record<string, unknown> = {},
  delegatedRun?: H2aRunRequest): Promise<Record<string, unknown>> {
  try {
    return { ...await performOperation(options, args, delegatedRun) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
