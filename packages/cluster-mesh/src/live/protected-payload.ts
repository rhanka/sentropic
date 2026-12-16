// Row 20 (L3a-L2) — Protected private payload encryption seam and disposable
// keyed fingerprints with strict no-plaintext fallback (SPEC_L3A §5.1; SPEC_LIVE §10).
// Keys remain strictly outside SQLite via an injected ContentProtectionKeyPort.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { StorageDeniedError, StorageInvalidCommandError } from '../storage/errors.js';
import {
  LOCAL_SEAL_ALGORITHMS,
  type LocalSealAlgorithm,
  type LocalSnapshotMetadataReason,
  type SealedSnapshotPayloadDto,
} from './codecs.js';

/**
 * Contract wire seal algorithm tag from `@sentropic/engram-live@0.2.0-pre.1`
 * (`LOCAL_SEAL_ALGORITHMS = ['fake-seal/1']`). Underlying key custody uses
 * authenticated AES-256-GCM encryption outside SQLite.
 */
export const LIVE_SEAL_ALGORITHM: LocalSealAlgorithm = LOCAL_SEAL_ALGORITHMS[0];
const INTERNAL_CIPHER = 'aes-256-gcm' as const;

export type LiveSealedPayloadEnvelope = Extract<SealedSnapshotPayloadDto, { readonly state: 'sealed' }>;
export type LiveMetadataOnlyPayload = Extract<SealedSnapshotPayloadDto, { readonly state: 'metadata-only' }>;
export type LiveProtectedPayloadResult = SealedSnapshotPayloadDto;
export type { LocalSnapshotMetadataReason };

export interface ContentProtectionKeyPort {
  isAvailable(): boolean;
  seal(targetKey: string, plaintext: Uint8Array): Promise<LiveSealedPayloadEnvelope | null>;
  open(envelope: LiveSealedPayloadEnvelope): Promise<Uint8Array>;
  revokeKeyRef(keyRef: string): Promise<void>;
  revokeTarget(targetKey: string): Promise<void>;
  disposableFingerprint(viewKey: string, data: Uint8Array): Promise<string | null>;
  revokeViewKey(viewKey: string): Promise<void>;
}

export interface InMemoryKeyProtectionPort extends ContentProtectionKeyPort {
  setAvailable(available: boolean): void;
  activeKeyCount(): number;
}

/**
 * Host-side in-memory AES-256-GCM key custody implementation (keys stay outside SQLite).
 * Each seal mints a fresh keyRef (or rotates per target) so revoking a superseded keyRef
 * immediately revokes decryptability without affecting newer snapshots.
 */
