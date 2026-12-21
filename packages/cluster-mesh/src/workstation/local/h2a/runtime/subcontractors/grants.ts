import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
// PORT-EDGE: inject (P8)
import type { ConductorTrustContext } from "@sentropic/h2a-runtime/conductor-trust";
import { canonicalize } from "../../canonical.js";
import { verifyCanonical } from "../../signature.js";
import type { LocalStore } from "../local-files/store.js";
import type { H2ASendSigner } from "../send.js";
import { digestBytes } from "../identity/possession.js";
import { appendSignedOperatorEvent, operatorKeyId, ownerOperatorKeyId, readSignedOperatorEvents,
  OPERATOR_GRANT_ISSUER, verifyOperatorPossession } from "../identity/operator-grant.js";

export const CONDUCTOR_CAPABILITIES = [
  "folder.trust", "hook.review", "hook.activate", "seat.read", "seat.request", "seat.release",
  "quota.reserve", "agent.launch", "audit.read", "publish.page", "publish.artifact",
  "publish.external", "budget.spend", "webjob.report",
] as const;
export const SWARM_CAPABILITIES = ["seat.assign", "audit.workstation"] as const;
/* AD-1 §7: a proxy runner reports for one conductor, so the scope it exercises is
   `webjob.report:<targetUuid>`. It is a declarable capability — the journal must
   carry the scope a registration records — but no owner terminal issues it yet. */
export type WebjobReportScope = `webjob.report:${string}`;
export type Capability = typeof CONDUCTOR_CAPABILITIES[number] | typeof SWARM_CAPABILITIES[number] | WebjobReportScope;
export type ExercisableCapability = typeof CONDUCTOR_CAPABILITIES[number] | typeof SWARM_CAPABILITIES[number];
export const ALL_CAPABILITIES: readonly Capability[] = [...CONDUCTOR_CAPABILITIES, ...SWARM_CAPABILITIES];
export function isGrantableCapability(capability: unknown): capability is ExercisableCapability {
  return ALL_CAPABILITIES.some(id => id === capability && id !== "budget.spend" && !id.startsWith("publish."));
}
/** The scope a grant exercises for a web-job reporter: self, or one target conductor. */
export const webjobReportCapability = (targetConductorUuid: string): WebjobReportScope => `webjob.report:${targetConductorUuid}`;
const policy = digestBytes("subcontractor-harness/v1:exact-workspaces:explicit-hook-activation:owner-capped-reserve");

interface Grant {
  kind: "GRANT";
  version: 1;
  id: string;
  target: string;
  capability: Capability;
  holder: { conductorName: string; scope: string; agentUuid: string; keyId: string; role: "CONDUCTOR" | "CONTROL" | "AGENTS" };
  issuer: { instance: typeof OPERATOR_GRANT_ISSUER; role: "PRINCIPAL"; keyId: string };
  rootMandate: "subcontractor-harness-owner-terminal";
  policy: string;
  exercise: true;
  issue: false;
  delegationDepth: 0;
  startsAt: string;
  expiresAt: string;
}

export interface Reserve {
  pools: Partial<Record<"codex" | "muse" | "agy" | "claude" | "vibe", number>>;
  caps: Record<string, number>;
}

type Event = Grant | { kind: "REVOKE"; version: 1; target: string; id: string; at: string } |
  { kind: "RESERVE"; version: 1; target: string; at: string; reserve: Reserve };

function auditPath(root: string): string {
  return join(root, "subcontractors", "audit.jsonl");
}

export function hasSubcontractorJournal(store: LocalStore): boolean {
  return lstatSync(auditPath(store.paths.root), { throwIfNoEntry: false }) !== undefined;
}

export function subcontractorPaths(store: LocalStore) {
  /* A root that does not exist yet is not a failure to resolve: the caller's
     `mkdir` is the store's own business, and a missing root simply has no
     grants journal to read (the door then refuses `77`). */
  const root = existsSync(store.paths.root) ? realpathSync(store.paths.root) : store.paths.root;
  const dir = join(root, "subcontractors");
  return { root, dir, lock: join(dir, ".lock"), audit: auditPath(root), grants: join(dir, "grants.jsonl"),
    pin: join(root, "identity", "quarantine-grants", "owner.pub.pem") };
}

type Paths = ReturnType<typeof subcontractorPaths>;

export function readGrants(paths: Paths): Event[] {
  return readSignedOperatorEvents<Event>(paths.grants, paths.pin).map(event => {
    if (event.version !== 1 || event.target !== paths.root || !["GRANT", "REVOKE", "RESERVE"].includes(event.kind)) {
      throw new Error("operator grant has invalid scope or version");
    }
    return event;
  });
}

export function findGrant(events: readonly Event[], id: string): Grant | undefined {
  return events.find((event): event is Grant => event.kind === "GRANT" && event.id === id);
}

export function roleFor(capability: Capability): Grant["holder"]["role"] {
  if (capability === "audit.workstation") return "CONTROL";
  if (capability === "seat.assign") return "AGENTS";
  return "CONDUCTOR";
}

