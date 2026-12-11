// legacy-adoption-v1 closed-schema validation (DESIGN-r4-clean sections 4.2-4.3).
// Unknown fields, invalid types, inconsistent evidence and excerpt/full
// contradictions are refused; truncated digests stay unknown evidence.
import { SessionArchiveManifestError } from './errors.js';
import type { EvidenceLevel, LegacyAdoptionEntry, LegacyAdoptionManifest, LegacyRemoteReceipt } from './manifest-types.js';
import { parseStrictJson } from './json.js';

function fail(message: string): never { throw new SessionArchiveManifestError(message); }
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const closedKeys = (obj: Record<string, unknown>, allowed: readonly string[], where: string): void => {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail(`${where} has unknown field "${key}"`);
  for (const key of allowed) if (!(key in obj)) fail(`${where} is missing field "${key}"`);
};
const stringOrNull = (value: unknown, where: string): string | null => {
  if (value !== null && typeof value !== 'string') fail(`${where} must be a string or null`);
  return value as string | null;
};
const sizeOrNull = (value: unknown, where: string): number | null => {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(`${where} must be a non-negative integer or null`);
  return value;
};
const FULL_DIGEST = /^[0-9a-f]{64}$/i;
const EXCERPT = /^([0-9a-f]{4,16})(?:…|\.\.\.)([0-9a-f]{4,16})$/i;

interface DigestPair { readonly full: string | null; readonly excerpt: string | null }

const digestPair = (fullRaw: unknown, excerptRaw: unknown, where: string): DigestPair => {
  let full = stringOrNull(fullRaw, `${where} full digest`);
  let excerpt = stringOrNull(excerptRaw, `${where} excerpt`);
  if (full !== null && FULL_DIGEST.test(full)) full = full.toLowerCase();
  else if (full !== null && EXCERPT.test(full)) {
    if (excerpt !== null && excerpt !== full) fail(`${where} excerpt conflicts with the full-digest field`);
    excerpt = full;
    full = null;
  } else if (full !== null) fail(`${where} full digest must be 64 hex characters or an excerpt`);
  if (excerpt !== null && FULL_DIGEST.test(excerpt)) { full = excerpt.toLowerCase(); excerpt = null; }
  if (full === null && excerpt !== null && !EXCERPT.test(excerpt)) fail(`${where} excerpt is malformed`);
  if (full !== null && excerpt !== null) {
    const match = EXCERPT.exec(excerpt);
    if (!match || !full.startsWith(match[1]!.toLowerCase()) || !full.endsWith(match[2]!.toLowerCase())) {
      fail(`${where} excerpt contradicts the full digest`);
    }
  }
  return { full, excerpt };
};

const stringArray = (value: unknown, where: string): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) fail(`${where} must be an array of strings`);
  return value as string[];
};

