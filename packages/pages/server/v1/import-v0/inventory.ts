import { createHash } from 'node:crypto';
import { normalizeEmail } from '../../../core/src/email.ts';
import type { Asset } from '../../../core/src/ports/pages.ts';
import { bundleError } from '../../../core/src/ports/profile.ts';
import { pageIdPattern } from '../../../shell/svelte/host.ts';
import { normalizeTierPrefix, releaseFileKey, userKeyFor, userPageKey } from '../../adapters/s3.ts';
import type { PageMetadata, SiteObjectStorePort } from '../../ports.ts';

export type V0Source = Pick<SiteObjectStorePort, 'get' | 'list'>;
export type V0File = Asset & { sha256: string };
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const principalPattern = /^[a-f0-9]{64}$/;
const jsonId = /^([0-9a-f-]+)\.json$/;

function requireValid(condition: unknown, key: string): asserts condition {
  if (!condition) throw new Error(`Invalid v0 record: ${key}`);
}

export function record(value: unknown, key: string): Record<string, unknown> {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value), key);
  return value as Record<string, unknown>;
}

export function isoDate(value: unknown, key: string): string {
  requireValid(typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)), key);
  return new Date(value).toISOString();
}

function epoch(value: unknown, key: string): string | null {
  if (value === undefined) return null;
  requireValid(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 253402300799999, key);
  return new Date(value).toISOString();
}

async function getObject(source: V0Source, key: string) {
  const object = await source.get(key);
  if (!object) throw new Error(`Missing v0 object: ${key}`);
  return object;
}

async function readJson(source: V0Source, key: string) {
  const { bytes } = await getObject(source, key);
  try {
    return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), key);
  } catch {
    throw new Error(`Invalid v0 JSON: ${key}`);
  }
}

async function readPage(source: V0Source, key: string, id: string) {
  const row = await readJson(source, key);
  requireValid(row.id === id && typeof row.releaseId === 'string' && pageIdPattern.test(row.releaseId) &&
    typeof row.ownerIss === 'string' && row.ownerIss && typeof row.ownerSub === 'string' && row.ownerSub &&
    typeof row.ownerName === 'string' && typeof row.ownerEmail === 'string' &&
    typeof row.title === 'string' && Array.isArray(row.files), key);
  const files = row.files.map((value) => {
    const file = record(value, key);
    requireValid(typeof file.path === 'string' && typeof file.mime === 'string' && typeof file.size === 'number', key);
    return { path: file.path, mime: file.mime, size: file.size };
  });
  const meta: PageMetadata = { id, releaseId: row.releaseId, title: row.title, createdAt: isoDate(row.createdAt, key),
    ownerIss: row.ownerIss, ownerSub: row.ownerSub, ownerEmail: row.ownerEmail, ownerName: row.ownerName, files };
  return meta;
}

async function readPerson(source: V0Source, key: string, prefix: string) {
  const principalId = key.slice(prefix.length, -'.json'.length);
  const row = await readJson(source, key);
  requireValid(key === `${prefix}${principalId}.json` && principalPattern.test(principalId) &&
    typeof row.iss === 'string' && typeof row.sub === 'string' && userKeyFor(row.iss, row.sub) === principalId &&
    typeof row.userRef === 'string' && pageIdPattern.test(row.userRef) &&
    typeof row.displayName === 'string' && typeof row.email === 'string', key);
  const email = row.email === '' ? '' : normalizeEmail(row.email);
  requireValid(email !== undefined, key);
  return { principalId, userRef: row.userRef, displayName: row.displayName, email,
    verifiedEmailAt: epoch(row.verifiedEmailAt, key) };
}

async function readGrant(source: V0Source, key: string, name: string) {
  const id = jsonId.exec(name)?.[1];
  requireValid(id && pageIdPattern.test(id), key);
  const row = await readJson(source, key);
  requireValid((row.role === undefined || row.role === 'viewer' || row.role === 'commenter') &&
    (row.grantedBy === undefined || typeof row.grantedBy === 'string' && principalPattern.test(row.grantedBy)) &&
    (row.grantedVia === undefined || row.grantedVia === 'directory' || row.grantedVia === 'email'), key);
  const grant = { id, role: row.role ?? 'commenter' as const, createdAt: epoch(row.createdAt, key),
    grantedBy: row.grantedBy ?? null, grantedVia: row.grantedVia ?? null };
  if ('email' in row) {
    const email = typeof row.email === 'string' && normalizeEmail(row.email);
    requireValid(email && !('principalId' in row), key);
    return { ...grant, kind: 'pending' as const, email, expiresAt: epoch(row.expiresAt, key) };
  }
  requireValid(typeof row.principalId === 'string' && principalPattern.test(row.principalId) && row.grant === 'read', key);
  return { ...grant, kind: 'bound' as const, principalId: row.principalId };
}

