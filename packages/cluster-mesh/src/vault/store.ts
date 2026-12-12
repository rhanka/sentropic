// CM-VAULT V1a encrypted vault storage (design r3 sections 3.1, 5.1, 5.2 and
// 5.3; erratum r4 sections 3-4): one local sealed container file. Opening a
// container never unseals it. Locking at startup is a configurable policy with
// the safe default `locked` (owner ruling 5), an ordinary desktop keyring is
// not a key release, and this slice carries no release path at all (V1c), so a
// restart always comes up locked. V1b (witness, snapshots) and V1c (trusted UI,
// key release) are absent here on purpose. Only identifiers, sizes and sealed
// blobs appear in this module: a value enters a call and never a log.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, unlinkSync } from 'node:fs';
import {
  createVaultContainerFile, decodeVaultBase64, encodeVaultBase64, isVaultFileError, isVaultHostGeneration,
  isVaultIdentifier, isVaultVersionNumber, parseVaultContainer, serializeVaultContainer, vaultContainerLockPath,
  vaultContainerMetadata, writeVaultContainerFile, VAULT_KEK_SALT_BYTES, VAULT_SEALED_KEY_BYTES,
  VAULT_SEALED_MIN_BYTES, VAULT_SEALED_VERIFIER_BYTES,
  type VaultContainerDocument, type VaultStoreMetadata,
} from './container.js';
import {
  applyVaultMutationChecked, isVaultPlainRecord, padVaultPlaintext, resolveVaultStartupState, unpadVaultPlaintext,
  VAULT_MAX_SNAPSHOT_BYTES,
} from './core.js';
import {
  deriveVaultKek, openVaultBytes, sealVaultBytes, VAULT_KEK_CHECK_PLAINTEXT, VAULT_KEY_BYTES, vaultKekCheckAad,
  vaultSecretRecordAad, vaultVersionDekAad, vaultWalletWekAad,
} from './seal.js';

export type VaultStoreOpenRefusalCode =
  | 'OPEN_INVALID' | 'CONTAINER_NOT_FOUND' | 'CONTAINER_EXISTS' | 'CONTAINER_INVALID' | 'CONTAINER_IN_USE'
  | 'STARTUP_INVALID' | 'STARTUP_AUTHORIZATION_REQUIRED' | 'STORE_UNAVAILABLE' | 'STORE_CLOSED';

/** One open container handle. It is born locked and only an explicit release of
 * already-unlocked key material unlocks it; closing it drops every derived key. */
export interface VaultStore {
  readonly filePath: string;
  readonly locked: boolean;
  metadata(): VaultStoreMetadata;
  unlock(input: unknown): VaultUnlockResult;
  /** Seal one immutable secret version and commit it atomically. */
  writeSecretVersion(input: unknown): VaultWriteResult;
  /** Open one stored version. Delivery and reveal authorization are later
   * lots; this is the daemon-side storage primitive. */
  unsealSecretVersion(input: unknown): VaultUnsealResult;
  lock(): void;
  close(): void;
}

export type VaultStoreRefusalCode =
  | 'STORE_LOCKED' | 'STORE_CLOSED' | 'STORE_UNAVAILABLE' | 'RECORD_INVALID' | 'VERSION_IMMUTABLE'
  | 'NOT_FOUND' | 'DECRYPT_FAILED' | 'PADDING_INVALID'
  | 'SECRET_VALUE_TOO_LARGE' | 'WALLET_LIMIT_EXCEEDED' | 'VERSION_LIMIT_EXCEEDED' | 'SNAPSHOT_TOO_LARGE'
  | 'MUTATION_INVALID';

export interface VaultSecretVersionRecord {
  readonly walletId: string;
  readonly secretId: string;
  readonly version: number;
  readonly value: Uint8Array;
}

export type VaultWriteResult =
  | { readonly ok: true; readonly metadata: VaultStoreMetadata }
  | { readonly ok: false; readonly code: VaultStoreRefusalCode; readonly reason: string };

export type VaultUnsealResult =
  | { readonly ok: true; readonly value: Uint8Array; readonly bucketBytes: number }
  | { readonly ok: false; readonly code: VaultStoreRefusalCode; readonly reason: string };

