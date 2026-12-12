import { createCipheriv, createDecipheriv } from 'node:crypto';
import { QrKvmError } from './errors.js';
import { NONCE_BASE_BYTES, TRANSFER_ID_BYTES, type TransferKeys } from './keys.js';

/** Wire magic and version: `0x5301` (`S`, version 1). */
export const MAGIC_VERSION = 0x5301;
export const FRAME_TYPE_MANIFEST = 0x01;
export const FRAME_TYPE_DROPLET = 0x02;

export const MANIFEST_HEADER_BYTES = 58;
export const DROPLET_HEADER_BYTES = 14;
export const GCM_TAG_BYTES = 16;
export const DROPLET_META_BYTES = 6;

/** Droplet AAD binding: the GCM tag of the sealed manifest, so no droplet outlives its manifest. */
export const MANIFEST_BINDING_BYTES = GCM_TAG_BYTES;

export const COMPRESSION_NONE = 0x00;
export const COMPRESSION_BROTLI = 0x01;

/** The manifest is the only frame at sequence 0; every droplet starts at 1. */
export const MANIFEST_FRAME_SEQ = 0;
const MAX_FRAME_SEQ = 0xffffffff;

/** Authenticated manifest sealed once at `frameSeq = 0` and retransmitted byte-identically. */
export interface Manifest {
  fileSize: number;
  paddedSize: number;
  compression: number;
  blockSize: number;
  blockCount: number;
  sha256: Uint8Array;
  basename: string;
}

/** Authenticated droplet: fountain metadata plus one XORed source-block payload. */
export interface DropletFrame {
  frameSeq: number;
  flags: number;
  ltSeed: number;
  ltDegree: number;
  block: Uint8Array;
}

function assertFrameSeq(frameSeq: number): void {
  if (!Number.isInteger(frameSeq) || frameSeq < 0 || frameSeq > MAX_FRAME_SEQ) {
    throw new QrKvmError('bad-frame-seq', 'a frame sequence must be a uint32');
  }
}

function assertSecrets(keys: TransferKeys): void {
  if (keys.nonceBase.length !== NONCE_BASE_BYTES) {
    throw new QrKvmError('bad-secret-length', `nonceBase must be ${NONCE_BASE_BYTES} bytes`);
  }
  if (keys.transferId.length !== TRANSFER_ID_BYTES) {
    throw new QrKvmError('bad-secret-length', `transferId must be ${TRANSFER_ID_BYTES} bytes`);
  }
}

function assertBinding(binding: Uint8Array): void {
  if (!(binding instanceof Uint8Array) || binding.length !== MANIFEST_BINDING_BYTES) {
    throw new QrKvmError(
      'bad-manifest-binding',
      `a manifest binding must be ${MANIFEST_BINDING_BYTES} bytes`,
    );
  }
}

/** Per-frame nonce: `nonceBase XOR (0x0000000000000000 || frameSeq)`, never a counter on the wire. */
export function frameNonce(keys: TransferKeys, frameSeq: number): Uint8Array {
  assertSecrets(keys);
  assertFrameSeq(frameSeq);
  const nonce = Uint8Array.from(keys.nonceBase);
  nonce[8] ^= (frameSeq >>> 24) & 0xff;
  nonce[9] ^= (frameSeq >>> 16) & 0xff;
  nonce[10] ^= (frameSeq >>> 8) & 0xff;
  nonce[11] ^= frameSeq & 0xff;
  return nonce;
}

function seal(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(aad);
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return new Uint8Array(sealed);
}

function open(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  sealed: Uint8Array,
): Uint8Array {
  if (sealed.length < GCM_TAG_BYTES) {
    throw new QrKvmError('truncated', 'a sealed frame must carry a 16-byte GCM tag');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - GCM_TAG_BYTES));
  try {
    const plaintext = Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - GCM_TAG_BYTES)),
      decipher.final(),
    ]);
    return new Uint8Array(plaintext);
  } catch {
    throw new QrKvmError('auth-failed', 'frame authentication failed');
  }
}

function concat(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const frame = new Uint8Array(head.length + tail.length);
  frame.set(head, 0);
  frame.set(tail, head.length);
  return frame;
}