export function writeHarnessGrant(store: LocalStore, paths: Paths, ownerKey: string, now: string, input:
  { capability: Capability; identity: ConductorTrustContext; expiresAt: string } |
  { revoke: string } | { reserve: Reserve }): Event {
  const events = readGrants(paths);
  const base = { version: 1 as const, target: paths.root };
  let event: Event;
  if ("revoke" in input) {
    if (!findGrant(events, input.revoke)) throw new Error("unknown grant ID");
    event = { ...base, kind: "REVOKE", id: input.revoke, at: now };
  } else if ("reserve" in input) {
    event = { ...base, kind: "RESERVE", reserve: input.reserve, at: now };
  } else {
    const { capability, identity } = input;
    if (!isGrantableCapability(capability)) throw new Error("capability cannot be exercised in this lot");
    const registration = store.findInstance(identity.instance);
    const active = store.listInstanceKeys(identity.instance);
    if (registration?.instance !== identity.instance || !registration.agentUuid || active.length !== 1 || !identity.conductorName) {
      throw new Error("grant requires a named fresh presence and exactly one registered identity key");
    }
    const expiresAt = new Date(input.expiresAt).toISOString();
    if (expiresAt <= now) throw new Error("grant expiry must be in the future");
    const issuerKey = ownerOperatorKeyId(ownerKey);
    const holderKey = operatorKeyId(active[0]!);
    if (issuerKey === holderKey) throw new Error("owner and holder must use distinct keys");
    const role = roleFor(capability);
    event = { ...base, kind: "GRANT", id: randomUUID(), capability, rootMandate: "subcontractor-harness-owner-terminal",
      policy, exercise: true, issue: false, delegationDepth: 0, startsAt: now, expiresAt,
      issuer: { instance: OPERATOR_GRANT_ISSUER, keyId: issuerKey, role: "PRINCIPAL" },
      holder: { conductorName: identity.conductorName, scope: role === "CONDUCTOR" ? identity.workspaceId : paths.root,
        agentUuid: registration.agentUuid, role, keyId: holderKey } };
  }
  appendSignedOperatorEvent(paths.grants, paths.pin, ownerKey, event);
  return event;
}

export function authorizeHarnessOperation(store: LocalStore, paths: Paths, events: readonly Event[], signer: H2ASendSigner,
  identity: ConductorTrustContext, capability: Capability, operation: { id: string; at: string; action: string; target: string;
    digest: string; resultDigest?: string }) {
  const registration = store.findInstance(signer.instance);
  const role = roleFor(capability);
  const scopes = new Set(role === "CONDUCTOR"
    ? [identity.workspaceId, identity.localCloneKey, identity.legacyWorkspaceId].filter((s): s is string => Boolean(s))
    : [paths.root]);
  const revoked = new Set(events.flatMap(event => event.kind === "REVOKE" ? [event.id] : []));
  const active = store.listInstanceKeys(signer.instance);
  if (!registration?.agentUuid || registration.instance !== signer.instance || identity.instance !== signer.instance) {
    throw new Error("a verified caller identity is required");
  }
  const grant = [...events].reverse().find((event): event is Grant => event.kind === "GRANT" &&
    !revoked.has(event.id) && event.capability === capability && event.policy === policy && event.exercise === true &&
    event.issue === false && event.delegationDepth === 0 && event.rootMandate === "subcontractor-harness-owner-terminal" &&
    event.issuer.instance === OPERATOR_GRANT_ISSUER && event.issuer.role === "PRINCIPAL" &&
    event.holder.conductorName === identity.conductorName && scopes.has(event.holder.scope) && event.holder.role === role &&
    event.holder.agentUuid === registration.agentUuid && event.startsAt <= operation.at && operation.at < event.expiresAt &&
    active.some(key => operatorKeyId(key) === event.holder.keyId));
  if (!grant) throw new Error(`an active owner-signed ${capability} grant is required`);
  const admission = { ...operation, actor: { ...grant.holder, instance: signer.instance },
    sessionId: identity.sessionId, grantId: grant.id, policy };
  const publicKey = active.find(key => operatorKeyId(key) === grant.holder.keyId)!;
  const signature = verifyOperatorPossession(admission, signer, grant.holder.keyId, [publicKey]);
  return { admission, signature, ...(operation.resultDigest ? { publicKey } : {}) };
}

/** Verify historical state against the key pinned by its original owner grant. */
export function verifiesHarnessResult(events: readonly Event[], proof: ReturnType<typeof authorizeHarnessOperation>,
  result: { id: string; action: string; target: string; capability: Capability; digest: string }): boolean {
  const { admission, signature, publicKey } = proof;
  const { instance, ...holder } = admission.actor;
  const grant = findGrant(events, admission.grantId);
  return grant !== undefined && grant.capability === result.capability && grant.policy === policy && admission.policy === policy &&
    grant.startsAt <= admission.at && admission.at < grant.expiresAt && operationDigest(holder) === operationDigest(grant.holder) &&
    admission.id === result.id && admission.action === result.action && admission.target === result.target &&
    admission.resultDigest === result.digest && signature.by === instance && publicKey !== undefined &&
    operatorKeyId(publicKey) === grant.holder.keyId && verifyCanonical(admission, signature, publicKey);
}

export function operationDigest(value: unknown): string {
  return digestBytes(canonicalize(value));
}