export type VaultUnlockResult =
  | { readonly ok: true; readonly locked: false }
  | {
    readonly ok: false;
    readonly code: 'UNLOCK_INVALID' | 'UNLOCK_REFUSED' | 'STORE_CLOSED';
    readonly reason: string;
  };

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
const UNLOCK_KEYS = new Set(['vmk']);
const RECORD_KEYS = new Set(['walletId', 'secretId', 'version', 'value']);
const REFERENCE_KEYS = new Set(['walletId', 'secretId', 'version']);

const refuseOpen = (code: VaultStoreOpenRefusalCode, reason: string): VaultStoreOpenResult =>
  ({ ok: false, code, reason });

type VaultContainerRead =
  | { readonly ok: true; readonly text: string }
  | {
    readonly ok: false;
    readonly code: 'CONTAINER_NOT_FOUND' | 'CONTAINER_INVALID' | 'STORE_UNAVAILABLE';
    readonly reason: string;
  };

/** One descriptor, read-only, never waiting for a peer and never following a
 * symlinked final component. `O_NONBLOCK` is what keeps a FIFO from blocking
 * the open before the descriptor can be validated; `O_NOFOLLOW` makes opening
 * a symlinked final component fail instead of following it; a platform without
 * the flags falls back to the checked open below. */
const VAULT_CONTAINER_OPEN_FLAGS = constants.O_RDONLY
  | ((constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0)
  | ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);

/** Read one container through a single descriptor: the regular-file check, the
 * size gate and the bytes all come from the opened file, and the read is
 * bounded to one byte past the measured size. A path that grew, shrank or was
 * swapped between the measurement and the read refuses instead of being
 * trusted, and nothing else is ever read from the path. Ownership, reading and
 * the later atomic replace address one file, so a path that is not exactly one
 * name for one regular file is refused rather than opened. */
