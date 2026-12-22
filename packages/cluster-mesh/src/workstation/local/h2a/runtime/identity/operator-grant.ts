import { createPrivateKey, createPublicKey } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { signCanonical, verifyCanonical } from "../../signature.js";
import type { H2ASignature } from "../../types.js";
import type { H2ASendSigner } from "../send.js";
import { appendDurable, ensureDurableDirectory, syncFile } from "./durable.js";
import { digestBytes } from "./possession.js";

// Shared operator-grant primitives from the identity quarantine grant flow.
export const OPERATOR_GRANT_ISSUER = "owner-terminal";

export function operatorKeyId(pem: string): string {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("operator grants require Ed25519 keys");
  return digestBytes(key.export({ type: "spki", format: "der" }));
}

export function privateOperatorFile(file: string): string | undefined {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
      throw new Error("operator journal or key must be a private regular file owned by the current user");
    }
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function readOperatorJournal<T>(file: string): T[] {
  const bytes = privateOperatorFile(file) ?? "";
  if (bytes && !bytes.endsWith("\n")) throw new Error("operator journal has an incomplete record");
  return bytes.split("\n").filter(Boolean).map(line => JSON.parse(line) as T);
}

type Signed<T> = { body: T; signature: H2ASignature };

export function readSignedOperatorEvents<T>(file: string, pin: string): T[] {
  const events = readOperatorJournal<Signed<T>>(file);
  if (!events.length) return [];
  const key = privateOperatorFile(pin);
  if (!key) throw new Error("operator grant owner key is unpinned");
  operatorKeyId(key);
  return events.map(({ body, signature }) => {
    if (signature.by !== OPERATOR_GRANT_ISSUER || !verifyCanonical(body, signature, key)) {
      throw new Error("operator grant signature is invalid");
    }
    return body;
  });
}

export function ownerOperatorKeyId(privateKeyPem: string): string {
  return operatorKeyId(createPublicKey(createPrivateKey(privateKeyPem)).export({ type: "spki", format: "pem" }).toString());
}

export function appendSignedOperatorEvent<T>(file: string, pin: string, privateKeyPem: string, body: T): void {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the owner signing key must be Ed25519");
  const publicKey = createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
  const pinned = privateOperatorFile(pin);
  if (pinned && operatorKeyId(pinned) !== operatorKeyId(publicKey)) throw new Error("owner key does not match the operator pin");
  ensureDurableDirectory(dirname(pin));
  if (!pinned) {
    writeFileSync(pin, publicKey, { flag: "wx", mode: 0o600 });
    syncFile(pin);
  }
  ensureDurableDirectory(dirname(file));
  appendOperatorAudit(file, { body, signature: signCanonical(body, { by: OPERATOR_GRANT_ISSUER, privateKeyPem }) });
}

export function appendOperatorAudit(file: string, event: unknown): void {
  appendDurable(file, JSON.stringify(event) + "\n", () => true);
}

export function verifyOperatorPossession<T>(body: T, signer: H2ASendSigner, keyId: string, activeKeys: readonly string[]): H2ASignature {
  const signature = signCanonical(body, { by: signer.instance, privateKeyPem: signer.privateKeyPem });
  if (!activeKeys.some(key => operatorKeyId(key) === keyId && verifyCanonical(body, signature, key))) {
    throw new Error("caller does not possess the active grant key");
  }
  return signature;
}
