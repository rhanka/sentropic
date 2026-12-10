// Encrypted metadata blobs and the local ledger key (section 8.1).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchiveMetadata } from './ledger-types.js';

export const SESSION_ARCHIVE_LEDGER_KEY_FILE = 'ledger.key';
export const SESSION_ARCHIVE_SCHEMA = 'session-archive-ledger-v1';

export const loadOrCreateKey = (stateDir: string, create: boolean): Buffer => {
  const path = join(stateDir, SESSION_ARCHIVE_LEDGER_KEY_FILE);
  if (existsSync(path)) {
    const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error('session archive ledger key is invalid');
    return key;
  }
  if (!create) throw new Error('session archive ledger key is missing');
  const key = randomBytes(32);
  writeFileSync(path, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
  return key;
};

export const encryptBlob = (key: Buffer, archiveId: string, metadata: ArchiveMetadata): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${archiveId}|${SESSION_ARCHIVE_SCHEMA}`));
  const body = Buffer.concat([cipher.update(JSON.stringify(metadata), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
};

export const decryptBlob = (key: Buffer, archiveId: string, blob: string): ArchiveMetadata => {
  const raw = Buffer.from(blob, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${archiveId}|${SESSION_ARCHIVE_SCHEMA}`));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as ArchiveMetadata;
};
