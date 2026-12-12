import { describe, expect, it } from 'vitest';
import { type QrKvmError } from '../src/errors.js';
import { PSK_BYTES, createTransferKeys, type TransferKeys } from '../src/keys.js';
import { buildDroplets } from '../src/droplets.js';
import {
  COMPRESSION_NONE,
  DROPLET_HEADER_BYTES,
  FRAME_TYPE_MANIFEST,
  frameNonce,
  manifestBindingOf,
  openDroplet,
  type DropletFrame,
  type Manifest,
} from '../src/frames.js';
import { TransferSealer } from '../src/sealer.js';

/** Fixed throwaway fixture key: never a real secret, never printed. */
const FIXTURE_PSK = new Uint8Array(PSK_BYTES).fill(7);

const MANIFEST: Manifest = {
  fileSize: 2048,
  paddedSize: 2048,
  compression: COMPRESSION_NONE,
  blockSize: 256,
  blockCount: 8,
  sha256: new Uint8Array(32).map((_, index) => (index * 11 + 5) & 0xff),
  basename: 'export.csv',
};

function bufferOf(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

const BLOCK = bufferOf(256, 31);

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function errorOf(action: () => unknown): QrKvmError {
  try {
    action();
  } catch (error) {
    return error as QrKvmError;
  }
  throw new Error('expected the sealer to reject this frame');
}

function dropletOf(frameSeq: number, block: Uint8Array = BLOCK): DropletFrame {
  return { frameSeq, flags: 0, ltSeed: 0x1234, ltDegree: 2, block };
}

async function fixtureKeys(): Promise<TransferKeys> {
  return createTransferKeys(
    { psk: FIXTURE_PSK },
    {
      salt: new Uint8Array(32).fill(1),
      nonceBase: new Uint8Array(12).fill(2),
      transferId: new Uint8Array(6).fill(3),
    },
  );
}

/** The frame sequence a receiver reads off the wire, per frame type. */
function frameSeqOf(frame: Uint8Array): number {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return frame[2] === FRAME_TYPE_MANIFEST ? view.getUint32(54) : view.getUint32(10);
}

describe('single-use sealing context', () => {
  it('refuses to seal one frame sequence twice', async () => {
    const keys = await fixtureKeys();
    const sealer = new TransferSealer(keys);
    sealer.sealManifest(MANIFEST);
    sealer.sealDroplet(dropletOf(1));
    expect(errorOf(() => sealer.sealDroplet(dropletOf(1, bufferOf(256, 32)))).code).toBe(
      'nonce-reuse',
    );
    expect(errorOf(() => sealer.sealManifest(MANIFEST)).code).toBe('nonce-reuse');
  });

  it('refuses a droplet that would reuse the manifest nonce', async () => {
    const keys = await fixtureKeys();
    const sealer = new TransferSealer(keys);
    sealer.sealManifest(MANIFEST);
    expect(errorOf(() => sealer.sealDroplet(dropletOf(0))).code).toBe('nonce-reuse');
  });

  it('refuses a droplet before the authenticated manifest exists', async () => {
    const keys = await fixtureKeys();
    const sealer = new TransferSealer(keys);
    expect(errorOf(() => sealer.sealDroplet(dropletOf(1))).code).toBe('bad-manifest-binding');
  });

  it('never emits two frames under the same keystream', async () => {
    const keys = await fixtureKeys();
    const sealer = new TransferSealer(keys);
    sealer.sealManifest(MANIFEST);
    const first = sealer.sealDroplet(dropletOf(1));
    const second = sealer.sealDroplet(dropletOf(2));
    expect(first).not.toEqual(second);
    expect(first.subarray(DROPLET_HEADER_BYTES)).not.toEqual(second.subarray(DROPLET_HEADER_BYTES));
  });

  it('keeps every derived nonce distinct across a whole transfer', async () => {
    const keys = await fixtureKeys();
    const sealer = new TransferSealer(keys);
    const frames = [sealer.sealManifest(MANIFEST)];
    const { droplets } = buildDroplets({ data: bufferOf(2048, 41), blockSize: 256 });
    for (const droplet of droplets) frames.push(sealer.sealDroplet({ ...droplet, flags: 0 }));
    expect(frames).toHaveLength(droplets.length + 1);
    expect(sealer.frameCount).toBe(frames.length);
    const nonces = frames.map((frame) => hexOf(frameNonce(keys, frameSeqOf(frame))));
    expect(new Set(nonces).size).toBe(frames.length);
  });

  it('retransmits byte-identical ciphertext instead of re-sealing', async () => {
    const keys = await fixtureKeys();
    const sealer = new TransferSealer(keys);
    const manifestFrame = sealer.sealManifest(MANIFEST);
    const dropletFrame = sealer.sealDroplet(dropletOf(4));
    expect(sealer.resend(0)).toEqual(manifestFrame);
    expect(sealer.resend(4)).toEqual(dropletFrame);
    expect(errorOf(() => sealer.resend(5)).code).toBe('bad-frame-seq');
  });

  it('only opens a droplet inside the manifest that sealed it', async () => {
    const keys = await fixtureKeys();
    const transfer = new TransferSealer(keys);
    const manifestFrame = transfer.sealManifest(MANIFEST);
    const dropletFrame = transfer.sealDroplet(dropletOf(1));
    const binding = manifestBindingOf(manifestFrame);
    expect(binding).toEqual(transfer.binding);
    expect(openDroplet(keys, dropletFrame, binding)).toEqual(dropletOf(1));
    const foreign = new TransferSealer(keys);
    const foreignManifest = foreign.sealManifest({ ...MANIFEST, fileSize: 4096 });
    const foreignBinding = manifestBindingOf(foreignManifest);
    expect(errorOf(() => openDroplet(keys, dropletFrame, foreignBinding)).code).toBe('auth-failed');
  });
});
