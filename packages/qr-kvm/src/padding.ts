import { createHash, timingSafeEqual } from 'node:crypto';
import { QrKvmError } from './errors.js';

/** Plaintext is padded inside the encryption to whole 64 KiB buckets, hiding its exact length. */
export const PAD_BUCKET_BYTES = 64 * 1024;

/** Padded length: at least one bucket, rounded up to the next bucket. */
export function paddedLength(fileSize: number, bucket: number = PAD_BUCKET_BYTES): number {
  if (!Number.isInteger(fileSize) || fileSize < 0) {
    throw new QrKvmError('bad-padding', 'a plaintext size must be a non-negative integer');
  }
  return Math.max(1, Math.ceil(fileSize / bucket)) * bucket;
}

/** Zero-fill a plaintext up to its bucket length. */
export function padToBuckets(data: Uint8Array, bucket: number = PAD_BUCKET_BYTES): Uint8Array {
  const padded = new Uint8Array(paddedLength(data.length, bucket));
  padded.set(data, 0);
  return padded;
}

/** Strip the bucket padding back to the exact plaintext length. */
export function stripPadding(
  padded: Uint8Array,
  fileSize: number,
  bucket: number = PAD_BUCKET_BYTES,
): Uint8Array {
  if (padded.length === 0 || padded.length % bucket !== 0) {
    throw new QrKvmError('bad-padding', `a padded plaintext must be a whole number of ${bucket} buckets`);
  }
  if (!Number.isInteger(fileSize) || fileSize < 0 || fileSize > padded.length) {
    throw new QrKvmError('bad-padding', 'the plaintext size must fit the padded buffer');
  }
  return Uint8Array.from(padded.subarray(0, fileSize));
}

/** SHA-256 of the recovered bytes, compared against the authenticated manifest digest. */
export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

/** Fail closed unless the recovered plaintext matches the manifest digest. */
export function verifySha256(bytes: Uint8Array, expected: Uint8Array): void {
  if (expected.length !== 32) {
    throw new QrKvmError('bad-manifest', 'an expected SHA-256 must be 32 bytes');
  }
  if (!timingSafeEqual(sha256(bytes), expected)) {
    throw new QrKvmError('integrity', 'the recovered plaintext does not match the authenticated SHA-256');
  }
}