export const createInMemoryKeyProtectionPort = (): InMemoryKeyProtectionPort => {
  let available = true;
  const keysByRef = new Map<string, Buffer>();
  const refsByTarget = new Map<string, Set<string>>();
  const viewHmacKeys = new Map<string, Buffer>();

  const packAesGcm = (iv: Buffer, tag: Buffer, encrypted: Buffer): Uint8Array =>
    new Uint8Array(Buffer.concat([iv, tag, encrypted]));

  const unpackAesGcm = (packed: Uint8Array): { iv: Buffer; tag: Buffer; encrypted: Buffer } => {
    const buf = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
    if (buf.byteLength < 28) {
      throw new StorageInvalidCommandError('malformed sealed ciphertext envelope');
    }
    return {
      iv: buf.subarray(0, 12),
      tag: buf.subarray(12, 28),
      encrypted: buf.subarray(28),
    };
  };

  return {
    setAvailable(next: boolean): void {
      available = next;
    },
    activeKeyCount(): number {
      return keysByRef.size;
    },
    isAvailable(): boolean {
      return available;
    },
    async seal(targetKey: string, plaintext: Uint8Array): Promise<LiveSealedPayloadEnvelope | null> {
      if (!available) return null;
      const key = randomBytes(32);
      const iv = randomBytes(12);
      const keyRef = `key:${randomUUID()}`;
      const cipher = createCipheriv(INTERNAL_CIPHER, key, iv);
      cipher.setAAD(Buffer.from(targetKey, 'utf8'));
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();

      keysByRef.set(keyRef, key);
      let set = refsByTarget.get(targetKey);
      if (!set) {
        set = new Set<string>();
        refsByTarget.set(targetKey, set);
      }
      set.add(keyRef);

      return Object.freeze({
        state: 'sealed',
        algorithm: LIVE_SEAL_ALGORITHM,
        keyRef,
        ciphertext: packAesGcm(iv, tag, encrypted),
      });
    },
    async open(envelope: LiveSealedPayloadEnvelope): Promise<Uint8Array> {
      if (!available) {
        throw new StorageDeniedError('content protection key provider is unavailable');
      }
      if (envelope.algorithm !== LIVE_SEAL_ALGORITHM) {
        throw new StorageInvalidCommandError(`unsupported seal algorithm: ${envelope.algorithm}`);
      }
      const key = keysByRef.get(envelope.keyRef);
      if (!key) {
        throw new StorageDeniedError(`decryption denied: keyRef ${envelope.keyRef} is missing or revoked`);
      }
      // Find target AAD owning this keyRef
      let targetKey: string | null = null;
      for (const [candidate, refs] of refsByTarget.entries()) {
        if (refs.has(envelope.keyRef)) {
          targetKey = candidate;
          break;
        }
      }
      if (targetKey === null) {
        throw new StorageDeniedError(`decryption denied: target binding for ${envelope.keyRef} was revoked`);
      }
      const { iv, tag, encrypted } = unpackAesGcm(envelope.ciphertext);
      const decipher = createDecipheriv(INTERNAL_CIPHER, key, iv);
      decipher.setAAD(Buffer.from(targetKey, 'utf8'));
      decipher.setAuthTag(tag);
      try {
        const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
        return new Uint8Array(plain);
      } catch {
        throw new StorageDeniedError('decryption failed: ciphertext authentication error');
      }
    },
    async revokeKeyRef(keyRef: string): Promise<void> {
      const existing = keysByRef.get(keyRef);
      if (existing) {
        existing.fill(0);
        keysByRef.delete(keyRef);
      }
      for (const [target, refs] of refsByTarget.entries()) {
        refs.delete(keyRef);
        if (refs.size === 0) refsByTarget.delete(target);
      }
    },
    async revokeTarget(targetKey: string): Promise<void> {
      const refs = refsByTarget.get(targetKey);
      if (!refs) return;
      for (const ref of refs) {
        const k = keysByRef.get(ref);
        if (k) {
          k.fill(0);
          keysByRef.delete(ref);
        }
      }
      refsByTarget.delete(targetKey);
    },
    async disposableFingerprint(viewKey: string, data: Uint8Array): Promise<string | null> {
      if (!available) return null;
      let key = viewHmacKeys.get(viewKey);
      if (!key) {
        key = randomBytes(32);
        viewHmacKeys.set(viewKey, key);
      }
      return createHmac('sha256', key).update(data).digest('hex');
    },
    async revokeViewKey(viewKey: string): Promise<void> {
      const existing = viewHmacKeys.get(viewKey);
      if (existing) {
        existing.fill(0);
        viewHmacKeys.delete(viewKey);
      }
    },
  };
};

export class LiveProtectedPayloadStore {
  constructor(private readonly keyPort?: ContentProtectionKeyPort) {}

  async sealForTarget(targetKey: string, plaintext: Uint8Array): Promise<LiveProtectedPayloadResult> {
    if (!this.keyPort || !this.keyPort.isAvailable()) {
      return Object.freeze({ state: 'metadata-only', reason: 'metadata:no-key' });
    }
    const sealed = await this.keyPort.seal(targetKey, plaintext);
    if (!sealed) {
      return Object.freeze({ state: 'metadata-only', reason: 'metadata:no-key' });
    }
    return sealed;
  }

  async openSealed(envelope: LiveSealedPayloadEnvelope): Promise<Uint8Array> {
    if (!this.keyPort || !this.keyPort.isAvailable()) {
      throw new StorageDeniedError('content protection key provider is unavailable');
    }
    return this.keyPort.open(envelope);
  }

  async revokeKeyRef(keyRef: string): Promise<void> {
    if (this.keyPort) await this.keyPort.revokeKeyRef(keyRef);
  }

  async revokeTarget(targetKey: string): Promise<void> {
    if (this.keyPort) await this.keyPort.revokeTarget(targetKey);
  }

  async disposableFingerprint(viewKey: string, data: Uint8Array): Promise<string | null> {
    if (!this.keyPort) return null;
    return this.keyPort.disposableFingerprint(viewKey, data);
  }

  async revokeViewKey(viewKey: string): Promise<void> {
    if (this.keyPort) await this.keyPort.revokeViewKey(viewKey);
  }
}
