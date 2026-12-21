/**
 * LH-01 node key, since LH-W22 increment 6 the default key of the keyring.
 *
 * The exported names are kept; the storage is `keyring.ts`:
 * - `loadNodeKey` returns the default key of the keyring. Its `fingerprint`
 *   is the clause 24 `keyId` (`XXXX-XXXX-XXXX-XXXX`), no longer the SHA-256
 *   hex of the DER/SPKI bytes.
 * - Key loss (Q-15): a missing or unreadable key is reported as a named
 *   state (`missing` / `invalid`, both `requiresEnrolment: true`). Load
 *   NEVER generates; only `generateNodeKey` creates, and only when absent.
 * - An LH-01 `node-key.json` is taken over by the keyring at the first load.
 */

import {
  deleteDefaultKey,
  generateDefaultKey,
  keyIdOfPublicKey,
  loadKey,
  loadKeyring,
  type NodeKeyOptions
} from "./keyring.js";

export { NODE_KEY_DIR, NODE_KEY_FILE, resolveNodeKeyDir, type NodeKeyOptions } from "./keyring.js";

export type NodeKeyLoadResult =
  | {
      readonly state: "present";
      readonly nodeId: string;
      readonly keyId: string;
      /** Equal to `keyId`. */
      readonly fingerprint: string;
      readonly publicKeyPem: string;
      readonly privateKeyPem: string;
      readonly createdAt: string;
    }
  | { readonly state: "missing"; readonly requiresEnrolment: true }
  | { readonly state: "invalid"; readonly requiresEnrolment: true };

export type NodeKeyStatus = "present" | "missing" | "invalid";

/** Clause 24 fingerprint of the public key: the `keyId` of the keyring. */
export function nodeKeyFingerprint(publicKeyPem: string): string {
  return keyIdOfPublicKey(publicKeyPem);
}

export function loadNodeKey(options: NodeKeyOptions = {}): NodeKeyLoadResult {
  const ring = loadKeyring(options);
  if (ring.state !== "present") return ring;
  const key = loadKey(ring.defaultKeyId, options);
  // A default key that is gone or unreadable is a loss, never a re-key.
  if (key.state !== "present") return { state: "invalid", requiresEnrolment: true };
  return {
    state: "present",
    nodeId: ring.nodeId,
    keyId: key.keyId,
    fingerprint: key.keyId,
    publicKeyPem: key.publicKeyPem,
    privateKeyPem: key.privateKeyPem,
    createdAt: key.createdAt
  };
}

export function readNodeKeyStatus(options: NodeKeyOptions = {}): NodeKeyStatus {
  return loadNodeKey(options).state;
}

/**
 * Create `node.json` and the default key when the keyring is empty; return
 * the existing default key when present. Never re-keys over a corrupt file:
 * that is `invalid` and stays `invalid` until the caller deletes and re-enrols.
 */
export function generateNodeKey(options: NodeKeyOptions = {}): NodeKeyLoadResult {
  const existing = loadNodeKey(options);
  if (existing.state !== "missing") return existing;
  // A refusal means a concurrent writer won the race: the reload keeps theirs.
  generateDefaultKey(options);
  return loadNodeKey(options);
}

/** Remove key material. Returns true when a file was removed. */
export function deleteNodeKey(options: NodeKeyOptions = {}): boolean {
  return deleteDefaultKey(options);
}