const parseEntry = (raw: unknown, prefix: string, index: number): LegacyAdoptionEntry => {
  const where = `entries[${index}]`;
  if (!isRecord(raw)) fail(`${where} must be an object`);
  closedKeys(raw, ['objectKey', 'tool', 'crypto', 'remoteReceipt', 'plaintext', 'local', 'placement', 'completeness', 'provenance'], where);
  const objectKey = stringOrNull(raw.objectKey, `${where}.objectKey`);
  if (!objectKey || !objectKey.startsWith(prefix) || objectKey.includes('\\') || objectKey.split('/').includes('..')) {
    fail(`${where}.objectKey must be a bucket key under the namespace prefix`);
  }
  if (raw.tool !== 'claude' && raw.tool !== 'vibe' && raw.tool !== 'muse') fail(`${where}.tool is unsupported`);
  if (!isRecord(raw.crypto)) fail(`${where}.crypto must be an object`);
  closedKeys(raw.crypto, ['format', 'kid'], `${where}.crypto`);
  if (raw.crypto.format !== 'SAE1') fail(`${where}.crypto.format must be SAE1`);
  const kid = stringOrNull(raw.crypto.kid, `${where}.crypto.kid`);
  if (!kid) fail(`${where}.crypto.kid is required`);

  if (!isRecord(raw.remoteReceipt)) fail(`${where}.remoteReceipt must be an object`);
  closedKeys(raw.remoteReceipt, ['versionId', 'etag', 'ciphertextSizeBytes', 'ciphertextSha256', 'ciphertextSha256Excerpt', 'retentionMode', 'retentionUntil'], `${where}.remoteReceipt`);
  const cipher = digestPair(raw.remoteReceipt.ciphertextSha256, raw.remoteReceipt.ciphertextSha256Excerpt, `${where}.remoteReceipt.ciphertextSha256`);
  const retentionMode = stringOrNull(raw.remoteReceipt.retentionMode, `${where}.remoteReceipt.retentionMode`);
  if (retentionMode !== null && retentionMode !== 'GOVERNANCE' && retentionMode !== 'COMPLIANCE') fail(`${where}.remoteReceipt.retentionMode is invalid`);
  const retentionUntil = stringOrNull(raw.remoteReceipt.retentionUntil, `${where}.remoteReceipt.retentionUntil`);
  if (retentionUntil !== null && (!/^\d{4}-\d{2}-\d{2}(T.*)?$/.test(retentionUntil) || Number.isNaN(Date.parse(retentionUntil)))) {
    fail(`${where}.remoteReceipt.retentionUntil must be an ISO date or timestamp`);
  }
  const remoteReceipt: LegacyRemoteReceipt = {
    versionId: stringOrNull(raw.remoteReceipt.versionId, `${where}.remoteReceipt.versionId`),
    etag: stringOrNull(raw.remoteReceipt.etag, `${where}.remoteReceipt.etag`),
    ciphertextSizeBytes: sizeOrNull(raw.remoteReceipt.ciphertextSizeBytes, `${where}.remoteReceipt.ciphertextSizeBytes`),
    ciphertextSha256: cipher.full,
    ciphertextSha256Excerpt: cipher.excerpt,
    retentionMode: retentionMode as LegacyRemoteReceipt['retentionMode'],
    retentionUntil,
  };

  if (!isRecord(raw.plaintext)) fail(`${where}.plaintext must be an object`);
  closedKeys(raw.plaintext, ['compressedSizeBytes', 'compressedSha256', 'compressedSha256Excerpt'], `${where}.plaintext`);
  const plain = digestPair(raw.plaintext.compressedSha256, raw.plaintext.compressedSha256Excerpt, `${where}.plaintext.compressedSha256`);
  if (!isRecord(raw.local)) fail(`${where}.local must be an object`);
  closedKeys(raw.local, ['path'], `${where}.local`);
  const localPath = stringOrNull(raw.local.path, `${where}.local.path`);
  if (localPath !== null && !localPath.startsWith('/')) fail(`${where}.local.path must be absolute or null`);
  if (!isRecord(raw.placement)) fail(`${where}.placement must be an object`);
  closedKeys(raw.placement, ['sourceRoot', 'sessionIds'], `${where}.placement`);
  if (!isRecord(raw.provenance)) fail(`${where}.provenance must be an object`);
  closedKeys(raw.provenance, ['receiptRefs', 'evidenceLevels'], `${where}.provenance`);
  const evidenceLevels = stringArray(raw.provenance.evidenceLevels, `${where}.provenance.evidenceLevels`) as EvidenceLevel[];
  if (evidenceLevels.length === 0 || new Set(evidenceLevels).size !== evidenceLevels.length) fail(`${where}.provenance.evidenceLevels must be non-empty and unique`);
  if (evidenceLevels.some((level) => level !== 'OPERATOR_REPORTED' && level !== 'LOCAL_OBSERVED' && level !== 'REMOTE_VERIFIED')) fail(`${where}.provenance.evidenceLevels has an unknown level`);
  if (evidenceLevels.includes('REMOTE_VERIFIED')) fail(`${where} claims REMOTE_VERIFIED, which phase A cannot accept`);
  if (raw.completeness !== 'UNKNOWN' && raw.completeness !== 'PROVEN') fail(`${where}.completeness must be UNKNOWN or PROVEN`);
  if (raw.completeness === 'PROVEN' && (remoteReceipt.versionId === null || remoteReceipt.ciphertextSha256 === null || remoteReceipt.ciphertextSizeBytes === null || plain.full === null || sizeOrNull(raw.plaintext.compressedSizeBytes, `${where}.plaintext.compressedSizeBytes`) === null)) {
    fail(`${where} claims PROVEN completeness without full remote and plaintext evidence`);
  }
  return {
    objectKey, tool: raw.tool as LegacyAdoptionEntry['tool'], crypto: { format: 'SAE1', kid },
    remoteReceipt,
    plaintext: { compressedSizeBytes: sizeOrNull(raw.plaintext.compressedSizeBytes, `${where}.plaintext.compressedSizeBytes`), compressedSha256: plain.full, compressedSha256Excerpt: plain.excerpt },
    local: { path: localPath },
    placement: { sourceRoot: stringOrNull(raw.placement.sourceRoot, `${where}.placement.sourceRoot`), sessionIds: stringArray(raw.placement.sessionIds, `${where}.placement.sessionIds`) },
    completeness: raw.completeness as LegacyAdoptionEntry['completeness'],
    provenance: { receiptRefs: stringArray(raw.provenance.receiptRefs, `${where}.provenance.receiptRefs`), evidenceLevels },
  };
};

export const parseLegacyAdoptionManifest = (text: string): LegacyAdoptionManifest => {
  const raw = parseStrictJson(text);
  if (!isRecord(raw)) fail('top level must be an object');
  closedKeys(raw, ['schema', 'namespace', 'entries'], 'manifest');
  if (raw.schema !== 'legacy-adoption-v1') fail('schema must be legacy-adoption-v1');
  if (!isRecord(raw.namespace)) fail('namespace must be an object');
  closedKeys(raw.namespace, ['namespaceId', 'bucket', 'prefix'], 'namespace');
  const namespaceId = stringOrNull(raw.namespace.namespaceId, 'namespace.namespaceId');
  const bucket = stringOrNull(raw.namespace.bucket, 'namespace.bucket');
  const prefix = stringOrNull(raw.namespace.prefix, 'namespace.prefix');
  if (!namespaceId) fail('namespace.namespaceId is required');
  if (!bucket || !/^[a-z0-9][a-z0-9.-]*$/.test(bucket)) fail('namespace.bucket is invalid');
  if (!prefix || !prefix.endsWith('/')) fail('namespace.prefix must end with "/"');
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) fail('entries must be a non-empty array');
  const entries = (raw.entries as unknown[]).map((item: unknown, index: number) => parseEntry(item, prefix, index));
  if (new Set(entries.map((item) => item.objectKey)).size !== entries.length) fail('entries contain a duplicate objectKey');
  return { schema: 'legacy-adoption-v1', namespace: { namespaceId, bucket, prefix }, entries };
};
