// CM-VAULT V1a encrypted vault storage (design r3 sections 3.1, 5.1, 5.2 and
// 5.3; erratum r4 sections 3-4): one local sealed container file. Opening a
// container never unseals it. Locking at startup is a configurable policy with
// the safe default `locked` (owner ruling 5), an ordinary desktop keyring is
// not a key release, and this slice carries no release path at all (V1c), so a
// restart always comes up locked. V1b (witness, snapshots) and V1c (trusted UI,
// key release) are absent here on purpose. Only identifiers, sizes and sealed
// blobs appear in this module: a value enters a call and never a log.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  decodeVaultBase64, encodeVaultBase64, isVaultHostGeneration, isVaultIdentifier, parseVaultContainer,
  serializeVaultContainer, vaultContainerMetadata, writeVaultContainerFile, VAULT_KEK_SALT_BYTES,
  type VaultContainerDocument, type VaultStoreMetadata,
} from './container.js';
import { isVaultPlainRecord, resolveVaultStartupState, VAULT_MAX_SNAPSHOT_BYTES } from './core.js';
import { deriveVaultKek, sealVaultBytes, VAULT_KEK_CHECK_PLAINTEXT, VAULT_KEY_BYTES, vaultKekCheckAad } from './seal.js';

export type VaultStoreOpenRefusalCode =
  | 'OPEN_INVALID' | 'CONTAINER_NOT_FOUND' | 'CONTAINER_EXISTS' | 'CONTAINER_INVALID'
  | 'STARTUP_INVALID' | 'STARTUP_AUTHORIZATION_REQUIRED' | 'STORE_UNAVAILABLE' | 'STORE_CLOSED';

/** One open container handle. It is born locked and only an explicit key
 * release unlocks it; closing it drops every derived key. */
export interface VaultStore {
  readonly filePath: string;
  readonly locked: boolean;
  metadata(): VaultStoreMetadata;
  close(): void;
}

export type VaultStoreOpenResult =
  | {
    readonly ok: true;
    readonly store: VaultStore;
    readonly locked: true;
    readonly startupMode: 'locked' | 'unattended';
    readonly metadata: VaultStoreMetadata;
  }
  | { readonly ok: false; readonly code: VaultStoreOpenRefusalCode; readonly reason: string };

export interface VaultStoreOpenInput {
  readonly filePath: string;
  readonly create?: { readonly vaultId: string; readonly hostGeneration?: number; readonly vmk: Uint8Array };
  readonly startup?: unknown;
}

const OPEN_KEYS = new Set(['filePath', 'create', 'startup']);
const CREATE_KEYS = new Set(['vaultId', 'hostGeneration', 'vmk']);

const refuseOpen = (code: VaultStoreOpenRefusalCode, reason: string): VaultStoreOpenResult =>
  ({ ok: false, code, reason });

/** Enrol a new container: a fresh salt and a verifier sealed under the KEK
 * derived from the released VMK. The VMK is never stored. */
const createDocument = (input: { vaultId: string; hostGeneration: number; vmk: Uint8Array }): VaultContainerDocument => {
  const salt = new Uint8Array(randomBytes(VAULT_KEK_SALT_BYTES));
  const kek = deriveVaultKek(input.vmk, salt);
  try {
    const verifier = sealVaultBytes(kek, Buffer.from(VAULT_KEK_CHECK_PLAINTEXT, 'utf8'),
      vaultKekCheckAad(input.vaultId, input.hostGeneration));
    return Object.freeze({
      vaultId: input.vaultId, hostGeneration: input.hostGeneration,
      salt: encodeVaultBase64(salt), kekCheck: encodeVaultBase64(verifier),
      wallets: Object.freeze([]), versions: Object.freeze([]),
    });
  } finally {
    kek.fill(0);
  }
};

/** Open, or enrol, one vault container. Every successful result is locked: the
 * resolved startup mode is reported, never applied as an unlock. */
export function openVaultStore(input: unknown): VaultStoreOpenResult {
  if (!isVaultPlainRecord(input) || !Object.keys(input).every((key) => OPEN_KEYS.has(key))) {
    return refuseOpen('OPEN_INVALID', 'open input is not a closed record');
  }
  const filePath = input.filePath;
  if (typeof filePath !== 'string' || filePath.length === 0) return refuseOpen('OPEN_INVALID', 'filePath is required');
  const startup = resolveVaultStartupState(input.startup);
  if (!startup.ok) return refuseOpen(startup.code, startup.reason);

  const create = input.create;
  if (create !== undefined && (!isVaultPlainRecord(create) || !Object.keys(create).every((key) => CREATE_KEYS.has(key)) ||
    !isVaultIdentifier(create.vaultId) || !(create.vmk instanceof Uint8Array) || create.vmk.byteLength !== VAULT_KEY_BYTES ||
    (create.hostGeneration !== undefined && !isVaultHostGeneration(create.hostGeneration)))) {
    return refuseOpen('OPEN_INVALID', 'create input is not a closed enrollment record');
  }
  let exists: boolean;
  try {
    exists = existsSync(filePath);
  } catch {
    return refuseOpen('STORE_UNAVAILABLE', 'container path is unreadable');
  }
  if (create !== undefined && exists) return refuseOpen('CONTAINER_EXISTS', 'a container already exists at this path');
  if (create === undefined && !exists) return refuseOpen('CONTAINER_NOT_FOUND', 'no container exists at this path');

  let document: VaultContainerDocument;
  let text: string;
  if (create !== undefined) {
    document = createDocument({
      vaultId: create.vaultId,
      hostGeneration: create.hostGeneration === undefined ? 1 : create.hostGeneration,
      vmk: create.vmk,
    });
    text = serializeVaultContainer(document);
  } else {
    try {
      if (statSync(filePath).size > VAULT_MAX_SNAPSHOT_BYTES) {
        return refuseOpen('CONTAINER_INVALID', 'container exceeds the complete encrypted state ceiling');
      }
      text = readFileSync(filePath, 'utf8');
    } catch {
      return refuseOpen('STORE_UNAVAILABLE', 'container is unreadable');
    }
    const parsed = parseVaultContainer(text);
    if (parsed === undefined) return refuseOpen('CONTAINER_INVALID', 'container is outside the closed format');
    document = parsed;
  }
  const snapshotBytes = Buffer.byteLength(text, 'utf8');
  if (snapshotBytes > VAULT_MAX_SNAPSHOT_BYTES) {
    return refuseOpen('CONTAINER_INVALID', 'container exceeds the complete encrypted state ceiling');
  }
  if (create !== undefined) {
    try {
      writeVaultContainerFile(filePath, text);
    } catch {
      return refuseOpen('STORE_UNAVAILABLE', 'container could not be written');
    }
  }

  const state = { closed: false };
  const store: VaultStore = {
    filePath,
    locked: true,
    metadata: () => vaultContainerMetadata(document, snapshotBytes),
    close: () => {
      state.closed = true;
    },
  };
  return {
    ok: true, store, locked: true,
    startupMode: startup.state.startupMode,
    metadata: vaultContainerMetadata(document, snapshotBytes),
  };
}
