import { describe, expect, it } from 'vitest';
import { Base45Error, QrKvmError } from '../src/errors.js';
import {
  KDF_PSK,
  PSK_BYTES,
  createTransferKeys,
  deriveTransferKey,
  type TransferKeys,
} from '../src/keys.js';
import {
  COMPRESSION_NONE,
  DROPLET_HEADER_BYTES,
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
  type Manifest,
} from '../src/frames.js';

/** Fixed throwaway fixture key: never a real secret, never printed. */
const FIXTURE_PSK = new Uint8Array(PSK_BYTES).fill(7);
const OTHER_PSK = new Uint8Array(PSK_BYTES).fill(9);

const FIXED_SHA256 = new Uint8Array(32).map((_, index) => (index * 7 + 3) & 0xff);

const MANIFEST: Manifest = {
  fileSize: 1024,
  paddedSize: 65536,
  compression: COMPRESSION_NONE,
  blockSize: 512,
  blockCount: 128,
  sha256: FIXED_SHA256,
  basename: 'export.csv',
};

const BLOCK = new Uint8Array(512).map((_, index) => (index * 31 + 11) & 0xff);

function errorOf(action: () => unknown): QrKvmError {
  try {
    action();
  } catch (error) {
    return error as QrKvmError;
  }
  throw new Error('expected the codec to reject this input');
}

async function fixtureKeys(): Promise<TransferKeys> {
  const secrets = {
    salt: new Uint8Array(32).fill(1),
    nonceBase: new Uint8Array(12).fill(2),
    transferId: new Uint8Array(6).fill(3),
  };
  return createTransferKeys({ psk: FIXTURE_PSK }, secrets);
}

function flipped(frame: Uint8Array, offset: number): Uint8Array {
  const copy = Uint8Array.from(frame);
  copy[offset] ^= 0xff;
  return copy;
}

describe('manifest frame', () => {
  it('round-trips an authenticated manifest', async () => {
    const keys = await fixtureKeys();
    const frame = sealManifest(keys, MANIFEST);
    expect(openManifest(keys, frame)).toEqual(MANIFEST);
  });

  it('lays out the 58-byte clear AAD header', async () => {
    const keys = await fixtureKeys();
    const frame = sealManifest(keys, MANIFEST);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect(view.getUint16(0)).toBe(MAGIC_VERSION);
    expect(frame[2]).toBe(FRAME_TYPE_MANIFEST);
    expect(frame[3]).toBe(KDF_PSK);
    expect(frame.subarray(4, 10)).toEqual(keys.transferId);
    expect(frame.subarray(10, 42)).toEqual(keys.salt);
    expect(frame.subarray(42, 54)).toEqual(keys.nonceBase);
    expect(view.getUint32(54)).toBe(0);
    expect(frame.length).toBeGreaterThan(MANIFEST_HEADER_BYTES + GCM_TAG_BYTES);
  });

  it('rejects tampered ciphertext', async () => {
    const keys = await fixtureKeys();
    const frame = sealManifest(keys, MANIFEST);
    expect(errorOf(() => openManifest(keys, flipped(frame, frame.length - 1))).code).toBe(
      'auth-failed',
    );
  });

  it('rejects a tampered salt inside the AAD', async () => {
    const keys = await fixtureKeys();
    const frame = sealManifest(keys, MANIFEST);
    expect(errorOf(() => openManifest(keys, flipped(frame, 10))).code).toBe('auth-failed');
  });

  it('rejects a tampered transfer id, frame type, magic and frame sequence', async () => {
    const keys = await fixtureKeys();
    const frame = sealManifest(keys, MANIFEST);
    expect(errorOf(() => openManifest(keys, flipped(frame, 4))).code).toBe('bad-transfer-id');
    expect(errorOf(() => openManifest(keys, flipped(frame, 2))).code).toBe('bad-frame-type');
    expect(errorOf(() => openManifest(keys, flipped(frame, 0))).code).toBe('bad-magic');
    expect(errorOf(() => openManifest(keys, flipped(frame, 57))).code).toBe('bad-frame-seq');
  });

  it('rejects a truncated frame', async () => {
    const keys = await fixtureKeys();
    const frame = sealManifest(keys, MANIFEST);
    expect(errorOf(() => openManifest(keys, frame.subarray(0, 100))).code).toBe('truncated');
    expect(errorOf(() => openManifest(keys, frame.subarray(0, frame.length - 3))).code).toBe(
      'auth-failed',
    );
  });

  it('rejects a wrong key', async () => {
    const keys = await fixtureKeys();
    const frame = sealManifest(keys, MANIFEST);
    const otherKey = await deriveTransferKey({
      kdfId: KDF_PSK,
      psk: OTHER_PSK,
      salt: keys.salt,
    });
    expect(errorOf(() => openManifest({ ...keys, key: otherKey }, frame)).code).toBe('auth-failed');
  });
});

