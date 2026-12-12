import { hkdfSync, randomBytes } from 'node:crypto';
import { QrKvmError } from './errors.js';

/** The only v1 key derivation: an ephemeral 256-bit pre-shared key through `hkdf`. */
export const KDF_PSK = 0x02;

export const KEY_BYTES = 32;
export const PSK_BYTES = 32;
export const SALT_BYTES = 32;
export const NONCE_BASE_BYTES = 12;
export const TRANSFER_ID_BYTES = 6;

/** Domain separation string bound into the HKDF expansion. */
export const HKDF_INFO = 'sentropic-qr-kvm-v1';

/** Per-export public secrets: safe to broadcast, useless without the shared secret. */
export interface TransferSecrets {
  salt: Uint8Array;
  nonceBase: Uint8Array;
  transferId: Uint8Array;
}

export interface TransferKeys extends TransferSecrets {
  kdfId: number;
  key: Uint8Array;
}

export interface DeriveTransferKeyInput {
  kdfId: number;
  salt: Uint8Array;
  psk?: Uint8Array;
}

/** v1 secrets: the generated pre-shared key only; a passphrase is deferred past v1. */
export interface TransferSecretInput {
  psk: Uint8Array;
}

function assertLength(value: Uint8Array | undefined, expected: number, label: string): void {
  if (!(value instanceof Uint8Array) || value.length !== expected) {
    throw new QrKvmError('bad-secret-length', `${label} must be ${expected} bytes`);
  }
}

/** 32 fresh bytes for the out-of-band pre-shared key. */
export function generatePsk(): Uint8Array {
  return new Uint8Array(randomBytes(PSK_BYTES));
}

/** Fresh per-export salt, nonce base and transfer id. */
export function generateTransferSecrets(): TransferSecrets {
  return {
    salt: new Uint8Array(randomBytes(SALT_BYTES)),
    nonceBase: new Uint8Array(randomBytes(NONCE_BASE_BYTES)),
    transferId: new Uint8Array(randomBytes(TRANSFER_ID_BYTES)),
  };
}

/** Derive the 32-byte `K_enc` from the pre-shared key and the per-export salt. */
export async function deriveTransferKey(input: DeriveTransferKeyInput): Promise<Uint8Array> {
  const { kdfId, salt } = input;
  assertLength(salt, SALT_BYTES, 'salt');
  if (kdfId !== KDF_PSK) {
    throw new QrKvmError('bad-kdf-id', `unknown key-derivation id ${kdfId}`);
  }
  if (input.psk === undefined || input.psk.length !== PSK_BYTES) {
    throw new QrKvmError('bad-psk-length', `a pre-shared key must be ${PSK_BYTES} bytes`);
  }
  return new Uint8Array(hkdfSync('sha256', input.psk, salt, HKDF_INFO, KEY_BYTES));
}

/** Build the full key set for one export, reusing caller-provided secrets when given. */
export async function createTransferKeys(
  secret: TransferSecretInput,
  secrets: TransferSecrets = generateTransferSecrets(),
): Promise<TransferKeys> {
  const key = await deriveTransferKey({ kdfId: KDF_PSK, salt: secrets.salt, psk: secret.psk });
  return { kdfId: KDF_PSK, key, ...secrets };
}