export async function readReleaseFile(source: V0Source, prefix: string, pageId: string, releaseId: string, path: string) {
  const key = releaseFileKey(prefix, pageId, releaseId, path);
  // Reject path traversal before the URL parser can normalize a copied key.
  requireValid(path.split('/').every((part) => part !== '' && part !== '.' && part !== '..') &&
    !/[\\%?#:\u0000-\u001f\u007f]/u.test(path), key);
  const { bytes, contentType } = await getObject(source, key);
  const asset: V0File = { path, size: bytes.length, mime: contentType.split(';')[0].trim().toLowerCase(), sha256: sha256(bytes) };
  return { asset, bytes };
}

type PageObjects = {
  meta?: string;
  files: Map<string, string[]>;
  grantKeys: { key: string; name: string }[];
  consents: { releaseId: string; principalId: string }[];
};

/** A deterministic snapshot. Historical publication dates come from separate evidence. */
export async function inventoryV0Pages(source: V0Source, sourcePrefix: string) {
  const prefix = normalizeTierPrefix(sourcePrefix);
  if (!prefix || prefix.split('/').some((part) => part === '.' || part === '..')) throw new Error('Invalid v0 source prefix');
  const root = `${prefix}/pages/`;
  const peopleRoot = `${prefix}/directory/`;
  const [pageKeys, ownerKeys, pointerKeys, peopleKeys] = await Promise.all([
    source.list(root), source.list(`${prefix}/users/`), source.list(`${prefix}/pending-access/`), source.list(peopleRoot),
  ]);
  const byPage = new Map<string, PageObjects>();
  const issues: string[] = [];
  for (const key of pageKeys.sort()) {
    const [id, category, releaseId, segment, ...parts] = key.slice(root.length).split('/');
    if (category === 'comments') continue; // Comments survive v0 page deletion and are already in their own authority.
    if (!pageIdPattern.test(id)) { issues.push(`Unexpected v0 page key: ${key}`); continue; }
    const page: PageObjects = byPage.get(id) ?? { files: new Map(), grantKeys: [], consents: [] };
    byPage.set(id, page);
    if (category === 'meta.json' && releaseId === undefined) page.meta = key;
    else if (category === 'access' && segment === undefined) page.grantKeys.push({ key, name: releaseId });
    else if (category === 'releases' && pageIdPattern.test(releaseId) && segment === 'files' && parts.length) {
      const files = page.files.get(releaseId) ?? [];
      files.push(parts.join('/'));
      page.files.set(releaseId, files);
    } else if (category === 'consents' && pageIdPattern.test(releaseId) && parts.length === 0 &&
      /^[a-f0-9]{64}\.json$/.test(segment ?? '')) {
      page.consents.push({ releaseId, principalId: segment.slice(0, -'.json'.length) });
    } else issues.push(`Unexpected v0 page key: ${key}`);
  }
  const owners = new Set(ownerKeys.filter((key) => /\/pages\/[^/]+\.json$/.test(key)));
  const unmatchedPointers = new Set(pointerKeys.sort());
  const pages = [];
  for (const [id, objects] of byPage) {
    if (!objects.meta) { issues.push(`Page ${id} has objects but no meta.json`); continue; }
    const grants = [];
    for (const { key, name } of objects.grantKeys) grants.push(await readGrant(source, key, name));
    const meta = await readPage(source, objects.meta, id);
    const ownerId = userKeyFor(meta.ownerIss, meta.ownerSub);
    const indexKey = userPageKey(prefix, ownerId, id);
    const indexed = owners.delete(indexKey);
    if (!indexed) issues.push(`Missing owner index for page ${id}`);
    else {
      const index = await readJson(source, indexKey);
      if (index.id !== id || index.title !== meta.title || isoDate(index.createdAt, indexKey) !== meta.createdAt) {
        issues.push(`Owner index disagrees with meta.json for page ${id}`);
      }
    }
    const releases = [];
    for (const [releaseId, paths] of objects.files) {
      const files: V0File[] = [];
      for (const path of paths) files.push((await readReleaseFile(source, prefix, id, releaseId, path)).asset);
      const error = bundleError(files, true);
      if (error) issues.push(`Invalid release ${releaseId}: ${error}`);
      releases.push({ id: releaseId, files });
    }
    const head = releases.find((release) => release.id === meta.releaseId);
    const headFiles = new Map(head?.files.map(({ path, mime, size }) => [path, JSON.stringify([mime, size])]));
    if (!head || head.files.length !== meta.files.length || bundleError(meta.files, true) ||
        meta.files.some(({ path, mime, size }) => headFiles.get(path) !== JSON.stringify([mime, size]))) {
      issues.push(`Page ${id} current release files disagree with meta.json`);
    }
    for (const grant of grants) {
      if (grant.kind === 'pending') {
        const pointer = `${prefix}/pending-access/${sha256(grant.email)}/${id}/${grant.id}`;
        if (!unmatchedPointers.delete(pointer)) issues.push(`Missing pending pointer for grant ${grant.id}`);
        if (!grant.expiresAt || !grant.grantedBy) issues.push(`Unverified expiry or grantor for pending grant ${grant.id}`);
      }
    }
    pages.push({ meta, ownerId, ownerIndex: indexed ? indexKey : null, releases, grants, consents: objects.consents });
  }
  for (const key of [...owners].sort()) issues.push(`Unmatched v0 owner index: ${key}`);
  const directory = [];
  for (const key of peopleKeys.sort()) directory.push(await readPerson(source, key, peopleRoot));
  return { version: 1 as const, prefix, issues, pendingPointers: pointerKeys, unmatchedPendingPointers: [...unmatchedPointers],
    directory, pages };
}

export type V0Inventory = Awaited<ReturnType<typeof inventoryV0Pages>>;
export type V0Page = V0Inventory['pages'][number];
