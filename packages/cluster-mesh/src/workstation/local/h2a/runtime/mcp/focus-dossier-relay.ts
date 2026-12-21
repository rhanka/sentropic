import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withWriterMutation } from "../handover/mutation.js";
import { ensureDurableDirectory, syncFile } from "../identity/durable.js";
import { identityKeyPaths } from "../identity/live.js";
import type { LocalStore } from "../local-files/store.js";
import type { H2ASendSigner } from "../send.js";

/** Same formula as the H-2 ledger `relay` field: one relay per root. */
export const dossierReturnRelayInstance = (root: string) =>
  `focus:dossier-return:${createHash("sha256").update(root).digest("hex").slice(0, 12)}`;

const spkiDer = (pem: string) => createPublicKey(pem).export({ format: "der", type: "spki" }).toString("base64");
const mismatch = (instance: string): never => { throw new Error(`dossier_return_relay_key_mismatch: ${instance}`); };

/** Atomic no-clobber publish: a complete file appears at `path`, or EEXIST (a concurrent writer won). */
function publish(path: string, content: string, mode: number): boolean {
  const temp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(temp, content, { encoding: "utf8", mode, flag: "wx" });
    syncFile(temp);
    linkSync(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * W-1 (C7, C8, C11): the root's transport-only relay identity for the dossier return flow.
 * - It signs `decision-answer` envelopes as AGENTS. It never stands for the owner and is never PRINCIPAL.
 * - Storage: private key at `identityKeyPaths(root, relay).privateKeyPath`, mode 0600, written no-clobber.
 * - Receivers learn the public key from this root's registry: `store.listInstanceKeys(relay)` (active keys).
 * - Fail-closed (C11): a registered relay whose local key is missing or matches no active key is refused;
 *   a new key is never generated behind a registered public key. A non-AGENTS registration is refused.
 * - Rotation (documented, not built in v1): `addInstanceKey` the new public key, move the private key,
 *   then `revokeInstanceKey` the old one; receivers verify against any active key (H-5).
 */
export function ensureDossierReturnRelay(store: LocalStore): H2ASendSigner {
  const root = store.paths.root;
  const instance = dossierReturnRelayInstance(root);
  return withWriterMutation(root, "dossier-return", () => {
    const { privateKeyPath, publicKeyPath } = identityKeyPaths(root, instance);
    const check = (privateKeyPem: string): H2ASendSigner => {
      const registered = store.findInstance(instance);
      if (registered && (registered.roles.length !== 1 || registered.roles[0] !== "AGENTS")) {
        throw new Error(`dossier_return_relay_not_agents: ${instance}`);
      }
      const own = spkiDer(privateKeyPem);
      if (!store.listInstanceKeys(instance).some((key) => spkiDer(key) === own)) mismatch(instance);
      return { instance, privateKeyPem };
    };
    const existing = store.findInstance(instance);
    if (existing) {
      if (!existsSync(privateKeyPath)) mismatch(instance);
      return check(readFileSync(privateKeyPath, "utf8"));
    }
    if (!existsSync(privateKeyPath)) {
      const { privateKey } = generateKeyPairSync("ed25519");
      ensureDurableDirectory(join(root, "keys"));
      publish(privateKeyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString(), 0o600);
    }
    const privateKeyPem = readFileSync(privateKeyPath, "utf8");
    const publicKeyPem = createPublicKey(privateKeyPem).export({ format: "pem", type: "spki" }).toString();
    publish(publicKeyPath, publicKeyPem, 0o644);
    store.registerInstance({
      id: instance, instance, name: "Dossier return relay", roles: ["AGENTS"], scopes: ["scope:default"], capabilities: [],
      endpoints: [{ kind: "local-files", uri: `file://${root}` }], publicKeys: [publicKeyPem], acceptedPolicies: [],
      createdAt: new Date().toISOString()
    });
    return check(privateKeyPem);
  });
}
