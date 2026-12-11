// Encrypted metadata blobs and the local ledger key (section 8.1).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchiveMetadata } from './ledger-types.js';

export const SESSION_ARCHIVE_LEDGER_KEY_FILE = 'ledger.key';
export const SESSION_ARCHIVE_SCHEMA = 'session-archive-ledger-v1';

export const loadOrCreateKey = (stateDir: string, create: boolean): Buffer => {
  const path = join(stateDir, SESSION_ARCHIVE_LEDGER_KEY_FILE);
  if (existsSync(path)) {
    const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error('session archive ledger key is invalid');
    // Repair an existing key that lost its permissions, instead of leaving a
    // readable key next to an encrypted ledger (MAJOR 9).
    try { chmodSync(path, 0o600); } catch (error) {
      throw new Error(`session archive ledger key permissions cannot be repaired: ${error instanceof Error ? error.message : String(error)}`);
    }
    return key;
  }
  if (!create) throw new Error('session archive ledger key is missing');
  const key = randomBytes(32);
  writeFileSync(path, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
  return key;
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
