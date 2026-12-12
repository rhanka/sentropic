// CM-VAULT V1a container format (design r3 sections 3.1 and 5.2; erratum r4
// section 3): one closed, deterministic JSON document holding public vault
// identity, the KEK verifier and the sealed version records. The complete
// encrypted state ceiling is measured on these exact bytes, so the key order is
// fixed here. No secret value enters this module.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isVaultPlainRecord, VAULT_MAX_RETAINED_VERSIONS, VAULT_MAX_WALLETS, VAULT_PADDING_BUCKETS_BYTES } from './core.js';

export const VAULT_CONTAINER_FORMAT = 'cm-vault-container/v1';
export const VAULT_CONTAINER_SCHEMA = 1;
/** KEK derivation salt: public, authenticated by the verifier it feeds. */
export const VAULT_KEK_SALT_BYTES = 16;
/** AES-256-GCM nonce and tag widths of every sealed blob in the container. */
export const VAULT_GCM_NONCE_BYTES = 12;
export const VAULT_GCM_TAG_BYTES = 16;
/** Smallest sealed blob: a nonce and an empty authenticated body's tag. */
export const VAULT_SEALED_MIN_BYTES = VAULT_GCM_NONCE_BYTES + VAULT_GCM_TAG_BYTES;
/** One wrapped 32-byte key: nonce, key and tag. Every key envelope in the
 * container wraps exactly one key, so this width is the only admissible one
 * and an envelope of another width is structurally impossible. */
export const VAULT_SEALED_KEY_BYTES = VAULT_GCM_NONCE_BYTES + 32 + VAULT_GCM_TAG_BYTES;
/** The verifier plaintext width (`cm-vault-kek-check/v1`, defined in
 * `seal.ts`), so the verifier envelope has exactly one admissible width too. */
export const VAULT_KEK_CHECK_PLAINTEXT_BYTES = 21;
export const VAULT_SEALED_VERIFIER_BYTES =
  VAULT_GCM_NONCE_BYTES + VAULT_KEK_CHECK_PLAINTEXT_BYTES + VAULT_GCM_TAG_BYTES;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Vault, wallet and secret identifiers are opaque ASCII tokens: no value
 * material, no whitespace, bounded length. */
export const isVaultIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && IDENTIFIER.test(value);

export const isVaultHostGeneration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export const isVaultVersionNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export const encodeVaultBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

/** Decode one canonical (unpadded, round-tripping) base64url blob inside a
 * byte range. A lenient decode would accept aliases of the same bytes, so the
 * round trip is part of the check. */
export const decodeVaultBase64 = (value: unknown, minBytes: number, maxBytes: number): Uint8Array | undefined => {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) return undefined;
  if (bytes.byteLength < minBytes || bytes.byteLength > maxBytes) return undefined;
  return new Uint8Array(bytes);
};

/** One wallet: its identifier and its key-encryption key, wrapped under the
 * instance KEK. The WEK itself never appears in the container. */
export interface VaultContainerWallet {
  readonly walletId: string;
  readonly wrappedWek: string;
}

/** One immutable secret version slot: identifier, size bucket and the value
 * sealed under the version DEK, which is wrapped under the wallet WEK. */
export interface VaultContainerVersion {
  readonly walletId: string;
  readonly secretId: string;
  readonly version: number;
  readonly bucketBytes: number;
  readonly wrappedDek: string;
  readonly ciphertext: string;
}

export interface VaultContainerDocument {
  readonly vaultId: string;
  readonly hostGeneration: number;
  readonly salt: string;
  readonly kekCheck: string;
  readonly wallets: readonly VaultContainerWallet[];
  readonly versions: readonly VaultContainerVersion[];
}

const DOCUMENT_KEYS = new Set([
  'format', 'schema', 'vaultId', 'hostGeneration', 'salt', 'kekCheck', 'wallets', 'versions',
]);
const WALLET_KEYS = new Set(['walletId', 'wrappedWek']);
const VERSION_KEYS = new Set(['walletId', 'secretId', 'version', 'bucketBytes', 'wrappedDek', 'ciphertext']);

const hasExactlyKeys = (value: Record<string, unknown>, keys: ReadonlySet<string>): boolean =>
  Object.keys(value).length === keys.size && Object.keys(value).every((key) => keys.has(key));

/** Serialize the container with a fixed key order. Every field is validated
 * before it reaches this function, so the output is deterministic and its
 * byte length is the complete encrypted state measured by the caller. */