function checkClearHeader(frame: Uint8Array, expectedType: number, keys: TransferKeys): void {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  if (view.getUint16(0) !== MAGIC_VERSION) {
    throw new QrKvmError('bad-magic', 'unexpected wire magic or version');
  }
  if (frame[2] !== expectedType) {
    throw new QrKvmError('bad-frame-type', `expected frame type ${expectedType}`);
  }
  for (let offset = 0; offset < TRANSFER_ID_BYTES; offset++) {
    if (frame[4 + offset] !== keys.transferId[offset]) {
      throw new QrKvmError('bad-transfer-id', 'frame belongs to another transfer');
    }
  }
}

function encodeManifestBody(manifest: Manifest): Uint8Array {
  if (manifest.sha256.length !== 32) {
    throw new QrKvmError('bad-manifest', 'sha256 must be 32 bytes');
  }
  const basename = new TextEncoder().encode(manifest.basename);
  if (basename.length > 0xffff) {
    throw new QrKvmError('bad-manifest', 'basename must fit 65535 UTF-8 bytes');
  }
  const body = new Uint8Array(49 + basename.length);
  const view = new DataView(body.buffer);
  view.setUint32(0, manifest.fileSize);
  view.setUint32(4, manifest.paddedSize);
  body[8] = manifest.compression;
  view.setUint16(9, manifest.blockSize);
  view.setUint32(11, manifest.blockCount);
  body.set(manifest.sha256, 15);
  view.setUint16(47, basename.length);
  body.set(basename, 49);
  return body;
}

function decodeManifestBody(body: Uint8Array): Manifest {
  if (body.length < 49) {
    throw new QrKvmError('bad-manifest', 'a manifest body must carry the 49 fixed bytes');
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const basenameBytes = view.getUint16(47);
  if (body.length !== 49 + basenameBytes) {
    throw new QrKvmError('bad-manifest', 'manifest basename length does not match the body');
  }
  return {
    fileSize: view.getUint32(0),
    paddedSize: view.getUint32(4),
    compression: body[8] as number,
    blockSize: view.getUint16(9),
    blockCount: view.getUint32(11),
    sha256: Uint8Array.from(body.subarray(15, 47)),
    basename: new TextDecoder().decode(body.subarray(49)),
  };
}

/** Seal the authenticated manifest: the 58-byte clear header is the GCM AAD. */
export function sealManifest(keys: TransferKeys, manifest: Manifest): Uint8Array {
  assertSecrets(keys);
  const header = new Uint8Array(MANIFEST_HEADER_BYTES);
  const view = new DataView(header.buffer);
  view.setUint16(0, MAGIC_VERSION);
  header[2] = FRAME_TYPE_MANIFEST;
  header[3] = keys.kdfId;
  header.set(keys.transferId, 4);
  header.set(keys.salt, 10);
  header.set(keys.nonceBase, 42);
  view.setUint32(54, MANIFEST_FRAME_SEQ);
  return concat(header, seal(keys.key, frameNonce(keys, MANIFEST_FRAME_SEQ), header, encodeManifestBody(manifest)));
}

/** Open a manifest frame; any header, AAD or tag deviation is rejected before use. */
export function openManifest(keys: TransferKeys, frame: Uint8Array): Manifest {
  if (frame.length < MANIFEST_HEADER_BYTES + GCM_TAG_BYTES + 49) {
    throw new QrKvmError('truncated', 'a manifest frame must carry the header, the body and the tag');
  }
  const header = frame.subarray(0, MANIFEST_HEADER_BYTES);
  checkClearHeader(header, FRAME_TYPE_MANIFEST, keys);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint32(54) !== MANIFEST_FRAME_SEQ) {
    throw new QrKvmError('bad-frame-seq', 'a manifest frame only exists at frameSeq 0');
  }
  const body = open(keys.key, frameNonce(keys, MANIFEST_FRAME_SEQ), header, frame.subarray(MANIFEST_HEADER_BYTES));
  return decodeManifestBody(body);
}

