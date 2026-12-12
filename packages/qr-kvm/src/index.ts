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
  MANIFEST_BINDING_BYTES,
  MANIFEST_FRAME_SEQ,
  MANIFEST_HEADER_BYTES,
  frameNonce,
  manifestBindingOf,
  openDroplet,
  openManifest,
} from './frames.js';
export type { DropletFrame, Manifest } from './frames.js';
export { TransferSealer } from './sealer.js';
export { Xoshiro128, mixSeed } from './prng.js';
export {
  SOLITON_C,
  SOLITON_DELTA,
  cumulativeWeights,
  robustSolitonDistribution,
  sampleDegree,
} from './soliton.js';
export {
  DEFAULT_EXPANSION,
  DEFAULT_LT_SEED,
  buildDroplets,
  dropletDegree,
  dropletIndices,
  xorInto,
} from './droplets.js';
export type { BuildDropletsInput, BuiltDroplets, Droplet } from './droplets.js';
export { LtDecoder } from './decoder.js';
export type { LtDecoderOptions, LtDroplet } from './decoder.js';
export {
  PAD_BUCKET_BYTES,
  padToBuckets,
  paddedLength,
  sha256,
  stripPadding,
  verifySha256,
} from './padding.js';
