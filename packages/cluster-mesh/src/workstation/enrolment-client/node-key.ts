import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { enrolmentFingerprint } from '../../node-enrolment/types.js';
import { writeAtomicSecretFile } from '../profile/store.js';

export interface StoredNodeIdentity {
  readonly version: 1;
  readonly nodeId: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}

export interface StoredEnrolmentRecord {
  readonly version: 1;
  readonly clusterId: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly publicOrigin: string;
  readonly nodeId: string;
  readonly enrolmentRef: string;
  readonly fingerprint: string;
  readonly hardExpiresAt: string;
  readonly refreshExpiresAt: string;
  readonly enrolledAt: string;
}

export const NODE_KEY_FILENAME = 'node-key.json';
export const ENROLMENT_RECORD_FILENAME = 'enrolment-record.json';

export function resolveNodeKeyPath(stateRootDir: string): string {
  return join(stateRootDir, NODE_KEY_FILENAME);
}

export function resolveEnrolmentRecordPath(stateRootDir: string): string {
  return join(stateRootDir, ENROLMENT_RECORD_FILENAME);
}

export function generateNodeIdentity(nowIso = new Date().toISOString()): StoredNodeIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = new Uint8Array(spki.subarray(12));
  return {
    version: 1,
    nodeId: randomBytes(16).toString('hex'),
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString('utf8'),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString('utf8'),
    publicKeyBase64: Buffer.from(rawPub).toString('base64'),
    fingerprint: enrolmentFingerprint(rawPub),
    createdAt: nowIso,
  };
}

export function loadOrCreateNodeIdentity(stateRootDir: string, nowIso?: string): StoredNodeIdentity {
  const path = resolveNodeKeyPath(stateRootDir);
  if (existsSync(path)) {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredNodeIdentity;
    if (parsed.version !== 1 || !parsed.privateKeyPem || !parsed.publicKeyBase64 || !parsed.nodeId) {
      throw new Error('node-key-corrupt');
    }
    return parsed;
  }
  const identity = generateNodeIdentity(nowIso);
  writeAtomicSecretFile(path, `${JSON.stringify(identity, null, 2)}\n`);
  return identity;
}

export function nodePrivateKeyObject(identity: StoredNodeIdentity): KeyObject {
  return createPrivateKey(identity.privateKeyPem);
}

export function nodePublicKeyObject(identity: StoredNodeIdentity): KeyObject {
  return createPublicKey(identity.publicKeyPem);
}

export function saveEnrolmentRecord(stateRootDir: string, record: StoredEnrolmentRecord): string {
  const path = resolveEnrolmentRecordPath(stateRootDir);
  writeAtomicSecretFile(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}

export function loadEnrolmentRecord(stateRootDir: string): StoredEnrolmentRecord | null {
  const path = resolveEnrolmentRecordPath(stateRootDir);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredEnrolmentRecord;
  if (parsed.version !== 1 || !parsed.enrolmentRef || !parsed.nodeId || !parsed.publicOrigin) {
    throw new Error('enrolment-record-corrupt');
  }
  return parsed;
}
