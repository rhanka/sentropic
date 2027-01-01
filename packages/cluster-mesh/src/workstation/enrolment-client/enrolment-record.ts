import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { RefreshChallengeRequest } from '../../node-enrolment/wire.js';
import { join } from 'node:path';
import { writeAtomicSecretFile } from '../profile/store.js';
import { extractRawEd25519PublicKeyBase64 } from '../shared/key-fingerprint.js';
import { generateNodeKey, loadNodeKey, type NodeKeyOptions } from './node-key.js';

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
  readonly clientVersion?: string;
}

export const ENROLMENT_RECORD_FILENAME = 'enrolment-record.json';

function clusterSlug(clusterId: string): string {
  const trimmed = clusterId.trim();
  if (!trimmed) throw new Error('enrolment-record-cluster-id-required');
  return createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
}

export function resolveEnrolmentRecordPath(stateRootDir: string, clusterId?: string): string {
  if (!clusterId) return join(stateRootDir, ENROLMENT_RECORD_FILENAME);
  return join(stateRootDir, `enrolment-record.${clusterSlug(clusterId)}.json`);
}

function keyOptionsFor(stateRootDir: string): NodeKeyOptions {
  return { configDir: stateRootDir };
}

export interface NodeKeyIdentity {
  readonly nodeId: string;
  readonly keyId: string;
  readonly fingerprint: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
  readonly createdAt: string;
}

export function loadOrCreateKeyringNodeIdentity(stateRootDir: string): NodeKeyIdentity {
  const opts = keyOptionsFor(stateRootDir);
  let loaded = loadNodeKey(opts);
  if (loaded.state === 'missing') loaded = generateNodeKey(opts);
  if (loaded.state !== 'present') throw new Error(`node-key-${loaded.state}`);
  return {
    nodeId: loaded.nodeId,
    keyId: loaded.keyId,
    fingerprint: loaded.fingerprint,
    privateKeyPem: loaded.privateKeyPem,
    publicKeyPem: loaded.publicKeyPem,
    publicKeyBase64: extractRawEd25519PublicKeyBase64(loaded.publicKeyPem),
    createdAt: loaded.createdAt,
  };
}

export function nodePrivateKeyObject(identity: Pick<NodeKeyIdentity, 'privateKeyPem'>): KeyObject {
  return createPrivateKey(identity.privateKeyPem);
}

export function nodePublicKeyObject(identity: Pick<NodeKeyIdentity, 'publicKeyPem'>): KeyObject {
  return createPublicKey(identity.publicKeyPem);
}

export function saveEnrolmentRecord(
  stateRootDir: string,
  record: StoredEnrolmentRecord,
  clusterId: string | null = record.clusterId,
): string {
  const path = resolveEnrolmentRecordPath(stateRootDir, clusterId ?? undefined);
  writeAtomicSecretFile(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}

export function loadEnrolmentRecord(
  stateRootDir: string,
  clusterId?: string,
): StoredEnrolmentRecord | null {
  const path = resolveEnrolmentRecordPath(stateRootDir, clusterId);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredEnrolmentRecord;
  if (parsed.version !== 1 || !parsed.enrolmentRef || !parsed.nodeId || !parsed.publicOrigin) {
    throw new Error('enrolment-record-corrupt');
  }
  return parsed;
}

// The detached worker has the signed binding but no cluster slug. Only a
// record for this origin, pairing and key can identify the ceremony client.
export function findPairing(directory: string, binding: RefreshChallengeRequest, fingerprint: string) {
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.isFile() || !/^enrolment-record(?:\.[a-f0-9]{16})?\.json$/.test(file.name)) continue;
    const raw = readFileSync(join(directory, file.name), 'utf8');
    let record: StoredEnrolmentRecord;
    try { record = JSON.parse(raw); } catch { continue; }
    if (record?.version === 1 && record.enrolmentRef === binding.enrolmentRef &&
        record.nodeId === binding.nodeId && record.tenantId === binding.tenantId &&
        record.meshId === binding.meshId && record.fingerprint === fingerprint &&
        record.publicOrigin === binding.endpoint.replace(/^wss:/, 'https:').replace(/\/trunk\/v1$/, '')) {
      return record;
    }
  }
}
