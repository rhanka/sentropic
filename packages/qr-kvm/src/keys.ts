import { hkdfSync, randomBytes, scrypt } from 'node:crypto';
import { QrKvmError } from './errors.js';

/** Passphrase mode: `scrypt` with a per-export random salt. */
export const KDF_PASSPHRASE = 0x01;
/** Recommended default: an ephemeral 256-bit pre-shared key through `hkdf`. */
export const KDF_PSK = 0x02;

export const KEY_BYTES = 32;
export const PSK_BYTES = 32;
export const SALT_BYTES = 32;
export const NONCE_BASE_BYTES = 12;
export const TRANSFER_ID_BYTES = 6;

/** Domain separation string bound into the HKDF expansion. */
export const HKDF_INFO = 'sentropic-qr-kvm-v1';

/** `N = 65536, r = 8, p = 1` is ~64 MiB of scrypt memory; 128 MiB is the hard ceiling. */
export const SCRYPT_PARAMS = { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 } as const;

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
  passphrase?: string;
}

export type TransferSecretInput = { psk: Uint8Array } | { passphrase: string };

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

/** Derive the 32-byte `K_enc` from either a pre-shared key or a passphrase. */
export async function deriveTransferKey(input: DeriveTransferKeyInput): Promise<Uint8Array> {
  const { kdfId, salt } = input;
  assertLength(salt, SALT_BYTES, 'salt');
  if (kdfId === KDF_PSK) {
    if (input.psk === undefined || input.psk.length !== PSK_BYTES) {
      throw new QrKvmError('bad-psk-length', `a pre-shared key must be ${PSK_BYTES} bytes`);
    }
    return new Uint8Array(hkdfSync('sha256', input.psk, salt, HKDF_INFO, KEY_BYTES));
  }
  if (kdfId === KDF_PASSPHRASE) {
    return derivePassphraseKey(input.passphrase ?? '', salt);
  }
  throw new QrKvmError('bad-kdf-id', `unknown key-derivation id ${kdfId}`);
}

/** Derive `K_enc` from a human passphrase with `scrypt` and the per-export salt. */
export async function derivePassphraseKey(
  passphrase: string,
  salt: Uint8Array,
): Promise<Uint8Array> {
  assertLength(salt, SALT_BYTES, 'salt');
  const normalized = passphrase.normalize('NFKC');
  if (normalized.trim().length === 0) {
    throw new QrKvmError('bad-passphrase', 'a passphrase must not be empty');
  }
  const derived = await new Promise<Buffer>((resolve, reject) => {
    scrypt(normalized, salt, KEY_BYTES, SCRYPT_PARAMS, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
  return new Uint8Array(derived);
}

/** Build the full key set for one export, reusing caller-provided secrets when given. */
export async function createTransferKeys(
  secret: TransferSecretInput,
  secrets: TransferSecrets = generateTransferSecrets(),
): Promise<TransferKeys> {
  const kdfId = 'psk' in secret ? KDF_PSK : KDF_PASSPHRASE;
  const key = await deriveTransferKey(
    'psk' in secret
      ? { kdfId, salt: secrets.salt, psk: secret.psk }
      : { kdfId, salt: secrets.salt, passphrase: secret.passphrase },
  );
  return { kdfId, key, ...secrets };
}
