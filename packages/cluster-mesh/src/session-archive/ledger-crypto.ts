// Encrypted metadata blobs and the local ledger key (section 8.1).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { SessionArchiveLedgerError } from './errors.js';
import { anchoredName, fileIdentity, type HeldDirectory } from './ledger-files.js';
import type { ArchiveMetadata } from './ledger-types.js';

export const SESSION_ARCHIVE_LEDGER_KEY_FILE = 'ledger.key';
export const SESSION_ARCHIVE_SCHEMA = 'session-archive-ledger-v1';

/** The key material and the key file it was read from (R7-1). */
export interface LedgerKey {
  readonly material: Buffer;
  readonly identity: string;
}

const keyFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Read the key beside the database, through the verified directory descriptor:
 * the pathname is never consulted, so a directory substituted during
 * acquisition cannot supply a key that belongs to another ledger (R7-1).
 */
const readKeyFile = (directory: HeldDirectory, repair: boolean): LedgerKey | null => {
  const name = anchoredName(directory, SESSION_ARCHIVE_LEDGER_KEY_FILE);
  let handle: number;
  try {
    handle = openSync(name, keyFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new SessionArchiveLedgerError(`session archive ledger key must not be a symlink: ${directory.stateDir}`);
    throw new SessionArchiveLedgerError(`session archive ledger key cannot be opened at ${directory.stateDir}: ${String(error)}`);
  }
  try {
    const info = fstatSync(handle, { bigint: true });
    if (!info.isFile()) throw new SessionArchiveLedgerError(`session archive ledger key is not a regular file: ${directory.stateDir}`);
    const material = Buffer.from(readFileSync(handle, 'utf8').trim(), 'base64');
    if (material.length !== 32) throw new SessionArchiveLedgerError('session archive ledger key is invalid');
    if (repair) {
      // Repair an existing key that lost its permissions, instead of leaving a
      // readable key next to an encrypted ledger (MAJOR 9). The descriptor, not
      // the pathname, carries the repair.
      try { fchmodSync(handle, 0o600); } catch (error) {
        throw new SessionArchiveLedgerError(`session archive ledger key permissions cannot be repaired: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { material, identity: fileIdentity(info) };
  } finally {
    closeSync(handle);
  }
};

/**
 * Acquire the ledger key through the directory this ledger verified, creating it
 * exclusively when asked: the key and the database are then two entries of one
 * held directory, and no pathname stands between them (R7-1).
 */
export const loadOrCreateKey = (directory: HeldDirectory, create: boolean): LedgerKey => {
  const existing = readKeyFile(directory, true);
  if (existing !== null) return existing;
  if (!create) throw new Error('session archive ledger key is missing');
  const material = randomBytes(32);
  let handle: number;
  try {
    handle = openSync(anchoredName(directory, SESSION_ARCHIVE_LEDGER_KEY_FILE),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    throw new SessionArchiveLedgerError(`session archive ledger key cannot be created at ${directory.stateDir}: ${String(error)}`);
  }
  try {
    writeFileSync(handle, `${material.toString('base64')}\n`);
    return { material, identity: fileIdentity(fstatSync(handle, { bigint: true })) };
  } finally {
    closeSync(handle);
  }
};

/**
 * The key beside the database must still be the key this ledger encrypts with,
 * at initialization and before every commit (R7-1): a key that migrated, or was
 * replaced, would leave the rows undecryptable on reopening.
 */
export const assertRetainedKey = (directory: HeldDirectory, key: LedgerKey): void => {
  const current = readKeyFile(directory, false);
  if (current === null || current.identity !== key.identity || !current.material.equals(key.material)) {
    throw new SessionArchiveLedgerError(`stale snapshot: the ledger key at ${directory.stateDir} is not the key this ledger opened`);
  }
};

export interface BlobIdentity {
  readonly archiveId: string;
  readonly namespaceId: string;
  readonly objectKey: string;
}

// The AAD binds the archive identity columns, not only the archive id, so a
// blob cannot be transplanted onto another namespace or object key. A JSON
// array keeps the fields unambiguous: concatenating them with a delimiter
// lets two different triples produce the same bytes (MINOR 17).
const aadOf = (identity: BlobIdentity): Buffer =>
  Buffer.from(JSON.stringify([SESSION_ARCHIVE_SCHEMA, identity.archiveId, identity.namespaceId, identity.objectKey]));

export const encryptBlob = (key: Buffer, identity: BlobIdentity, metadata: ArchiveMetadata): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadOf(identity));
  const body = Buffer.concat([cipher.update(JSON.stringify(metadata), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
};

export const decryptBlob = (key: Buffer, identity: BlobIdentity, blob: string): ArchiveMetadata => {
  const raw = Buffer.from(blob, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(aadOf(identity));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as ArchiveMetadata;
};
