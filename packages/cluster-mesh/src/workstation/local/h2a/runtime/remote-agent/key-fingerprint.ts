/**
 * WET-2 clause 24 key fingerprint, the single implementation shared by the
 * node keyring (`keyId`) and instance binding (`instanceFingerprint`).
 *
 * SHA-256 of the raw 32-byte Ed25519 public key, first ten bytes, base32
 * without padding, grouped as `XXXX-XXXX-XXXX-XXXX`.
 */

import { createHash, createPublicKey } from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function extractRawEd25519PublicKeyBase64(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ format: "der", type: "spki" });
  if (der.length !== 44 || !der.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error("not a valid Ed25519 SPKI public key");
  }
  return der.subarray(12).toString("base64");
}

export function formatWET2Fingerprint(rawPublicKeyBytes: Uint8Array): string {
  if (rawPublicKeyBytes.byteLength !== 32) {
    throw new Error("Ed25519 raw public key must be 32 bytes");
  }
  const first10 = createHash("sha256").update(rawPublicKeyBytes).digest().subarray(0, 10);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of first10) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}
