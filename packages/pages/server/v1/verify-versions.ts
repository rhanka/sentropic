// Historical verification tooling (design r2 §4.2): resolve each existing
// release file to the immutable version that holds today's bytes, check it
// against the digest and length the release recorded, and bind the pair in a
// sidecar document. Release and artifact identity never change, a run is
// bounded, resumable and idempotent, and a release that cannot be verified is
// never bound on the assumption that the visible object is the right one.
export type VerifiedRefs = {
  releaseId: string;
  verifiedAt: string;
  refs: Record<string, { versionId: string; sha256: string; byteLength: number }>;
};

export type VerifyVersionPorts = {
  /** One bounded, ordered page of release ids, continuing after `cursor`. */
  listReleases(cursor: string | undefined, limit: number): Promise<{ releaseIds: string[]; nextCursor?: string }>;
  getRelease(releaseId: string): Promise<{ manifest: string } | undefined>;
  /** Current version of a blob key, used only when the release does not pin one. */
  headVersion(key: string): Promise<{ versionId: string; byteLength: number } | undefined>;
  hashVersion(key: string, versionId: string): Promise<{ sha256: string; byteLength: number }>;
  readRefs(releaseId: string): Promise<VerifiedRefs | undefined>;
  writeRefs(document: VerifiedRefs): Promise<void>;
  now?: () => Date;
};

export type VerifyOptions = {
  limit: number;
  cursor?: string;
  /** Without `apply` the run only reports what it would bind. */
  apply?: boolean;
  /** Storage scope prefix of the blob keys, e.g. `artifacts/<scope>`. */
  blobPrefix: string;
};

export type VerifyFailure = { releaseId: string; path?: string; reason: string };

export type VerifyResult = {
  verified: string[];
  skipped: string[];
  failed: VerifyFailure[];
  nextCursor?: string;
};

type ManifestFile = { path?: unknown; size?: unknown; digest?: unknown; versionId?: unknown };

const sha256Pattern = /^[0-9a-f]{64}$/;

const blobKey = (prefix: string, digest: string): string => {
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
  if (!sha256Pattern.test(hex)) throw new Error(`digest is not a sha256 hex string: ${digest}`);
  return `${prefix.replace(/\/+$/, '')}/blobs/sha256/${hex}`;
};

type Bound = { document?: VerifiedRefs; failure?: VerifyFailure };

async function bindRelease(ports: VerifyVersionPorts, options: VerifyOptions, releaseId: string,
  manifest: string): Promise<Bound> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return { failure: { releaseId, reason: 'release manifest is not JSON' } };
  }
  const files = (parsed as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return { failure: { releaseId, reason: 'release manifest has no files' } };
  const refs: VerifiedRefs['refs'] = {};
  for (const raw of files as ManifestFile[]) {
    const path = typeof raw.path === 'string' ? raw.path : '';
    if (!path) return { failure: { releaseId, reason: 'manifest file has no path' } };
    if (typeof raw.digest !== 'string') return { failure: { releaseId, path, reason: 'manifest file has no digest' } };
    let key: string;
    try {
      key = blobKey(options.blobPrefix, raw.digest);
    } catch (error) {
      return { failure: { releaseId, path, reason: (error as Error).message } };
    }
    // A pinned manifest wins: only an unpinned file may resolve its current version.
    const pinned = typeof raw.versionId === 'string' && raw.versionId ? raw.versionId : undefined;
    const versionId = pinned ?? (await ports.headVersion(key))?.versionId;
    if (!versionId) return { failure: { releaseId, path, reason: `digest ${raw.digest} has no stored version (${key})` } };
    const stored = await ports.hashVersion(key, versionId);
    if (stored.sha256 !== raw.digest) {
      return { failure: { releaseId, path, reason: `digest mismatch for ${key}@${versionId}` } };
    }
    if (typeof raw.size === 'number' && stored.byteLength !== raw.size) {
      return { failure: { releaseId, path, reason: `byte length mismatch for ${key}@${versionId}` } };
    }
    refs[path] = { versionId, sha256: stored.sha256, byteLength: stored.byteLength };
  }
  return { document: { releaseId, verifiedAt: (ports.now?.() ?? new Date()).toISOString(), refs } };
}

export async function verifyReleaseVersions(ports: VerifyVersionPorts,
  options: VerifyOptions): Promise<VerifyResult> {
  const { releaseIds, nextCursor } = await ports.listReleases(options.cursor, Math.max(1, options.limit));
  const verified: string[] = [];
  const skipped: string[] = [];
  const failed: VerifyFailure[] = [];
  for (const releaseId of releaseIds) {
    if (await ports.readRefs(releaseId)) {
      skipped.push(releaseId);
      continue;
    }
    const release = await ports.getRelease(releaseId);
    if (!release) {
      failed.push({ releaseId, reason: 'release is missing' });
      continue;
    }
    const bound = await bindRelease(ports, options, releaseId, release.manifest).catch(
      (error: unknown): Bound => ({ failure: { releaseId, reason: error instanceof Error ? error.message : 'verification failed' } }),
    );
    if (!bound.document) {
      failed.push(bound.failure ?? { releaseId, reason: 'verification failed' });
      continue;
    }
    if (options.apply) await ports.writeRefs(bound.document);
    verified.push(releaseId);
  }
  return { verified, skipped, failed, ...(nextCursor === undefined ? {} : { nextCursor }) };
}