const readVaultContainerText = (filePath: string): VaultContainerRead => {
  let handle: number;
  try {
    // A symlinked final component names another file through this path: the
    // alias would take a claim of its own while reading the same document, so
    // it is refused before anything is opened through it. `O_NOFOLLOW` below
    // repeats the refusal atomically, for a link that appeared in between.
    if (lstatSync(filePath).isSymbolicLink()) {
      return { ok: false, code: 'CONTAINER_INVALID', reason: 'container path is a symbolic link' };
    }
    handle = openSync(filePath, VAULT_CONTAINER_OPEN_FLAGS);
  } catch (error) {
    if (isVaultFileError(error, 'ENOENT')) {
      return { ok: false, code: 'CONTAINER_NOT_FOUND', reason: 'no container exists at this path' };
    }
    if (isVaultFileError(error, 'ELOOP')) {
      return { ok: false, code: 'CONTAINER_INVALID', reason: 'container path is a symbolic link' };
    }
    return { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container is unreadable' };
  }
  try {
    const stats = fstatSync(handle);
    if (!stats.isFile()) {
      return { ok: false, code: 'CONTAINER_INVALID', reason: 'container path is not a regular file' };
    }
    // One name for one container: a second hard link carries the same file
    // under another path, where it would take its own claim and its own
    // replacement history, so a shared file is refused instead of served.
    if (stats.nlink !== 1) {
      return { ok: false, code: 'CONTAINER_INVALID', reason: 'container path is not the only link to its file' };
    }
    if (stats.size > VAULT_MAX_SNAPSHOT_BYTES) {
      return { ok: false, code: 'CONTAINER_INVALID', reason: 'container exceeds the complete encrypted state ceiling' };
    }
    const buffer = Buffer.alloc(stats.size + 1);
    let read = 0;
    while (read < buffer.length) {
      const chunk = readSync(handle, buffer, read, buffer.length - read, read);
      if (chunk === 0) break;
      read += chunk;
    }
    if (read !== stats.size) {
      return { ok: false, code: 'CONTAINER_INVALID', reason: 'container changed while it was opened' };
    }
    return { ok: true, text: buffer.toString('utf8', 0, read) };
  } catch {
    return { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container is unreadable' };
  } finally {
    closeSync(handle);
  }
};

/** A key envelope of this format seals exactly one 32-byte key, so a released
 * key of any other width means the envelope is structurally impossible: it
 * refuses uniformly and nothing of it is kept. */
const requireVaultKeyWidth = (key: Uint8Array | undefined): Uint8Array | undefined => {
  if (key === undefined || key.byteLength !== VAULT_KEY_BYTES) {
    key?.fill(0);
    return undefined;
  }
  return key;
};

/** One exclusive owner per canonical container path in this process. A second
 * handle would serve its own cached document and silently drop the versions
 * the other one writes, so ownership lasts until `close()`. */
const containerOwners = new Map<string, object>();

type VaultStoreOwnership =
  | { readonly ok: true; readonly lockPath: string; readonly token: object }
  | { readonly ok: false; readonly code: 'CONTAINER_IN_USE' | 'STORE_UNAVAILABLE'; readonly reason: string };

/** Claim one container: the in-process registry first, then the on-disk
 * exclusive claim. Neither step reads the container itself, and a claim that
 * cannot be completed is withdrawn here: a sidecar file that outlived its
 * acquisition would refuse every later open of the container with no owner
 * left able to drop it. */
const claimVaultStoreOwnership = (filePath: string): VaultStoreOwnership => {
  const lockPath = vaultContainerLockPath(filePath);
  if (containerOwners.has(lockPath)) {
    return { ok: false, code: 'CONTAINER_IN_USE', reason: 'this process already holds a handle on this container' };
  }
  let handle: number;
  try {
    handle = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    return isVaultFileError(error, 'EEXIST')
      ? { ok: false, code: 'CONTAINER_IN_USE', reason: 'another process holds the exclusive lock on this container' }
      : { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container lock could not be taken' };
  }
  try {
    closeSync(handle);
  } catch {
    try {
      unlinkSync(lockPath);
    } catch {
      /* the claim file is already gone */
    }
    return { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container lock could not be taken' };
  }
  const token: object = Object.freeze({});
  containerOwners.set(lockPath, token);
  return { ok: true, lockPath, token };
};

/** Drop one claim, best effort. Only the holder that took it may drop it, so
 * a late `close()` of an already closed handle can never release the claim of
 * a newer one. */
const releaseVaultStoreOwnership = (ownership: { readonly lockPath: string; readonly token: object }): void => {
  if (containerOwners.get(ownership.lockPath) !== ownership.token) return;
  containerOwners.delete(ownership.lockPath);
  try {
    unlinkSync(ownership.lockPath);
  } catch {
    /* the claim file is already gone */
  }
};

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

/** Validate a closed enrollment record and hand it back typed, so the create
 * path never re-reads an unvalidated field. */
const enrollmentRecord = (value: unknown): { vaultId: string; hostGeneration?: number; vmk: Uint8Array } | undefined => {
  if (!isVaultPlainRecord(value) || !Object.keys(value).every((key) => CREATE_KEYS.has(key))) return undefined;
  const vaultId = value.vaultId;
  const hostGeneration = value.hostGeneration;
  const vmk = value.vmk;
  if (!isVaultIdentifier(vaultId) || !(vmk instanceof Uint8Array) || vmk.byteLength !== VAULT_KEY_BYTES) return undefined;
  if (hostGeneration !== undefined && !isVaultHostGeneration(hostGeneration)) return undefined;
  return { vaultId, hostGeneration, vmk };
};

type VaultContainerResolution =
  | { readonly ok: true; readonly document: VaultContainerDocument; readonly text: string }
  | { readonly ok: false; readonly code: VaultStoreOpenRefusalCode; readonly reason: string };

/** Resolve the document an open will serve: a fresh enrollment document, or
 * the container read back through one descriptor. Neither path writes. */
const resolveVaultContainer = (
  filePath: string, create: { vaultId: string; hostGeneration?: number; vmk: Uint8Array } | undefined,
): VaultContainerResolution => {
  if (create !== undefined) {
    const document = createDocument({
      vaultId: create.vaultId,
      hostGeneration: create.hostGeneration === undefined ? 1 : create.hostGeneration,
      vmk: create.vmk,
    });
    return { ok: true, document, text: serializeVaultContainer(document) };
  }
  const read = readVaultContainerText(filePath);
  if (!read.ok) return { ok: false, code: read.code, reason: read.reason };
  const parsed = parseVaultContainer(read.text);
  if (parsed === undefined) {
    return { ok: false, code: 'CONTAINER_INVALID', reason: 'container is outside the closed format' };
  }
  return { ok: true, document: parsed, text: read.text };
};

/** Everything one open does after the claim is taken: resolve the document,
 * enforce the complete-state ceiling and, when enrolling, publish it. An
 * exception is reported as a refusal, so the caller's ownership cleanup is a
 * single path and no unsuccessful open can strand the claim. */
const openVaultContainerDocument = (
  filePath: string, create: { vaultId: string; hostGeneration?: number; vmk: Uint8Array } | undefined,
): VaultContainerResolution => {
  try {
    const resolved = resolveVaultContainer(filePath, create);
    if (!resolved.ok) return resolved;
    if (Buffer.byteLength(resolved.text, 'utf8') > VAULT_MAX_SNAPSHOT_BYTES) {
      return { ok: false, code: 'CONTAINER_INVALID', reason: 'container exceeds the complete encrypted state ceiling' };
    }
    if (create !== undefined) {
      const created = createVaultContainerFile(filePath, resolved.text);
      if (!created.ok) return { ok: false, code: created.code, reason: created.reason };
    }
    return resolved;
  } catch {
    return { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container could not be opened' };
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

  const create = enrollmentRecord(input.create);
  if (input.create !== undefined && create === undefined) {
    return refuseOpen('OPEN_INVALID', 'create input is not a closed enrollment record');
  }

  const ownership = claimVaultStoreOwnership(filePath);
  if (!ownership.ok) return refuseOpen(ownership.code, ownership.reason);

  const resolved = openVaultContainerDocument(filePath, create);
  if (!resolved.ok) {
    // One cleanup path for every unsuccessful open: a refused, unreadable or
    // throwing resolution never keeps the claim it took.
    releaseVaultStoreOwnership(ownership);
    return refuseOpen(resolved.code, resolved.reason);
  }
  let { document, text } = resolved;

  const state: { closed: boolean; kek: Uint8Array | undefined } = { closed: false, kek: undefined };
  /** Drop the derived key: best effort overwrite, then forget the reference. */
  const releaseKey = (): void => {
    if (state.kek !== undefined) state.kek.fill(0);
    state.kek = undefined;
  };
  const store: VaultStore = {
    filePath,
    get locked() {
      return state.kek === undefined;
    },
    metadata: () => vaultContainerMetadata(document, Buffer.byteLength(text, 'utf8')),
    // The release path that produces this key material is V1c; here an
    // already-released VMK is accepted and never stored.
    unlock: (input: unknown): VaultUnlockResult => {
      if (state.closed) return { ok: false, code: 'STORE_CLOSED', reason: 'store is closed' };
      if (!isVaultPlainRecord(input) || !Object.keys(input).every((key) => UNLOCK_KEYS.has(key)) ||
        !(input.vmk instanceof Uint8Array) || input.vmk.byteLength !== VAULT_KEY_BYTES) {
        return { ok: false, code: 'UNLOCK_INVALID', reason: 'unlock input must carry exactly one vault master key' };
      }
      const salt = decodeVaultBase64(document.salt, VAULT_KEK_SALT_BYTES, VAULT_KEK_SALT_BYTES);
      const verifier = decodeVaultBase64(document.kekCheck, VAULT_SEALED_VERIFIER_BYTES, VAULT_SEALED_VERIFIER_BYTES);
      if (salt === undefined || verifier === undefined) {
        return { ok: false, code: 'UNLOCK_REFUSED', reason: 'container verifier is unusable' };
      }
      const kek = deriveVaultKek(input.vmk, salt);
      const opened = openVaultBytes(kek, verifier, vaultKekCheckAad(document.vaultId, document.hostGeneration));
      // One uniform outcome: a wrong key, an edited identity and an edited
      // verifier are indistinguishable here, and the store stays locked. The
      // released verifier bytes are temporary and are always cleared.
      const released = opened !== undefined &&
        Buffer.from(opened).toString('utf8') === VAULT_KEK_CHECK_PLAINTEXT;
      opened?.fill(0);
      if (!released) {
        kek.fill(0);
        return { ok: false, code: 'UNLOCK_REFUSED', reason: 'vault master key does not release this container' };
      }
      releaseKey();
      state.kek = kek;
      return { ok: true, locked: false };
    },
    writeSecretVersion: (input: unknown): VaultWriteResult => {
      if (state.closed) return { ok: false, code: 'STORE_CLOSED', reason: 'store is closed' };
      if (state.kek === undefined) {
        return { ok: false, code: 'STORE_LOCKED', reason: 'store is locked: no released key material' };
      }
      if (!isVaultPlainRecord(input) || !Object.keys(input).every((key) => RECORD_KEYS.has(key))) {
        return { ok: false, code: 'RECORD_INVALID', reason: 'record is not a closed identifier and bytes shape' };
      }
      const walletId = input.walletId;
      const secretId = input.secretId;
      const version = input.version;
      const value = input.value;
      if (!isVaultIdentifier(walletId) || !isVaultIdentifier(secretId) ||
        !isVaultVersionNumber(version) || !(value instanceof Uint8Array)) {
        return { ok: false, code: 'RECORD_INVALID', reason: 'record is not a closed identifier and bytes shape' };
      }
      if (document.versions.some((stored) => stored.walletId === walletId &&
        stored.secretId === secretId && stored.version === version)) {
        return { ok: false, code: 'VERSION_IMMUTABLE', reason: 'this version slot is already sealed' };
      }
      const padded = padVaultPlaintext(value);
      if (!padded.ok) {
        return padded.code === 'PADDED_SIZE_EXCEEDED'
          ? { ok: false, code: 'SECRET_VALUE_TOO_LARGE', reason: 'individual secret value exceeds the 16 KiB ceiling' }
          : { ok: false, code: 'RECORD_INVALID', reason: padded.reason };
      }
      try {
        const kek = state.kek;
        const wallet = document.wallets.find((stored) => stored.walletId === walletId);
        const wrapped = wallet === undefined
          ? undefined
          : decodeVaultBase64(wallet.wrappedWek, VAULT_SEALED_KEY_BYTES, VAULT_SEALED_KEY_BYTES);
        const freshWek = wallet === undefined ? new Uint8Array(randomBytes(VAULT_KEY_BYTES)) : undefined;
        const wek = requireVaultKeyWidth(freshWek ?? (wrapped === undefined
          ? undefined
          : openVaultBytes(kek, wrapped, vaultWalletWekAad(document.vaultId, walletId))));
        if (wek === undefined) {
          return wallet === undefined
            ? { ok: false, code: 'STORE_UNAVAILABLE', reason: 'wallet key envelope is unusable' }
            : { ok: false, code: 'DECRYPT_FAILED', reason: 'wallet key envelope does not open' };
        }
        try {
          const dek = new Uint8Array(randomBytes(VAULT_KEY_BYTES));
          try {
            const record = Object.freeze({
              walletId, secretId, version, bucketBytes: padded.padded.length,
              wrappedDek: encodeVaultBase64(sealVaultBytes(wek, dek,
                vaultVersionDekAad(document.vaultId, walletId, secretId, version))),
              ciphertext: encodeVaultBase64(sealVaultBytes(dek, padded.padded,
                vaultSecretRecordAad(document.vaultId, walletId, secretId, version))),
            });
            // A new wallet is enrolled in the same atomic commit as its version,
            // so a refused write cannot leave a wallet without a record.
            const wallets = wallet === undefined
              ? [...document.wallets, Object.freeze({
                walletId, wrappedWek: encodeVaultBase64(sealVaultBytes(kek, wek,
                  vaultWalletWekAad(document.vaultId, walletId))),
              })]
              : document.wallets;
            const next: VaultContainerDocument = Object.freeze({
              ...document, wallets: Object.freeze(wallets),
              versions: Object.freeze([...document.versions, record]),
            });
            const serialized = serializeVaultContainer(next);
            // Every V1 ceiling is enforced on the prospective state BEFORE the
            // atomic replace (erratum r4 section 3): a refused write never
            // touches the file and never mutates the in-memory document.
            const currentBytes = Buffer.byteLength(text, 'utf8');
            const nextBytes = Buffer.byteLength(serialized, 'utf8');
            const applied = applyVaultMutationChecked(
              {
                wallets: document.wallets.map((stored) => stored.walletId),
                retainedVersions: document.versions.length,
                snapshotBytes: currentBytes,
              },
              {
                addWallet: wallet === undefined ? walletId : undefined,
                addRetainedVersions: 1,
                addSnapshotBytes: nextBytes - currentBytes,
                secretValueBytes: value.byteLength,
              },
            );
            if (!applied.ok) return { ok: false, code: applied.code, reason: applied.reason };
            try {
              writeVaultContainerFile(filePath, serialized);
            } catch {
              return { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container could not be written' };
            }
            document = next;
            text = serialized;
            return { ok: true, metadata: vaultContainerMetadata(next, nextBytes) };
          } finally {
            dek.fill(0);
          }
        } finally {
          wek.fill(0);
        }
      } finally {
        // The padded frame is this call's plaintext: temporary, so it is
        // cleared on every exit, including a refusal.
        padded.padded.fill(0);
      }
    },
    unsealSecretVersion: (input: unknown): VaultUnsealResult => {
      if (state.closed) return { ok: false, code: 'STORE_CLOSED', reason: 'store is closed' };
      if (state.kek === undefined) {
        return { ok: false, code: 'STORE_LOCKED', reason: 'store is locked: no released key material' };
      }
      if (!isVaultPlainRecord(input) || !Object.keys(input).every((key) => REFERENCE_KEYS.has(key))) {
        return { ok: false, code: 'RECORD_INVALID', reason: 'reference is not a closed identifier shape' };
      }
      const walletId = input.walletId;
      const secretId = input.secretId;
      const version = input.version;
      if (!isVaultIdentifier(walletId) || !isVaultIdentifier(secretId) || !isVaultVersionNumber(version)) {
        return { ok: false, code: 'RECORD_INVALID', reason: 'reference is not a closed identifier shape' };
      }
      const record = document.versions.find((stored) => stored.walletId === walletId &&
        stored.secretId === secretId && stored.version === version);
      const wallet = document.wallets.find((stored) => stored.walletId === walletId);
      if (record === undefined || wallet === undefined) {
        return { ok: false, code: 'NOT_FOUND', reason: 'no sealed version at this slot' };
      }
      const wrapped = decodeVaultBase64(wallet.wrappedWek, VAULT_SEALED_KEY_BYTES, VAULT_SEALED_KEY_BYTES);
      const wek = requireVaultKeyWidth(wrapped === undefined
        ? undefined
        : openVaultBytes(state.kek, wrapped, vaultWalletWekAad(document.vaultId, walletId)));
      if (wek === undefined) return { ok: false, code: 'DECRYPT_FAILED', reason: 'wallet key envelope does not open' };
      try {
        const wrappedDek = decodeVaultBase64(record.wrappedDek, VAULT_SEALED_KEY_BYTES, VAULT_SEALED_KEY_BYTES);
        const dek = requireVaultKeyWidth(wrappedDek === undefined
          ? undefined
          : openVaultBytes(wek, wrappedDek, vaultVersionDekAad(document.vaultId, walletId, secretId, version)));
        if (dek === undefined) return { ok: false, code: 'DECRYPT_FAILED', reason: 'version key envelope does not open' };
        try {
          const ciphertext = decodeVaultBase64(record.ciphertext,
            record.bucketBytes + VAULT_SEALED_MIN_BYTES, record.bucketBytes + VAULT_SEALED_MIN_BYTES);
          const frame = ciphertext === undefined
            ? undefined
            : openVaultBytes(dek, ciphertext, vaultSecretRecordAad(document.vaultId, walletId, secretId, version));
          if (frame === undefined) return { ok: false, code: 'DECRYPT_FAILED', reason: 'sealed value does not open' };
          try {
            const unpadded = unpadVaultPlaintext(frame);
            if (!unpadded.ok) return { ok: false, code: 'PADDING_INVALID', reason: unpadded.reason };
            // The payload is a copy of the frame, so clearing the frame below
            // leaves the value handed out here intact.
            return { ok: true, value: unpadded.payload, bucketBytes: record.bucketBytes };
          } finally {
            frame.fill(0);
          }
        } finally {
          dek.fill(0);
        }
      } finally {
        wek.fill(0);
      }
    },
    lock: () => {
      releaseKey();
    },
    close: () => {
      releaseKey();
      state.closed = true;
      releaseVaultStoreOwnership(ownership);
    },
  };
  return {
    ok: true, store, locked: true,
    startupMode: startup.state.startupMode,
    metadata: vaultContainerMetadata(document, Buffer.byteLength(text, 'utf8')),
  };
}