describe('droplet frame', () => {
  it('round-trips an authenticated droplet', async () => {
    const keys = await fixtureKeys();
    const droplet = { frameSeq: 7, flags: 0, ltSeed: 0xdeadbeef, ltDegree: 3, block: BLOCK };
    const frame = sealDroplet(keys, droplet);
    expect(frame.length).toBe(DROPLET_HEADER_BYTES + 6 + BLOCK.length + GCM_TAG_BYTES);
    expect(openDroplet(keys, frame)).toEqual(droplet);
  });

  it('lays out the 14-byte clear AAD header', async () => {
    const keys = await fixtureKeys();
    const frame = sealDroplet(keys, {
      frameSeq: 0x01020304,
      flags: 1,
      ltSeed: 1,
      ltDegree: 2,
      block: BLOCK,
    });
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    expect(view.getUint16(0)).toBe(MAGIC_VERSION);
    expect(frame[2]).toBe(FRAME_TYPE_DROPLET);
    expect(frame[3]).toBe(1);
    expect(frame.subarray(4, 10)).toEqual(keys.transferId);
    expect(view.getUint32(10)).toBe(0x01020304);
  });

  it('rejects tampered ciphertext and tampered AAD', async () => {
    const keys = await fixtureKeys();
    const droplet = { frameSeq: 9, flags: 0, ltSeed: 1, ltDegree: 2, block: BLOCK };
    const frame = sealDroplet(keys, droplet);
    expect(errorOf(() => openDroplet(keys, flipped(frame, frame.length - 1))).code).toBe(
      'auth-failed',
    );
    expect(errorOf(() => openDroplet(keys, flipped(frame, 3))).code).toBe('auth-failed');
    expect(errorOf(() => openDroplet(keys, flipped(frame, 13))).code).toBe('auth-failed');
    expect(errorOf(() => openDroplet(keys, flipped(frame, 4))).code).toBe('bad-transfer-id');
  });

  it('rejects a wrong key', async () => {
    const keys = await fixtureKeys();
    const frame = sealDroplet(keys, { frameSeq: 1, flags: 0, ltSeed: 1, ltDegree: 1, block: BLOCK });
    const otherKey = await deriveTransferKey({
      kdfId: KDF_PSK,
      psk: OTHER_PSK,
      salt: keys.salt,
    });
    expect(errorOf(() => openDroplet({ ...keys, key: otherKey }, frame)).code).toBe('auth-failed');
  });
});

describe('frame nonces', () => {
  it('never repeats across 10 000 frames', async () => {
    const keys = await fixtureKeys();
    const seen = new Set<string>();
    for (let frameSeq = 0; frameSeq < 10_000; frameSeq++) {
      const nonce = frameNonce(keys, frameSeq);
      expect(nonce).toHaveLength(12);
      seen.add(Buffer.from(nonce).toString('hex'));
    }
    expect(seen.size).toBe(10_000);
  });

  it('leaves the transfer secrets untouched when sealing', async () => {
    const keys = await fixtureKeys();
    const before = { nonceBase: Uint8Array.from(keys.nonceBase), salt: Uint8Array.from(keys.salt) };
    sealManifest(keys, MANIFEST);
    sealDroplet(keys, { frameSeq: 1, flags: 0, ltSeed: 1, ltDegree: 1, block: BLOCK });
    expect(keys.nonceBase).toEqual(before.nonceBase);
    expect(keys.salt).toEqual(before.salt);
  });
});

describe('error surface', () => {
  it('exposes a code on both codec error families', () => {
    expect(new Base45Error('bad-alphabet', 'outside the alphabet')).toBeInstanceOf(QrKvmError);
  });
});