/** Seal one droplet: the AAD is the 14-byte clear header plus the manifest binding. */
export function sealDroplet(
  keys: TransferKeys,
  droplet: DropletFrame,
  binding: Uint8Array,
): Uint8Array {
  assertSecrets(keys);
  assertBinding(binding);
  assertFrameSeq(droplet.frameSeq);
  if (droplet.frameSeq === MANIFEST_FRAME_SEQ) {
    throw new QrKvmError('bad-frame-seq', 'a droplet must not reuse the manifest frame sequence');
  }
  if (!Number.isInteger(droplet.ltSeed) || droplet.ltSeed < 0 || droplet.ltSeed > MAX_FRAME_SEQ) {
    throw new QrKvmError('bad-droplet', 'ltSeed must be a uint32');
  }
  if (!Number.isInteger(droplet.ltDegree) || droplet.ltDegree < 1 || droplet.ltDegree > 0xffff) {
    throw new QrKvmError('bad-droplet', 'ltDegree must be a uint16 >= 1');
  }
  if (!Number.isInteger(droplet.flags) || droplet.flags < 0 || droplet.flags > 0xff) {
    throw new QrKvmError('bad-droplet', 'flags must be one byte');
  }
  if (droplet.block.length === 0) {
    throw new QrKvmError('bad-droplet', 'a droplet must carry at least one payload byte');
  }
  const header = new Uint8Array(DROPLET_HEADER_BYTES);
  const view = new DataView(header.buffer);
  view.setUint16(0, MAGIC_VERSION);
  header[2] = FRAME_TYPE_DROPLET;
  header[3] = droplet.flags;
  header.set(keys.transferId, 4);
  view.setUint32(10, droplet.frameSeq);
  const payload = new Uint8Array(DROPLET_META_BYTES + droplet.block.length);
  const payloadView = new DataView(payload.buffer);
  payloadView.setUint32(0, droplet.ltSeed);
  payloadView.setUint16(4, droplet.ltDegree);
  payload.set(droplet.block, DROPLET_META_BYTES);
  const aad = concat(header, binding);
  return concat(header, seal(keys.key, frameNonce(keys, droplet.frameSeq), aad, payload));
}

/**
 * The binding every droplet must present: the GCM tag of the sealed manifest frame. That tag
 * exists only once the manifest is authenticated, so a droplet is admitted inside that exact
 * manifest and nowhere else.
 */
export function manifestBindingOf(sealedManifest: Uint8Array): Uint8Array {
  if (sealedManifest.length < MANIFEST_HEADER_BYTES + GCM_TAG_BYTES + 49) {
    throw new QrKvmError('truncated', 'a manifest frame must carry the header, the body and the tag');
  }
  return Uint8Array.from(sealedManifest.subarray(sealedManifest.length - GCM_TAG_BYTES));
}

/** Open a droplet frame; a blurred, torn or injected frame never reaches the LT decoder. */
export function openDroplet(keys: TransferKeys, frame: Uint8Array, binding: Uint8Array): DropletFrame {
  assertBinding(binding);
  const minimum = DROPLET_HEADER_BYTES + DROPLET_META_BYTES + GCM_TAG_BYTES + 1;
  if (frame.length < minimum) {
    throw new QrKvmError('truncated', `a droplet frame needs at least ${minimum} bytes`);
  }
  const header = frame.subarray(0, DROPLET_HEADER_BYTES);
  checkClearHeader(header, FRAME_TYPE_DROPLET, keys);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const frameSeq = view.getUint32(10);
  if (frameSeq === MANIFEST_FRAME_SEQ) {
    throw new QrKvmError('bad-frame-seq', 'a droplet must not reuse the manifest frame sequence');
  }
  const aad = concat(header, binding);
  const payload = open(keys.key, frameNonce(keys, frameSeq), aad, frame.subarray(DROPLET_HEADER_BYTES));
  if (payload.length < DROPLET_META_BYTES + 1) {
    throw new QrKvmError('bad-droplet', 'a droplet payload must carry its metadata and a payload byte');
  }
  const payloadView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    frameSeq,
    flags: header[3] as number,
    ltSeed: payloadView.getUint32(0),
    ltDegree: payloadView.getUint16(4),
    block: Uint8Array.from(payload.subarray(DROPLET_META_BYTES)),
  };
}
