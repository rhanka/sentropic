import { createHash, timingSafeEqual } from 'node:crypto';
import { QrKvmError } from './errors.js';

/**
 * Final-block alignment only: the plaintext is zero-filled up to the last whole fountain block,
 * and the exact file size stays public in the authenticated manifest, so no fixed bucket padding
 * inflates every transfer.
 */
export function paddedLength(fileSize: number, blockSize: number): number {
  assertBlockSize(blockSize);
  if (!Number.isInteger(fileSize) || fileSize < 0) {
    throw new QrKvmError('bad-padding', 'a plaintext size must be a non-negative integer');
  }
  return Math.max(1, Math.ceil(fileSize / blockSize)) * blockSize;
}

function assertBlockSize(blockSize: number): void {
  if (!Number.isInteger(blockSize) || blockSize < 1) {
    throw new QrKvmError('bad-padding', 'a block size must be a positive integer');
  }
}

/** Zero-fill a plaintext up to its final block. */
export function padToBlocks(data: Uint8Array, blockSize: number): Uint8Array {
  const padded = new Uint8Array(paddedLength(data.length, blockSize));
  padded.set(data, 0);
  return padded;
}

/** Strip the final-block padding back to the exact plaintext length. */
export function stripPadding(
  padded: Uint8Array,
  fileSize: number,
  blockSize: number,
): Uint8Array {
  assertBlockSize(blockSize);
  if (padded.length === 0 || padded.length % blockSize !== 0) {
    throw new QrKvmError(
      'bad-padding',
      `a padded plaintext must be a whole number of ${blockSize}-byte blocks`,
    );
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