export function serializeVaultContainer(document: VaultContainerDocument): string {
  const wallets = document.wallets
    .map((wallet) => `{"walletId":${JSON.stringify(wallet.walletId)},"wrappedWek":${JSON.stringify(wallet.wrappedWek)}}`)
    .join(',');
  const versions = document.versions
    .map((version) => `{"walletId":${JSON.stringify(version.walletId)},"secretId":${JSON.stringify(version.secretId)},`
      + `"version":${version.version},"bucketBytes":${version.bucketBytes},`
      + `"wrappedDek":${JSON.stringify(version.wrappedDek)},"ciphertext":${JSON.stringify(version.ciphertext)}}`)
    .join(',');
  return `{"format":${JSON.stringify(VAULT_CONTAINER_FORMAT)},"schema":${VAULT_CONTAINER_SCHEMA},`
    + `"vaultId":${JSON.stringify(document.vaultId)},"hostGeneration":${document.hostGeneration},`
    + `"salt":${JSON.stringify(document.salt)},"kekCheck":${JSON.stringify(document.kekCheck)},`
    + `"wallets":[${wallets}],"versions":[${versions}]}`;
}

/** Parse and validate one container. Anything outside the closed format —
 * unknown keys, a foreign schema, a non-canonical blob, an over-ceiling count,
 * a version pointing at an unknown wallet or a duplicate slot — refuses as
 * malformed instead of being repaired or partially trusted. */
export function parseVaultContainer(text: string): VaultContainerDocument | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isVaultPlainRecord(parsed) || !hasExactlyKeys(parsed, DOCUMENT_KEYS)) return undefined;
  if (parsed.format !== VAULT_CONTAINER_FORMAT || parsed.schema !== VAULT_CONTAINER_SCHEMA) return undefined;
  if (!isVaultIdentifier(parsed.vaultId) || !isVaultHostGeneration(parsed.hostGeneration)) return undefined;
  if (decodeVaultBase64(parsed.salt, VAULT_KEK_SALT_BYTES, VAULT_KEK_SALT_BYTES) === undefined) return undefined;
  if (decodeVaultBase64(parsed.kekCheck, VAULT_SEALED_VERIFIER_BYTES, VAULT_SEALED_VERIFIER_BYTES) === undefined) return undefined;

  if (!Array.isArray(parsed.wallets) || parsed.wallets.length > VAULT_MAX_WALLETS) return undefined;
  const walletIds = new Set<string>();
  for (const wallet of parsed.wallets) {
    if (!isVaultPlainRecord(wallet) || !hasExactlyKeys(wallet, WALLET_KEYS)) return undefined;
    if (!isVaultIdentifier(wallet.walletId) || walletIds.has(wallet.walletId)) return undefined;
    if (decodeVaultBase64(wallet.wrappedWek, VAULT_SEALED_KEY_BYTES, VAULT_SEALED_KEY_BYTES) === undefined) return undefined;
    walletIds.add(wallet.walletId);
  }

  if (!Array.isArray(parsed.versions) || parsed.versions.length > VAULT_MAX_RETAINED_VERSIONS) return undefined;
  const slots = new Set<string>();
  for (const version of parsed.versions) {
    if (!isVaultPlainRecord(version) || !hasExactlyKeys(version, VERSION_KEYS)) return undefined;
    if (!isVaultIdentifier(version.walletId) || !walletIds.has(version.walletId)) return undefined;
    if (!isVaultIdentifier(version.secretId) || !isVaultVersionNumber(version.version)) return undefined;
    if (typeof version.bucketBytes !== 'number' ||
      !(VAULT_PADDING_BUCKETS_BYTES as readonly number[]).includes(version.bucketBytes)) return undefined;
    // A sealed frame is exactly one bucket plus its nonce and tag: the bucket
    // size cannot be inflated over the real sealed length.
    if (decodeVaultBase64(version.ciphertext, version.bucketBytes + VAULT_SEALED_MIN_BYTES,
      version.bucketBytes + VAULT_SEALED_MIN_BYTES) === undefined) return undefined;
    if (decodeVaultBase64(version.wrappedDek, VAULT_SEALED_KEY_BYTES, VAULT_SEALED_KEY_BYTES) === undefined) return undefined;
    const slot = `${version.walletId}\u0000${version.secretId}\u0000${version.version}`;
    if (slots.has(slot)) return undefined;
    slots.add(slot);
  }
  return parsed as unknown as VaultContainerDocument;
}

/** One stored version as public metadata: identifiers and the coarse bucket
 * only, never the sealed value and never its exact plaintext length. */
export interface VaultStoredVersionView {
  readonly walletId: string;
  readonly secretId: string;
  readonly version: number;
  readonly bucketBytes: number;
}

export interface VaultStoreMetadata {
  readonly vaultId: string;
  readonly hostGeneration: number;
  readonly snapshotBytes: number;
  readonly walletIds: readonly string[];
  readonly versions: readonly VaultStoredVersionView[];
}

export const vaultContainerMetadata = (document: VaultContainerDocument, bytes: number): VaultStoreMetadata =>
  Object.freeze({
    vaultId: document.vaultId,
    hostGeneration: document.hostGeneration,
    snapshotBytes: bytes,
    walletIds: Object.freeze(document.wallets.map((wallet) => wallet.walletId)),
    versions: Object.freeze(document.versions.map((version) => Object.freeze({
      walletId: version.walletId, secretId: version.secretId,
      version: version.version, bucketBytes: version.bucketBytes,
    }))),
  });

