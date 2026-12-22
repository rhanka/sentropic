import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signCanonical, verifyCanonical } from "../../signature.js";
import { canonicalize } from "../../canonical.js";
import type { H2AActorRegistration, H2ASignature } from "../../types.js";
import type { LocalStore } from "../local-files/store.js";
import { withLockSync } from "../local-files/locks.js";
import type { H2ASendSigner } from "../send.js";
import { appendDurable, ensureDurableDirectory, syncFile } from "./durable.js";
import { digestBytes } from "./possession.js";

const capability = "identity.quarantine";
const policy = digestBytes("identity.quarantine/v1:apply:local-store:redundant-or-explicitly-poisoned");
const owner = "owner-terminal";
const directory = (root: string) => join(root, "identity", "quarantine-grants");
const registryLock = (root: string) => join(root, "registry", ".lock");

interface Grant {
  readonly kind: "GRANT";
  readonly version: 1;
  readonly id: string;
  readonly capability: typeof capability;
  readonly target: string;
  readonly holder: { instance: string; agentUuid: string; role: "AGENTS"; scope: string; keyId: string; bindingRevision: string };
  readonly issuer: { instance: typeof owner; role: "PRINCIPAL"; scope: string; keyId: string };
  readonly rootMandate: "identity-quarantine-owner-terminal";
  readonly policy: string;
  readonly exercise: "apply";
  readonly issue: false;
  readonly delegationDepth: 0;
  readonly startsAt: string;
  readonly expiresAt: string;
  readonly reason: string;
}

interface Revocation {
  readonly kind: "REVOKE";
  readonly version: 1;
  readonly id: string;
  readonly target: string;
  readonly at: string;
}

type Event = { readonly body: Grant | Revocation; readonly signature: H2ASignature };

function keyId(pem: string): string {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("quarantine grants require Ed25519 keys");
  return digestBytes(key.export({ type: "spki", format: "der" }));
}

function bindingRevision(registration: H2AActorRegistration): string {
  return digestBytes(canonicalize({ instance: registration.instance, agentUuid: registration.agentUuid, createdAt: registration.createdAt }));
}

function readEvents(root: string): Event[] {
  const dir = directory(root);
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return [];
  const key = readFileSync(join(dir, "owner.pub.pem"), "utf8");
  const bytes = readFileSync(file, "utf8");
  if (bytes && !bytes.endsWith("\n")) throw new Error("quarantine grant journal is incomplete");
  return bytes.split("\n").filter(Boolean).map(line => {
    const event: Event = JSON.parse(line);
    if (event.signature.by !== owner || !verifyCanonical(event.body, event.signature, key) ||
        event.body.version !== 1 || event.body.target !== root ||
        (event.body.kind !== "GRANT" && event.body.kind !== "REVOKE") ||
        (event.body.kind === "GRANT" && event.body.issuer.keyId !== keyId(key))) {
      throw new Error("quarantine grant journal signature or scope is invalid");
    }
    return event;
  });
}

/** Called only after the CLI's owner-terminal guard. The owner's private key
 * is supplied for this command and never written to the bus. */
