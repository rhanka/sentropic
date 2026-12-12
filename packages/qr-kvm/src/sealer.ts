import { QrKvmError } from './errors.js';
import type { TransferKeys } from './keys.js';
import {
  MANIFEST_FRAME_SEQ,
  frameNonce,
  manifestBindingOf,
  sealDroplet,
  sealManifest,
  type DropletFrame,
  type Manifest,
} from './frames.js';

/**
 * Single-use sealing context for one transfer.
 *
 * A frame is sealed exactly once, under the nonce derived from its frame sequence, so no two
 * emitted frames can share a nonce: the manifest owns sequence 0 and every droplet claims its
 * own. Retransmission replays `resend()` and never re-encrypts. A claimed sequence stays burned
 * even when the seal itself is rejected, because a nonce is spent as soon as it exists.
 */
export class TransferSealer {
  private readonly keys: TransferKeys;
  private readonly frames = new Map<number, Uint8Array>();
  private readonly nonces = new Set<string>();
  private manifest: Uint8Array | null = null;

  constructor(keys: TransferKeys) {
    this.keys = keys;
  }

  /** Frames sealed so far, manifest included. */
  get frameCount(): number {
    return this.frames.size;
  }

  /** The manifest binding every droplet of this transfer is sealed against. */
  get binding(): Uint8Array {
    if (!this.manifest) {
      throw new QrKvmError('bad-manifest-binding', 'no authenticated manifest in this transfer');
    }
    return manifestBindingOf(this.manifest);
  }

  /** Seal the authenticated manifest once, at `frameSeq 0`, and open droplet admission. */
  sealManifest(manifest: Manifest): Uint8Array {
    this.claim(MANIFEST_FRAME_SEQ);
    const frame = sealManifest(this.keys, manifest);
    this.frames.set(MANIFEST_FRAME_SEQ, frame);
    this.manifest = frame;
    return frame;
  }

  /** Seal one droplet under its own sequence, bound to the manifest of this transfer. */
  sealDroplet(droplet: DropletFrame): Uint8Array {
    if (!this.manifest) {
      throw new QrKvmError(
        'bad-manifest-binding',
        'seal the authenticated manifest before any droplet',
      );
    }
    this.claim(droplet.frameSeq);
    const frame = sealDroplet(this.keys, droplet, this.binding);
    this.frames.set(droplet.frameSeq, frame);
    return frame;
  }

  /** The sealed bytes of an already sealed frame: retransmission, never re-encryption. */
  resend(frameSeq: number): Uint8Array {
    const frame = this.frames.get(frameSeq);
    if (!frame) {
      throw new QrKvmError('bad-frame-seq', `frame ${frameSeq} was never sealed in this transfer`);
    }
    return Uint8Array.from(frame);
  }

  /** Claim the one nonce of a frame, before any plaintext reaches the cipher. */
  private claim(frameSeq: number): void {
    if (this.frames.has(frameSeq)) {
      throw new QrKvmError(
        'nonce-reuse',
        `frame ${frameSeq} is already sealed: retransmission must replay it`,
      );
    }
    const nonce = Buffer.from(frameNonce(this.keys, frameSeq)).toString('hex');
    if (this.nonces.has(nonce)) {
      throw new QrKvmError(
        'nonce-reuse',
        `the nonce of frame ${frameSeq} is already used in this transfer`,
      );
    }
    this.nonces.add(nonce);
  }
}