/** One filesystem refusal, by its POSIX error code. */
export const isVaultFileError = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;

/** Directory of a container, canonically: the exclusive claim of a container
 * is per real directory, so another spelling of the same path cannot take
 * ownership of a file that is already owned. */
const canonicalContainerDirectory = (filePath: string): string => {
  const directory = dirname(resolve(filePath));
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
};

/** Exclusive ownership marker of one container: a sidecar file in the
 * container's own directory, so the claim and the data share a filesystem. */
export const vaultContainerLockPath = (filePath: string): string =>
  join(canonicalContainerDirectory(filePath), `.${basename(filePath)}.lock`);

/** Fault-injection seam of the atomic write. Production callers pass nothing
 * and get the real primitives; a fault-injection test uses it to prove that a
 * short, stalled or unflushed write never replaces a valid container. */
export interface VaultContainerWriteFaults {
  readonly write?: (handle: number, buffer: Buffer, offset: number, length: number) => number;
  readonly fsync?: (handle: number) => void;
}

/** Write every byte. `writeSync` may accept fewer bytes than it was given, and
 * a container written up to a short count is a prefix, not a container: the
 * remainder is written from the accepted offset. A write that accepts nothing
 * can never finish, and a write that claims more than it was handed would end
 * the loop before the bytes exist, so both fail instead of publishing. */
const writeVaultBytesFully = (
  handle: number, bytes: Buffer, write: NonNullable<VaultContainerWriteFaults['write']>,
): void => {
  let written = 0;
  while (written < bytes.length) {
    const remaining = bytes.length - written;
    const accepted = write(handle, bytes, written, remaining);
    if (!Number.isInteger(accepted) || accepted <= 0 || accepted > remaining) {
      throw new Error('vault container write did not accept every byte');
    }
    written += accepted;
  }
};

/** Replace the container atomically: the target is either the complete
 * previous container or the complete new one, never a prefix, so an
 * interrupted write cannot leave a half-written vault behind. Every byte is
 * written, the descriptor is flushed, and only then does the rename publish
 * the temporary file (owner-only, created in the target directory so the
 * rename stays atomic). A refused write removes the temporary file, so the
 * previous container stays in place. Durability of the directory entry itself
 * is not claimed here: the witnessed durable commit protocol is V1b. */
export const writeVaultContainerFile = (filePath: string, text: string, faults?: VaultContainerWriteFaults): void => {
  const directory = dirname(filePath);
  const temporary = join(directory, `.${basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`);
  const bytes = Buffer.from(text, 'utf8');
  const handle = openSync(temporary, 'wx', 0o600);
  let open = true;
  try {
    writeVaultBytesFully(handle, bytes, faults?.write ?? writeSync);
    (faults?.fsync ?? fsyncSync)(handle);
    closeSync(handle);
    open = false;
    renameSync(temporary, filePath);
  } catch (error) {
    if (open) {
      try {
        closeSync(handle);
      } catch {
        /* the descriptor was already closed */
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      /* the temporary file never existed or already moved into place */
    }
    throw error;
  }
};

export type VaultContainerCreateResult =
  | { readonly ok: true }
  | {
    readonly ok: false;
    readonly code: 'CONTAINER_EXISTS' | 'STORE_UNAVAILABLE';
    readonly reason: string;
  };

/** Publish a new container without ever replacing one. The temporary file is
 * written in full and flushed, then `link` publishes it with no-replace
 * semantics: a path already occupied — by a container, a file of another kind
 * or a symlink — fails the publication instead of being replaced, and two
 * concurrent enrollments of the same path cannot both succeed. No existence
 * check precedes the publication, so there is no window for it to be stale. */
export const createVaultContainerFile = (filePath: string, text: string): VaultContainerCreateResult => {
  const directory = dirname(filePath);
  const temporary = join(directory, `.${basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`);
  const bytes = Buffer.from(text, 'utf8');
  let handle: number;
  try {
    handle = openSync(temporary, 'wx', 0o600);
  } catch {
    return { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container could not be written' };
  }
  let open = true;
  try {
    writeVaultBytesFully(handle, bytes, writeSync);
    fsyncSync(handle);
    closeSync(handle);
    open = false;
  } catch {
    if (open) {
      try {
        closeSync(handle);
      } catch {
        /* the descriptor was already closed */
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      /* the temporary file never existed */
    }
    return { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container could not be written' };
  }
  try {
    linkSync(temporary, filePath);
    return { ok: true };
  } catch (error) {
    return isVaultFileError(error, 'EEXIST')
      ? { ok: false, code: 'CONTAINER_EXISTS', reason: 'a container already exists at this path' }
      : { ok: false, code: 'STORE_UNAVAILABLE', reason: 'container could not be published' };
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* the publication keeps the container; the temporary link is best effort */
    }
  }
};