export function writeQuarantineGrant(store: LocalStore, privateKeyPem: string, input:
  { instance: string; expiresAt: string } | { revoke: string }): Grant | Revocation {
  const root = realpathSync(store.paths.root);
  return withLockSync(registryLock(root), () => {
    const privateKey = createPrivateKey(privateKeyPem);
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("the owner signing key must be Ed25519");
    const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
    const issuerKeyId = keyId(publicKey);
    const now = new Date();
    const dir = directory(root);
    const pin = join(dir, "owner.pub.pem");
    const events = readEvents(root);
    if (existsSync(pin) && keyId(readFileSync(pin, "utf8")) !== issuerKeyId) throw new Error("the signing key does not match the pinned quarantine owner");
    let body: Grant | Revocation;
    if ("revoke" in input) {
      if (!events.some(event => event.body.kind === "GRANT" && event.body.id === input.revoke)) throw new Error("unknown quarantine grant ID");
      body = { kind: "REVOKE", version: 1, id: input.revoke, target: root, at: now.toISOString() };
    } else {
      const registration = store.findInstance(input.instance);
      if (registration?.instance !== input.instance || !registration.agentUuid) throw new Error("grant requires an exact registered instance with a stable agent UUID");
      const keys = store.listInstanceKeys(input.instance);
      if (keys.length !== 1) throw new Error("grant requires exactly one active holder key");
      const holderKeyId = keyId(keys[0]);
      if (holderKeyId === issuerKeyId) throw new Error("the operator's holder key must differ from the owner's signing key");
      const expires = new Date(input.expiresAt);
      if (!(expires.getTime() > now.getTime())) throw new Error("grant expiry must be in the future");
      body = {
        kind: "GRANT", version: 1, id: randomUUID(), capability, target: root,
        holder: { instance: registration.instance, agentUuid: registration.agentUuid, role: "AGENTS",
          scope: root, keyId: holderKeyId, bindingRevision: bindingRevision(registration) },
        issuer: { instance: owner, role: "PRINCIPAL", scope: root, keyId: issuerKeyId },
        rootMandate: "identity-quarantine-owner-terminal", policy, exercise: "apply", issue: false, delegationDepth: 0,
        startsAt: now.toISOString(), expiresAt: expires.toISOString(), reason: "Swarm operator mandate for identity slot quarantine"
      };
    }
    ensureDurableDirectory(dir);
    if (!existsSync(pin)) {
      writeFileSync(pin, publicKey, { flag: "wx", mode: 0o600 });
      syncFile(pin);
    }
    const event = { body, signature: signCanonical(body, { by: owner, privateKeyPem }) };
    appendDurable(join(dir, "events.jsonl"), JSON.stringify(event) + "\n", () => true);
    return body;
  }, { timeoutMs: 250 });
}

export interface QuarantineCaller {
  readonly signer: H2ASendSigner;
  readonly sessionId: string;
  readonly generation: string;
}

export interface QuarantineAdmission {
  readonly operation: {
    readonly id: string;
    readonly action: "identity.quarantine.apply";
    readonly at: string;
    readonly target: string;
    readonly slots: readonly string[] | null;
    readonly actor: Grant["holder"];
    readonly sessionId: string;
    readonly generation: string;
    readonly grantId: string;
    readonly policy: string;
  };
  readonly signature: H2ASignature;
}

export const QUARANTINE_GRANT_REQUIRED = "Identity quarantine apply requires an explicit owner-issued identity.quarantine grant for the current MCP signer.";

/** Sign a fresh, operation-bound challenge with the attachment's live signer.
 * The signature is checked against the active key pinned by the owner grant. */
export function authorizeQuarantine(store: LocalStore, caller: QuarantineCaller | undefined,
  slots: readonly string[] | undefined, id: string): QuarantineAdmission {
  const refuse = () => new Error(QUARANTINE_GRANT_REQUIRED);
  if (!caller) throw refuse();
  const root = realpathSync(store.paths.root);
  const registration = store.findInstance(caller.signer.instance);
  if (registration?.instance !== caller.signer.instance || !registration.agentUuid) throw refuse();
  const events = readEvents(root);
  const revoked = new Set(events.filter(event => event.body.kind === "REVOKE").map(event => event.body.id));
  const now = new Date().toISOString();
  const active = store.listInstanceKeys(registration.instance);
  for (const { body: grant } of events) {
    if (grant.kind !== "GRANT" || revoked.has(grant.id) || grant.capability !== capability || grant.policy !== policy ||
        grant.exercise !== "apply" || grant.issue !== false || grant.delegationDepth !== 0 ||
        grant.rootMandate !== "identity-quarantine-owner-terminal" || grant.issuer.instance !== owner ||
        grant.issuer.role !== "PRINCIPAL" || grant.issuer.scope !== root || grant.holder.role !== "AGENTS" ||
        grant.holder.scope !== root || grant.holder.instance !== registration.instance ||
        grant.holder.agentUuid !== registration.agentUuid || grant.holder.bindingRevision !== bindingRevision(registration) ||
        !(grant.startsAt <= now && now < grant.expiresAt)) continue;
    const operation = { id, action: "identity.quarantine.apply" as const, at: now, target: root, slots: slots ?? null,
      actor: grant.holder, sessionId: caller.sessionId, generation: caller.generation, grantId: grant.id, policy };
    const signature = signCanonical(operation, { by: caller.signer.instance, privateKeyPem: caller.signer.privateKeyPem });
    if (active.some(pem => keyId(pem) === grant.holder.keyId && verifyCanonical(operation, signature, pem))) return { operation, signature };
  }
  throw refuse();
}

export function withQuarantineGrantLock<T>(store: LocalStore, fn: () => T): T {
  return withLockSync(registryLock(store.paths.root), fn, { timeoutMs: 250 });
}
