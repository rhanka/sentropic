export { QrKvmError, type QrKvmErrorCode } from './errors.js';
export { BASE45_ALPHABET, Base45Error, decodeBase45, encodeBase45 } from './base45.js';
export {
  HKDF_INFO,
  KDF_PASSPHRASE,
  KDF_PSK,
  KEY_BYTES,
  NONCE_BASE_BYTES,
  PSK_BYTES,
  SALT_BYTES,
  SCRYPT_PARAMS,
  TRANSFER_ID_BYTES,
  createTransferKeys,
  derivePassphraseKey,
  deriveTransferKey,
  generatePsk,
  generateTransferSecrets,
} from './keys.js';
export type {
  DeriveTransferKeyInput,
  TransferKeys,
  TransferSecretInput,
  TransferSecrets,
} from './keys.js';
export {
  COMPRESSION_BROTLI,
  COMPRESSION_NONE,
  DROPLET_HEADER_BYTES,
  DROPLET_META_BYTES,
  FRAME_TYPE_DROPLET,
  FRAME_TYPE_MANIFEST,
  GCM_TAG_BYTES,
  MAGIC_VERSION,
  MANIFEST_HEADER_BYTES,
  frameNonce,
  openDroplet,
  openManifest,
  sealDroplet,
  sealManifest,
} from './frames.js';
export type { DropletFrame, Manifest } from './frames.js';
